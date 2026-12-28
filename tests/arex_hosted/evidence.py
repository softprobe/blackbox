"""Cross-check Playwright's browser, SQL and driver receipts against the case list."""

import base64
import json
import re
from collections import Counter
from datetime import datetime
from hashlib import sha256
from pathlib import Path

FIXED_JSON_BODIES = {"badJson": b"{", "nullJson": b"null", "missing": b"{}"}


def check_target(case, operation, effect, receipts):
    if effect == "retry":
        expected = [(1, 503), (2, 200)]
    elif effect == "timeout":
        expected = [(1, "timeout")]
    else:
        expected = [(1, int(effect) if effect.isdigit() else 200)]
    hits = [hit for hit in receipts if hit["operation"] == operation]
    actual = [(hit["attempt"], hit["outcome"]) for hit in hits]
    assert actual == expected, (case, operation, actual, expected)
    if effect == "retry":
        first, retry = hits
        assert first["traceId"] != retry["traceId"], (case, "Retry reused trace")
        assert first["replayId"] != retry["replayId"], (case, "Retry reused replay ID")
    if effect in FIXED_JSON_BODIES:
        wire = b"http\n200\napplication/json\n" + FIXED_JSON_BODIES[effect]
        assert hits[0]["deliveredDigest"] == sha256(wire).hexdigest(), (
            case,
            operation,
            effect,
            "unexpected response bytes",
        )


def results(suites):
    for suite in suites:
        for spec in suite.get("specs", []):
            for test in spec["tests"]:
                for result in test["results"]:
                    yield spec["title"].split()[0], result
        yield from results(suite.get("suites", []))


def label(value):
    return sha256(value.encode()).hexdigest()[:16]


def check_routing(case, entries, sessions):
    expected = [200] if case == "X02" else [200, 401]
    assert len(sessions) == len(expected), case
    for receipts, outcome in zip(sessions, expected, strict=True):
        assert len(receipts) == 1, case
        check_target(case, "search", str(outcome), receipts)
    if case == "X02":
        assert entries == [
            {"action": action, "path": "/api/flights/search", "status": 200}
            for action in ("browser", "unmarked-api")
        ], case


def verify_deliveries(report, provider):
    sessions = set()
    calls = set()
    traces = {}
    rows = []
    lines = Path(__file__).with_name("cases.txt").read_text().splitlines()
    targets = {case: (op, effect) for case, op, effect in map(str.split, lines)}
    assert len(targets) == len(lines) == 88
    assert Counter(case for case, _ in results(report["suites"])) == Counter(
        targets.keys()
    ), "Expected all 88 unique cases, without skips or retries"
    cases = []
    for case, result in results(report["suites"]):
        assert result["status"] == "passed" and result["retry"] == 0, case
        cases.append(case)
        start = datetime.fromisoformat(result["startTime"]).timestamp() * 1000
        hits = [
            event
            for event in provider
            if start <= event["ms"] <= start + result["duration"]
        ]
        assert len(hits) == int(case in ("X01", "X02", "X03")), case
        data = {
            item["name"]: json.loads(base64.b64decode(item["body"]))
            for item in result["attachments"]
            if item["contentType"] == "application/json" and "body" in item
        }
        sessions_for_case = [
            d for name, d in data.items() if name.startswith("delivery-")
        ]
        assert len(sessions_for_case) == (2 if case in ("X01", "X03") else 1)
        journey = data["journey"]
        assert journey["entries"] and "database" in journey, case
        if "independent" in data:
            journey["entries"].append(data["independent"])
        if case.startswith("X"):
            check_routing(
                case,
                data["journey"]["entries"],
                [d["receipts"] for d in sessions_for_case],
            )
        else:
            check_target(case, *targets[case], sessions_for_case[0]["receipts"])
        if case == "P20":
            receipts = sessions_for_case[0]["receipts"]
            assert len(receipts) == 7 and receipts[-2]["operation"] == "issue"
            check_target(case, "ticketed", "200", receipts[-1:])
        for delivery in sessions_for_case:
            owner = delivery["owner"]
            assert owner not in sessions
            sessions.add(owner)
            for receipt in delivery["receipts"]:
                assert receipt["sessionId"] == owner
                assert re.fullmatch(r"(?!0{32}$)[0-9a-f]{32}", receipt["replayId"]), (
                    case
                )
                assert receipt["replayId"] != receipt["traceId"]
                binding = (owner, receipt["replayId"])
                assert traces.setdefault(receipt["traceId"], binding) == binding, case
                assert (
                    receipt["selectedDigest"] == receipt["deliveredDigest"]
                    and receipt["deliveredDigest"]
                )
                pair = (receipt["replayId"], receipt["callId"])
                assert pair not in calls
                calls.add(pair)
                rows.append(
                    {
                        "case": case,
                        **{
                            k: label(receipt[k])
                            for k in ("sessionId", "callId", "traceId", "replayId")
                        },
                        **{
                            k: receipt[k]
                            for k in (
                                "operation",
                                "attempt",
                                "outcome",
                                "selectedDigest",
                                "deliveredDigest",
                            )
                        },
                    }
                )
    assert len(provider) == 3 and all(
        p["method"] == "POST"
        and p["provider"] == 8084
        and p["path"] == "/ndc/v21.3/airshopping"
        and not p["bound"]
        for p in provider
    )
    assert (
        len(sessions) == 90
        and len(traces) == len({row["replayId"] for row in rows}) == 174
        and len(calls) == 268
        and len({row["operation"] for row in rows}) == 13
    )
    return {
        "passed": sorted(cases),
        "sessions": len(sessions),
        "rootTraces": len(traces),
        "operations": len({row["operation"] for row in rows}),
        "provider": provider,
        "receipts": rows,
    }
