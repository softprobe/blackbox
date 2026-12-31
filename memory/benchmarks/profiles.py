"""Audit four complete Oracle runs and export scores without source text."""

import csv
import json
from pathlib import Path

from .adapters.blackbox import verify_install
from .datasets import cases, date_time, messages
from .models import FLASH, FLASH_SUITE
from .results import load_result, verify_run
from .scoring import render

# Oracle --all at softprobe/dev 08862c5, with Blackbox 043447b.
FROZEN = "51ae80b4a60d28268791594da5be324a13a91c0e4330276127e7d0aa4703e69f"
# Only for Hindsight. The 6e0334a adapter, normalization, reader and judge
# match the control. Its Blackbox package and trace format differ.
ARCHIVED_HINDSIGHT = "caf1f505bf5701199e3e84f731828bec1f28735e76a6aa7887e51196e46ec663"
# Published schema-only and guided runs from ad210c0. Read-only for reporting.
ARCHIVED_PROFILES = "ef24167d539b4152033cecfb238648fb9c0e95077e538591cff876d5ee674a2d"
ARMS = ("events", "generic", "guided", "hindsight")


def reported(case):
    return {
        f"e{i}": int(turn.date.timestamp()) * 10**9 + i
        for i, turn in enumerate(messages(case))
    }


def build_id(arm):
    from blackbox_memory import rdf_processor
    from blackbox_memory.ontology import load_ontology
    from blackbox_memory.ontology.definitions import digest

    path = Path(rdf_processor.__file__).with_name("events.yaml")
    return digest(
        ["default", f"rdf@{FLASH}/{arm}", digest(load_ontology(path.read_text()))]
    )


def audit(path, arm, case, expected_build):
    result = load_result(path, arm, FLASH_SUITE, case)
    (row,) = result["rows"]
    clock = reported(case)
    if (
        result["turns"] != len(clock)
        or row["sample_id"] != case["sample_id"]
        or not row["predicted"].strip()
        or row["correct"] != row["longmemeval_correct"]
        or row["context"] != render(row["ranked"])
        or row["chars"] != len(row["context"])
        or row["records"] != min(20, len(row["ranked"]))
    ):
        raise ValueError(f"Invalid score or reader input at {path}")
    if arm == "hindsight":
        return row
    cutoff = int(date_time(case["question_date"]).timestamp()) * 10**9
    trace = row["trace"]
    sources = [s for group in trace["evidence"] for s in group]
    calculation = trace["calculation"] or {}
    if any(len(group) != 1 for group in trace["evidence"]) or any(
        key not in clock or clock[key] > cutoff
        for key in sources + calculation.get("sources", [])
    ):
        raise ValueError(f"Missing or future source at {path}")
    if expected_build and (
        trace["pipeline"] != f"rdf@{FLASH}/{arm}"
        or trace["build"] != expected_build
        or [clock[s] for s in sources] != trace["reported"]
    ):
        raise ValueError(f"Invalid pipeline or source timestamps at {path}")
    return row


def compare(rows, left, right):
    gains = sum(r[left] > r[right] for r in rows)
    losses = sum(r[left] < r[right] for r in rows)
    return {"gained": gains, "lost": losses, "net": gains - losses}


def paired(data, control, hindsight, profiles):
    histories = cases(FLASH_SUITE, data, complete=True)
    if len(histories) != 500 or len({c["sample_id"] for c in histories}) != 500:
        raise ValueError("Expected 500 unique histories")
    groups = [
        (control / FLASH_SUITE, ("events",)),
        (hindsight / FLASH_SUITE, ("hindsight",)),
        (profiles / FLASH_SUITE, ("generic", "guided")),
    ]
    directories = {}
    for folder, arms in groups:
        if arms == ("events",):
            signature = folder / "run.sha256"
            if not signature.is_file() or signature.read_text() != FROZEN:
                raise ValueError(f"Expected the fixed event control at {folder}")
        else:
            archived = (
                (ARCHIVED_PROFILES,)
                if arms == ("generic", "guided")
                else (FROZEN, ARCHIVED_HINDSIGHT)
            )
            verify_run(folder, FLASH_SUITE, histories, archived=archived)
        expected = {f"{a}-{case['sample_id']}" for a in arms for case in histories}
        actual = {p.stem for p in folder.glob("*.json")}
        errors = {p.stem for p in folder.glob("*.errors")}
        if actual != expected or errors - expected:
            raise ValueError(f"Missing or unexpected results at {folder}")
        directories.update({arm: folder for arm in arms})
    builds = {arm: build_id(arm) for arm in ("guided", "generic")}
    rows = []
    for case in histories:
        key = case["sample_id"]
        question_time = date_time(case["question_date"])
        later = {turn.session for turn in messages(case) if turn.date > question_time}
        row = {
            "question_id": key,
            "category": case["qa"][0]["category"],
            "later_sessions": len(later),
        }
        for arm in ARMS:
            path = directories[arm] / f"{arm}-{key}.json"
            result = audit(path, arm, case, builds.get(arm))
            row[arm] = result["correct"]
            log = path.with_suffix(".errors")
            row[arm + "_errors"] = (
                len(log.read_text().splitlines()) if log.exists() else 0
            )
            if arm != "hindsight":
                trace = result["trace"]
                row[arm + "_calculation"] = int(bool(trace["calculation"]))
                row[arm + "_inference"] = int(bool(trace["derived"]))
        rows.append(row)
    return rows


def summarize(rows):
    groups = {"all": rows}
    for category in sorted({r["category"] for r in rows}):
        groups[category] = [r for r in rows if r["category"] == category]
    groups["later"] = [r for r in rows if r["later_sessions"]]
    groups["no_later"] = [r for r in rows if not r["later_sessions"]]
    groups["abstention"] = [r for r in rows if r["question_id"].endswith("_abs")]
    return {
        "scores": {
            key: dict(n=len(group), **{arm: sum(r[arm] for r in group) for arm in ARMS})
            for key, group in groups.items()
        },
        "paired": {
            f"{left}_vs_{right}": compare(rows, left, right)
            for left in ["guided", "generic", "events"]
            for right in ["generic", "events", "hindsight"]
            if ARMS.index(right) < ARMS.index(left) or right == "hindsight"
        },
        "failed_attempts": {arm: sum(r[arm + "_errors"] for r in rows) for arm in ARMS},
        "typed_calculations": {
            arm: sum(r[arm + "_calculation"] for r in rows)
            for arm in ARMS
            if arm != "hindsight"
        },
    }


def export(args):
    verify_install("guided")
    rows = paired(args.data, args.control, args.hindsight, args.profiles)
    args.output.mkdir(parents=True, exist_ok=True)
    with (args.output / "paired.csv").open("w", newline="") as target:
        writer = csv.DictWriter(target, fieldnames=list(rows[0]), lineterminator="\n")
        writer.writeheader()
        writer.writerows(rows)
    report = summarize(rows)
    report["fingerprints"] = {
        key: (getattr(args, key) / FLASH_SUITE / "run.sha256").read_text()
        for key in ("control", "profiles", "hindsight")
    }
    summary = json.dumps(report, indent=2)
    (args.output / "scores.json").write_text(summary + "\n")
    return report
