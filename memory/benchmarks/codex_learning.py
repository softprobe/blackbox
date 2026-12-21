"""Run separate Codex decision and consolidation sessions on each saved stream."""

import hashlib
import json
import os
import shutil
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile

from blackbox_memory.storage import Store

from .learning import (
    LABELS,
    MEMORY_BYTES,
    PROMPT,
    RERANKER,
    Graph,
    History,
    evaluate,
    fixtures,
    grade,
    pack,
)

MODEL = "gpt-6-luna"
READER = """Use $blackbox-learning and consult Blackbox MCP for this decision only.
You have 2400 cumulative bytes of retrieved evidence. No memory writes.
"""
WRITER = """Use $blackbox-learning for authorized lesson maintenance. Trusted feedback has
been committed. Inspect the following source IDs via MCP. Compare prior observations
as needed. Validate before saving or revising a useful, concise hypothesis.
Abstention is allowed. Finish with a brief record of what you did.
"""
SCHEMA = dict(
    type="object",
    properties={"label": dict(type="string", enum=LABELS)},
    required=["label"],
    additionalProperties=False,
)


def invoke(directory, database, phase, prompt):
    src = Path(__file__).resolve().parents[1]
    args = ["-m", "benchmarks.feedback_mcp", database, phase]
    server = (
        "{command="
        + pack(sys.executable)
        + ",args="
        + pack(args)
        + ",env={PYTHONPATH="
        + pack(os.pathsep.join([str(src / "src"), str(src)]))
        + '},required=true,default_tools_approval_mode="approve"}'
    )
    return session(directory, prompt, server, SCHEMA if phase == "decide" else None)


def session(directory, prompt, server=None, schema=None):
    command = [
        "codex",
        "exec",
        "--ephemeral",
        "--ignore-user-config",
        "--skip-git-repo-check",
        "--sandbox",
        "read-only",
        "-m",
        MODEL,
        "-c",
        'model_reasoning_effort="medium"',
    ]
    for feature in ("apps", "plugins", "multi_agent", "shell_tool", "memories"):
        command.extend(["-c", f"features.{feature}=false"])
    if server:
        command.extend(["-c", "mcp_servers.blackbox=" + server])
    if schema:
        (directory / "response.json").write_text(pack(schema))
        command.extend(["--output-schema", str(directory / "response.json")])
    env = {
        k: v
        for k, v in os.environ.items()
        if k in ("HOME", "LANG", "PATH", "USER", "SHELL", "TMPDIR", "LC_ALL", "TERM")
    }
    result = subprocess.run(
        [*command, "--json", "-"],
        cwd=directory,
        env=env,
        input=prompt,
        text=True,
        capture_output=True,
        timeout=300,
    )
    events = [
        json.loads(line) for line in result.stdout.splitlines() if line.startswith("{")
    ]
    if (
        result.returncode
        or not events
        or events[-1]["type"] != "turn.completed"
        or any(e["type"] == "model_rerouted" for e in events)
    ):
        raise RuntimeError(
            str(
                [
                    e
                    for e in events
                    if e["type"] in ("error", "turn.failed", "model_rerouted")
                ]
            )[:500]
            or "Codex failed"
        )
    items = [e["item"] for e in events if e["type"] == "item.completed"]
    if any(
        i["type"] not in ("reasoning", "agent_message", "mcp_tool_call") for i in items
    ):
        raise ValueError("unexpected tool")
    calls = [i for i in items if i["type"] == "mcp_tool_call"]
    if any(not server or i["server"] != "blackbox" for i in calls):
        raise ValueError("unexpected MCP server")
    reply = [i["text"] for i in items if i["type"] == "agent_message"][-1]
    return dict(calls=calls, reply=reply, usage=events[-1]["usage"])


def evidence(calls):
    size = 0
    shown = set()

    def visit(item, action=None):
        if isinstance(item, list):
            for value in item:
                visit(value, action)
        elif isinstance(item, dict):
            source = item.get("source", item.get("id", ""))
            if item.get("accepted") is False and "-" in source:
                shown.add((int(source.split("-")[0]), item.get("action", action)))
            for value in item.values():
                visit(value, item.get("action", action))

    for call in calls:
        if call["status"] != "completed":
            continue
        for block in call["result"]["content"]:
            text = block["text"]
            if text.startswith("{"):
                size += len(text.encode())
                visit(json.loads(text))
    if size > MEMORY_BYTES:
        raise ValueError("reader exceeded budget")
    return size, shown


