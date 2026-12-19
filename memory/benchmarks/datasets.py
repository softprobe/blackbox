import hashlib
import json
import re
from collections import Counter
from dataclasses import dataclass
from datetime import UTC, datetime

from .models import FLASH_SUITE, S_SUITE

CLEANED_S = "d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442"
ORACLE = "821a2034d219ab45846873dd14c14f12cfe7776e73527a483f9dac095d38620c"


@dataclass(frozen=True)
class Turn:
    session: int
    date: datetime
    role: str
    text: str
    task: str


def sample_order(row):
    return hashlib.sha256(("blackbox-1:" + row["question_id"]).encode()).digest()


def select(data, n):
    ids = [r["question_id"] for r in data]
    counts = Counter(r["question_type"] for r in data)
    if not counts or min(counts.values()) < n or n < 1 or len(set(ids)) != len(ids):
        raise ValueError("Invalid stratum size or duplicate question IDs")

    return [
        r
        for c in sorted(counts)
        for r in sorted((r for r in data if r["question_type"] == c), key=sample_order)[
            :n
        ]
    ]


def travel():
    first = "My default departure airport is SEA."
    cases = [
        ("default", "", "", [("", "SEA")]),
        (
            "replace",
            "Use PDX instead of SEA as my default departure airport.",
            "",
            [("", "PDX")],
        ),
        (
            "also",
            "PDX also works for departures. Keep SEA as an option.",
            "",
            [("", "SEA PDX")],
        ),
        (
            "scope",
            "For trip 42 only, fly from PDX.",
            "trip-42",
            [("trip-42", "PDX"), ("trip-43", "SEA"), ("", "SEA")],
        ),
        (
            "withdraw",
            "I no longer have a preferred departure airport.",
            "",
            [("", "NONE")],
        ),
        ("confirm", "I still prefer to depart from SEA.", "", [("", "SEA")]),
    ]
    result = []
    for name, second, scope, checks in cases:
        conv = {}
        for i, text in enumerate([first, second], 1):
            if text:
                conv[f"session_{i}"] = [
                    {"speaker": "user", "text": text, "task": scope if i == 2 else ""}
                ]
                conv[f"session_{i}_date_time"] = f"2025/01/0{i} 10:00"
        qa = []
        for task, answer in checks:
            where = f"for {task}" if task else "by default"
            qa.append(
                {
                    "question": f"Which departure airport codes apply {where}?",
                    "task": task,
                    "category": name,
                    "answer": answer,
                    "question_id": f"{name}-{task or 'default'}",
                }
            )
        result.append(
            {
                "sample_id": name,
                "conversation": conv,
                "qa": qa,
                "question_date": "2025/01/03 10:00",
            }
        )
    return result


def flash_sample(data, complete):
    seen = {r["question_id"].removesuffix("_abs") for r in select(data, 2)}
    result = []
    ordered = sorted(data, key=sample_order)
    for row in ordered:
        family = row["question_id"].removesuffix("_abs")
        if family not in seen:
            seen.add(family)
            result.append(row)
        if len(result) == 100:
            break
    else:
        raise ValueError("Insufficient independent question IDs")
    if complete:
        prefix = {case["question_id"] for case in result}
        result.extend(row for row in ordered if row["question_id"] not in prefix)
    return result


def cases(suite, path=None, count=2, *, complete=False):
    if suite == "travel":
        return travel()
    from agents_memory.benchmarks.longmemeval import _normalize

    raw = path.read_bytes()
    if suite == S_SUITE:
        if hashlib.sha256(raw).hexdigest() != CLEANED_S:
            raise ValueError("Expected the pinned cleaned LongMemEval-S file")
        return [
            dict(_normalize(row), question_date=row["question_date"])
            for row in json.loads(raw)
        ]
    if hashlib.sha256(raw).hexdigest() != ORACLE:
        raise ValueError("Expected the pinned LongMemEval oracle file")
    data = json.loads(raw)
    rows = flash_sample(data, complete) if suite == FLASH_SUITE else select(data, count)
    return [dict(_normalize(row), question_date=row["question_date"]) for row in rows]


def date_time(value):
    stamp = re.sub(r" \([A-Za-z]+\)", "", value)
    return datetime.strptime(stamp, "%Y/%m/%d %H:%M").replace(tzinfo=UTC)


def messages(case):
    turns = []
    conv = case["conversation"]
    for i in range(1, 1 + sum(bool(re.fullmatch("session_[0-9]+", k)) for k in conv)):
        dt = date_time(conv[f"session_{i}_date_time"])
        for m in conv[f"session_{i}"]:
            turns.append(Turn(i, dt, m["speaker"], m["text"], m.get("task", "")))
    if not turns or any(t.role not in {"user", "assistant"} for t in turns):
        raise ValueError("Missing history or unexpected speaker")
    return turns


def content(turn):
    return f"[{turn.task}] {turn.text}" if turn.task else turn.text
