"""OTLP/HTTP gateway and authenticated reads. Each deployment is bound to one workspace."""

import argparse
import gzip
import io
import os
import secrets
import zlib
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Literal

import httpx
from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.exc import SQLAlchemyError
from thelake_memory import Conflict, Invalid, NotReady

from .otlp import accepted, decode_batch
from .runtime import Runtime


class Recall(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False, strict=True)
    user_id: str = Field(min_length=1)
    query: str = ""
    task_id: str = ""
    profile: str = "default"
    limit: int = Field(default=20, ge=1, le=200)
    known_at: int | None = Field(default=None, ge=0)
    as_of: int | None = Field(default=None, ge=0, le=2**63 - 1)
    min_commit: int | None = Field(default=None, ge=0)
    max_tokens: int | None = Field(default=None, ge=1)
    types: list[str] | None = None
    vector: list[float] | None = Field(default=None, min_length=1, max_length=16000)
    space: str | None = None


def authorized(token):
    def verify(authorization: str = Header(default="")):
        if not secrets.compare_digest(
            authorization.encode(), f"Bearer {token}".encode()
        ):
            raise HTTPException(401, "invalid credential")

    return Depends(verify)


def unpack(data, encoding):
    size = 16 * 1024 * 1024
    if encoding == "gzip":
        with gzip.GzipFile(fileobj=io.BytesIO(data)) as f:
            data = f.read(size + 1)
    elif encoding not in ("", "identity"):
        raise HTTPException(415, "unsupported encoding")
    if len(data) > size:
        raise HTTPException(413, "batch too large")
    return data


def create_app(
    config_path: Path, *, transport=None, workers=True, load_processors=True
):
    read = os.environ["BLACKBOX_MEMORY_READ_TOKEN"]
    write = os.environ["BLACKBOX_MEMORY_INGEST_TOKEN"]
    if not read.strip() or not write.strip() or read.strip() == write.strip():
        raise ValueError("use distinct, nonempty workspace tokens")
    upstream_token = os.getenv("BLACKBOX_UPSTREAM_TOKEN")
    headers = {"Authorization": f"Bearer {upstream_token}"} if upstream_token else {}
    runtime = Runtime(Path(config_path), load_processors=load_processors)
    store = runtime.store

    @asynccontextmanager
    async def lifespan(app):
        async with httpx.AsyncClient(
            transport=transport,
            headers=headers,
            timeout=30,
            base_url=str(runtime.settings.upstream),
            trust_env=False,
        ) as upstream:
            app.state.upstream = upstream
            if workers:
                runtime.start()
            try:
                yield
            finally:
                await run_in_threadpool(runtime.close)

    app = FastAPI(lifespan=lifespan)
    app.state.runtime = runtime

    @app.exception_handler(KeyError)
    async def absent(req, exc):
        return JSONResponse({"error": "not_found"}, 404)

    @app.exception_handler(NotReady)
    async def lag(req, exc):
        return JSONResponse({"error": "not_ready"}, 503, headers={"Retry-After": "1"})

    @app.exception_handler(Conflict)
    async def conflict(req, exc):
        return JSONResponse({"error": "conflict"}, 409)

    @app.exception_handler(Invalid)
    async def invalid(req, exc):
        return JSONResponse({"error": "invalid_request"}, 400)

    @app.exception_handler(SQLAlchemyError)
    async def offline(req, exc):
        return JSONResponse({"error": "storage_failure"}, 503)

    @app.post("/v1/{signal}", dependencies=[authorized(write)])
    async def ingest(signal: Literal["traces", "logs"], request: Request):
        media = request.headers.get("content-type", "").split(";")[0].strip().lower()
        try:
            payload = unpack(
                await request.body(),
                request.headers.get("content-encoding", "").lower(),
            )
            events, count = await run_in_threadpool(
                decode_batch, signal, payload, media
            )
        except (ValueError, OSError, EOFError, zlib.error, RecursionError) as exc:
            raise HTTPException(400, "invalid OTLP batch") from exc
        try:
            forward = [("Content-Type", media)]
            forward.extend(
                ("baggage", value) for value in request.headers.getlist("baggage")
            )
            response = await app.state.upstream.post(
                f"v1/{signal}", content=payload, headers=forward
            )
            response.raise_for_status()
            accepted(
                signal,
                response.content,
                response.headers.get("content-type", ""),
                expected_count=count,
            )
        except (ValueError, httpx.HTTPError) as exc:
            raise HTTPException(503, "upstream did not confirm batch") from exc
        if events:
            await run_in_threadpool(store.append, events)
        return Response(b"{}" if media == "application/json" else b"", media_type=media)

    @app.get("/v1/sessions/{session_id:path}/messages", dependencies=[authorized(read)])
    def history(
        session_id: str,
        user_id: str,
        limit: int = 20,
        before: int | None = None,
        snapshot: int | None = None,
        min_commit: int | None = None,
    ):
        return store.history(session_id, user_id, limit, before, snapshot, min_commit)

    @app.get("/v1/records/{record_id:path}", dependencies=[authorized(read)])
    def get(
        record_id: str,
        user_id: str,
        include: Annotated[list[str] | None, Query()] = None,
    ):
        return store.get(record_id, user_id, include)

    @app.post("/v1/memory/recall", dependencies=[authorized(read)])
    def recall(req: Recall):
        model = runtime.embeddings
        if not runtime.builds and req.profile == "default":
            req.profile = "simple"
        if req.profile != "simple" and req.profile not in runtime.builds:
            raise HTTPException(404, "unknown profile")
        if (
            req.profile != "simple"
            and model
            and req.query.strip()
            and req.vector is None
            and req.space is None
        ):
            try:
                req.vector = model.embed(req.query, query=True)
            except Exception as exc:
                raise HTTPException(503, "query embedding unavailable") from exc
            req.space = model.space
        plan = None
        planned_build = None
        if (
            req.profile in runtime.planners
            and req.query.strip()
            and store.is_active(runtime.builds[req.profile])
        ):
            planned_build = runtime.builds[req.profile]
            try:
                plan = runtime.planners[req.profile].plan(req.query)
            except Exception as exc:
                raise HTTPException(503, "query planning unavailable") from exc
        result = store.recall(
            plan=plan, planned_build=planned_build, **req.model_dump()
        )
        if plan is not None:
            try:
                runtime.planners[req.profile].enrich(
                    result, plan, req.query, req.max_tokens, as_of=req.as_of
                )
            except Exception as exc:
                raise HTTPException(503, "evidence selection unavailable") from exc
        return result

    return app


def main():
    import uvicorn

    parser = argparse.ArgumentParser()
    parser.add_argument("config", type=Path)
    parser.add_argument(
        "--mode", choices=["all", "serve", "worker", "activate"], default="all"
    )
    parser.add_argument("--profile", default="default")
    parser.add_argument("--port", type=int, default=4320)
    args = parser.parse_args()
    if args.mode in ("all", "serve"):
        app = create_app(
            args.config, workers=args.mode == "all", load_processors=args.mode == "all"
        )
        uvicorn.run(app, host="127.0.0.1", port=args.port)
        return
    runtime = Runtime(args.config, load_processors=args.mode == "worker")
    try:
        if args.mode == "activate":
            runtime.store.activate(runtime.builds[args.profile])
        else:
            runtime.start()
            try:
                runtime.stop.wait()
            except KeyboardInterrupt:
                pass
    finally:
        runtime.close()


if __name__ == "__main__":
    main()
