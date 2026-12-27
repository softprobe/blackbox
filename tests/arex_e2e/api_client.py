"""Minimal authenticated HTTP client for E2E fixture ID discovery."""

from __future__ import annotations

from typing import Any

import requests
from support import api_url, unwrap_body


def string_field(m: dict[str, Any], *keys: str) -> str:
    for k in keys:
        v = m.get(k)
        if isinstance(v, str) and v:
            return v
    return ""


def unwrap_tr(doc: dict[str, Any]) -> dict[str, Any]:
    """Expose unsuccessful Arex API responses as _error."""
    if not isinstance(doc, dict):
        return {}
    rst = doc.get("responseStatusType")
    if isinstance(rst, dict):
        code = rst.get("responseCode")
        if code is not None and int(code) != 0:
            desc = str(rst.get("responseDesc") or "API error")
            return {"_error": desc}
    for key in ("body", "result"):
        inner = doc.get(key)
        if isinstance(inner, dict):
            return inner
    return doc


class SpAPI:
    def __init__(self, base: str | None = None) -> None:
        self.base = (base or api_url()).rstrip("/")
        self.token: str | None = None
        self.session = requests.Session()
        self.session.headers.update({"Accept": "application/json", "Accept-Encoding": "identity"})

    def login_guest(self) -> None:
        r = self.session.post(f"{self.base}/api/login/loginAsGuest", json={}, timeout=60)
        r.raise_for_status()
        inner = unwrap_body(r.json())
        tok = inner.get("accessToken")
        if not isinstance(tok, str) or not tok:
            raise RuntimeError(f"guest login: no accessToken in {inner}")
        self.token = tok

    def _headers(self, content_type: str = "application/json") -> dict[str, str]:
        h = {"Accept": "application/json", "Accept-Encoding": "identity"}
        if content_type:
            h["Content-Type"] = content_type
        if self.token:
            h["access-token"] = self.token
        return h

    def post_json(self, path: str, payload: Any) -> dict[str, Any]:
        r = self.session.post(
            f"{self.base}{path}",
            json=payload,
            headers=self._headers(),
            timeout=120,
        )
        r.raise_for_status()
        doc = r.json()
        return doc if isinstance(doc, dict) else {}

    def get_json(self, path: str) -> dict[str, Any]:
        r = self.session.get(f"{self.base}{path}", headers=self._headers(""), timeout=60)
        r.raise_for_status()
        doc = r.json()
        return doc if isinstance(doc, dict) else {}

    def tr_post(self, path: str, payload: Any) -> dict[str, Any]:
        inner = unwrap_tr(self.post_json(path, payload))
        if err := inner.get("_error"):
            raise RuntimeError(f"{path}: {err}")
        return inner

    def first_plan_item_id(self, plan_id: str) -> str:
        inner = self.tr_post("/api/report/queryPlanItemStatistics", {"planId": plan_id})
        lst = inner.get("planItemStatisticList") or []
        if isinstance(lst, list):
            for item in lst:
                if isinstance(item, dict):
                    pid = string_field(item, "planItemId", "id")
                    if pid:
                        return pid
        raise RuntimeError(f"no plan item for plan {plan_id}")

    def replay_cases(self, item_id: str) -> list[dict[str, Any]]:
        report = self.tr_post(
            "/api/report/queryReplayCase",
            {"planItemId": item_id, "pageIndex": 1, "pageSize": 50, "needTotal": True},
        )
        rows = report["items"]
        assert rows and report["totalCount"] == len(rows)
        return rows