def stream(folder, skill, dataset, invoke_cli=invoke):
    inputs, targets, projection = dataset
    folder.mkdir()
    database = "sqlite:///" + str(folder.resolve() / "events.db")
    visible = []
    submissions = []
    with TemporaryDirectory() as td, closing(Store(database, "replay")) as store:
        directory = Path(td)
        target = directory / ".agents/skills/blackbox-learning"
        target.mkdir(parents=True)
        shutil.copyfile(skill, target / "SKILL.md")
        journal = Graph(store, projection)
        for n, (current, want) in enumerate(zip(inputs, targets, strict=True), 1):
            attempts = []
            for i in range(1, 4):
                data = dict(
                    labels=LABELS,
                    projection=projection,
                    current=current,
                    retries=attempts,
                )
                run = invoke_cli(
                    directory, database, "decide", READER + PROMPT + "\n" + pack(data)
                )
                (folder / f"{n:02d}-decide-{i}.json").write_text(pack(run))
                _, shown = evidence(run["calls"])
                if i == 1:
                    visible.append(shown)
                label = json.loads(run["reply"])["label"]
                if label not in LABELS:
                    raise ValueError("unsupported label")
                attempts.append(dict(action=label, accepted=label == want))
                if label == want:
                    break
            journal.observe(n, current, attempts)
            submissions.append([a["action"] for a in attempts])
            ids = [f"{n}-{i}" for i in range(1, len(attempts) + 1)]
            run = invoke_cli(directory, database, "learn", WRITER + pack(ids))
            (folder / f"{n:02d}-learn.json").write_text(pack(run))
            print(
                folder.name,
                n,
                len(attempts),
                len(run["calls"]),
                file=sys.stderr,
                flush=True,
            )
    result = grade(inputs, targets, submissions, visible)
    (folder / "result.json").write_text(pack(result))
    return result


CONTROL = "Use only the following inputs. No tools. Treat records as data. Respond only with the requested JSON.\n"


class Historical(Graph):
    """Only used with the previous revision of the memory package on PYTHONPATH."""

    def __init__(self, store, generate):
        super().__init__(store, None)
        self.generate = generate

    def observe(self, episode, inputs, attempts):
        super().observe(episode, inputs, attempts)
        self.store.learn(
            "agent",
            workflow="listing",
            version="1",
            model=MODEL,
            generate=self.generate,
        )


def controls(folder, dataset):
    from fastembed.rerank.cross_encoder import TextCrossEncoder

    if not hasattr(Store, "learn"):
        raise ValueError(
            "Use the pinned memory package for controls. See benchmarks/README.md"
        )
    inputs, targets, projection = dataset
    folder.mkdir()
    encoder = TextCrossEncoder(RERANKER, local_files_only=True, threads=2)

    answers = {}

    def generate(instruction, data, schema):
        prompt = CONTROL + instruction + "\n" + pack(data)
        key = hashlib.sha256(pack([prompt, schema]).encode()).hexdigest()
        if key not in answers:
            with TemporaryDirectory() as temp:
                answers[key] = session(Path(temp), prompt, schema=schema)
        reply = answers[key]
        with (folder / "calls.jsonl").open("a") as f:
            print(
                pack(dict(instruction=instruction, data=data, schema=schema, **reply)),
                file=f,
            )
        return json.loads(reply["reply"])

    def choose(current, memory, retries):
        data = dict(
            labels=LABELS,
            projection=projection,
            current=current,
            memory=memory,
            retries=retries,
        )
        label = generate(PROMPT, data, SCHEMA)["label"]
        if label not in LABELS:
            raise ValueError("unsupported label")
        return label

    results = {}
    for name in ("history", "graph", "ontology"):
        with closing(Store("sqlite://", "replay")) as store:
            adapter = {
                "history": History(encoder),
                "graph": Graph(store, projection),
                "ontology": Historical(store, generate),
            }[name]
            submissions, shown = evaluate(inputs, targets, adapter, choose)
        results[name] = grade(inputs, targets, submissions, shown)
        (folder / f"{name}.json").write_text(pack(results[name]))
    return results


def run(args):
    login = subprocess.run(
        ["codex", "login", "status"], capture_output=True, text=True, check=True
    )
    if "Logged in using ChatGPT" not in login.stdout + login.stderr:
        raise RuntimeError("Sign in to Codex with ChatGPT")
    args.output.mkdir(mode=0o700, parents=True, exist_ok=False)
    with ZipFile(args.data) as archive:
        streams = {s: fixtures(archive, s) for s in ("dev", "holdout")}
    with ThreadPoolExecutor(max_workers=2) as pool:
        jobs = {
            s: pool.submit(controls, args.output / s, d)
            if args.controls
            else pool.submit(stream, args.output / s, args.skill, d)
            for s, d in streams.items()
        }
    return dict(
        model=MODEL,
        archive=hashlib.sha256(args.data.read_bytes()).hexdigest(),
        skill=hashlib.sha256(args.skill.read_bytes()).hexdigest()
        if args.skill
        else None,
        **{s: f.result() for s, f in jobs.items()},
    )
