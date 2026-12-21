import csv
import hashlib
import json
from pathlib import Path
from statistics import mean, median

from .adapters import SYSTEMS
from .models import FLASH_SUITE

ROOT = Path(__file__).resolve().parent
MESSAGE_FINGERPRINTS = {
    "travel": "0a60e46c68dd172e597e0e4d474233051c4e19cabd76d2247cdd1192a41dbc99",
    "oracle": "1b9da4d8d05d56f89417ef839a0dadfde0da9b41437c15d81a5e4155114f5923",
}


def fingerprint(suite, histories, *, rdf=False):
    digest = hashlib.sha256(json.dumps([suite, histories], sort_keys=True).encode())
    files = [*ROOT.glob("*.py"), *ROOT.glob("adapters/*.py"), ROOT / "requirements.txt"]
    if rdf:
        files.append(ROOT / "requirements-ontology.txt")
    else:
        files.append(ROOT.parent / "pyproject.toml")
        source = ROOT.parent / "src" / "blackbox_memory"
        files.extend(
            p for p in source.rglob("*") if p.suffix in {".py", ".sql", ".yaml"}
        )
    for path in sorted(files):
        digest.update(str(path.relative_to(ROOT.parent)).encode())
        digest.update(path.read_bytes())
    return digest.hexdigest()


def prepare(directory, suite, histories, *, rdf=False):
    directory.mkdir(parents=True, exist_ok=True)
    signature = directory / "run.sha256"
    expected = fingerprint(suite, histories, rdf=rdf)
    if not signature.exists():
        if any(directory.glob("*.json")) or any(directory.glob("*.errors")):
            raise ValueError("Unidentified previous run. Use a fresh --output")
        signature.write_text(expected)
    if signature.read_text() != expected:
        raise ValueError("Results belong to a different run. Use a fresh --output")


def verify_run(directory, suite, histories, *, rdf=False, archived=()):
    signature = directory / "run.sha256"
    if not signature.is_file():
        raise ValueError(f"Missing run fingerprint at {directory}")
    actual = signature.read_text()
    if actual not in archived and actual != fingerprint(suite, histories, rdf=rdf):
        raise ValueError(f"Unexpected run fingerprint for {directory}")


def load_result(path, system, suite, case):
    result = json.loads(path.read_text())
    expected = [
        (q["question_id"], q["question"], q["answer"], q["category"])
        for q in case["qa"]
    ]
    actual = [
        (r["id"], r["question"], r["ground_truth"], r["category"])
        for r in result["rows"]
    ]
    if (result["system"], result["suite"], result["case"], actual) != (
        system,
        suite,
        case["sample_id"],
        expected,
    ) or any(r["correct"] not in (0, 1) for r in result["rows"]):
        raise ValueError(f"Mismatched result {path}")
    return result


def report(
    directory, suite, histories, csv_path=None, systems=SYSTEMS, *, first=None, rdf=None
):
    sources = dict.fromkeys(systems, directory)
    if rdf:
        sources["ontology"] = rdf
    for folder in set(sources.values()):
        expected = {
            f"{s}-{c['sample_id']}"
            for s, source in sources.items()
            if source == folder
            for c in histories
        }
        extras = {
            p.stem for p in folder.iterdir() if p.suffix in (".json", ".errors")
        } - expected
        if extras:
            raise ValueError(f"Unexpected cases {sorted(extras)}")
    histories = histories[:first]
    paired = {q["question_id"] for c in histories for q in c["qa"]}
    records = []
    for system, folder in sources.items():
        for case in histories:
            stem = f"{system}-{case['sample_id']}"
            path = folder / (stem + ".json")
            errors = path.with_suffix(".errors")
            attempts = errors.read_text().splitlines() if errors.exists() else []
            if not path.exists() and not attempts:
                raise ValueError(f"Missing result {path}")
            result = load_result(path, system, suite, case) if path.exists() else None
            for i, qa in enumerate(case["qa"]):
                row = {
                    "system": system,
                    "history": case["sample_id"],
                    "id": qa["question_id"],
                    "category": qa["category"],
                    "errors": " ".join(attempts),
                }
                if result:
                    row["write_s"] = result["write_s"]
                    answer_row = result["rows"][i]
                    for field in ("correct", "f1", "read_s", "records", "chars"):
                        row[field] = answer_row[field]
                else:
                    paired.discard(row["id"])
                records.append(row)
    if csv_path:
        fields = [
            "system",
            "history",
            "id",
            "category",
            "errors",
            "write_s",
            "correct",
            "f1",
            "read_s",
            "records",
            "chars",
        ]
        with csv_path.open("w", newline="") as stream:
            writer = csv.DictWriter(stream, fieldnames=fields, lineterminator="\n")
            writer.writeheader()
            writer.writerows(records)
    summary = {}
    for name in sources:
        all_rows = [r for r in records if r["system"] == name]
        scored = [r for r in all_rows if "correct" in r]
        paired_rows = [r for r in scored if r["id"] in paired]
        writes = {
            r["history"]: r["write_s"] for r in paired_rows if r["write_s"] is not None
        }
        reads = [r["read_s"] for r in paired_rows if r["read_s"] is not None]
        summary[name] = {
            "scored": len(scored),
            "failed": len(all_rows) - len(scored),
            "correct": sum(r["correct"] for r in scored),
            "paired_n": len(paired_rows),
            "paired_correct": sum(r["correct"] for r in paired_rows),
            "paired_f1": mean(r["f1"] for r in paired_rows) if paired_rows else None,
            "paired_median_write_s": median(writes.values()) if writes else None,
            "paired_median_read_s": median(reads) if reads else None,
            "paired_empty": sum(r["records"] == 0 for r in paired_rows),
            "paired_mean_chars": mean(r["chars"] for r in paired_rows)
            if paired_rows
            else None,
        }
    return summary


def export(args, histories):
    directory = args.output / args.suite
    verify_run(directory, args.suite, histories)
    if args.suite == FLASH_SUITE:
        sizes = (50, 100, 200, 300, 400, 500) if args.all else (50, 100)
        return {
            n: report(
                directory,
                args.suite,
                histories,
                args.output / f"oracle-{n}.csv",
                args.systems,
                first=n,
            )
            for n in sizes
        }

    rdf = args.rdf / args.suite if args.rdf else None
    if rdf:
        verify_run(
            rdf,
            args.suite,
            histories,
            rdf=True,
            archived=(MESSAGE_FINGERPRINTS[args.suite],),
        )
    suffix = "-rdf" if rdf else ""
    return report(
        directory,
        args.suite,
        histories,
        args.output / f"{args.suite}{suffix}.csv",
        args.systems,
        rdf=rdf,
    )
