"""Evaluate Blackbox memory and compare providers on the same histories."""

import argparse
import json
from pathlib import Path

from . import profiles, results, runner
from .adapters import FLASH_SYSTEMS, SYSTEMS
from .adapters.blackbox import PROFILES
from .datasets import cases
from .models import FLASH_SUITE, S_SUITE


def main(argv=None):
    parser = argparse.ArgumentParser(prog="python -m benchmarks", description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    learning = commands.add_parser(
        "learning", help="Replay saved action streams with the Codex skill"
    )
    learning.add_argument("--data", type=Path, required=True)
    method = learning.add_mutually_exclusive_group(required=True)
    method.add_argument("--skill", type=Path)
    method.add_argument("--controls", action="store_true")
    learning.add_argument("--output", type=Path, required=True)
    run = commands.add_parser("run", help="Ingest, recall and score one system")
    report = commands.add_parser("report", help="Pair scores and export numeric CSVs")
    audit = commands.add_parser(
        "profiles", help="Audit fixed, generic, guided and Hindsight runs"
    )
    for command in (run, report, audit):
        command.add_argument("--output", type=Path, required=True)
        command.add_argument(
            "--data",
            type=Path,
            required=command is audit,
            help="Pinned LongMemEval JSON",
        )
    for command in (run, report):
        command.add_argument(
            "suite", choices=("travel", "oracle", FLASH_SUITE, S_SUITE)
        )
        command.add_argument(
            "--per-category",
            type=int,
            help="Questions per category for oracle (default 2)",
        )
        command.add_argument(
            "--all",
            action="store_true",
            help="All 500 questions for oracle-flash (default 100)",
        )
    run.add_argument("system", choices=(*SYSTEMS, "generic", "guided", "ontology"))
    run.add_argument("--workers", type=int, default=1)
    run.add_argument("--hindsight-url", help="Disposable Hindsight API endpoint")
    report.add_argument("--systems", nargs="+", help="Systems in the results directory")
    report.add_argument("--rdf", type=Path, help="Include a separate message RDF run")
    for name in ("control", "hindsight", "profiles"):
        audit.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args(argv)
    if args.command == "learning":
        from .codex_learning import run as replay_learning

        print(json.dumps(replay_learning(args), indent=2))
        return

    if args.command == "profiles":
        print(json.dumps(profiles.export(args), indent=2))
        return

    replay = args.suite == S_SUITE
    flash = args.suite in (FLASH_SUITE, S_SUITE)
    if args.suite != "travel" and not args.data:
        parser.error("--data is required for LongMemEval")
    if args.all and args.suite != FLASH_SUITE:
        parser.error("--all applies only to oracle-flash")
    if args.per_category is not None and (
        args.suite != "oracle" or args.per_category < 1
    ):
        parser.error("--per-category requires oracle and a positive count")
    supported = (*PROFILES, "hindsight") if flash else SYSTEMS
    if replay:
        supported = FLASH_SYSTEMS
    if args.command == "run":
        if replay and args.hindsight_url:
            parser.error("LongMemEval-S uses an archived retrieval")
        if args.workers < 1:
            parser.error("Use at least one worker")
        if args.system == "hindsight" and not replay and not args.hindsight_url:
            parser.error("Supply a disposable --hindsight-url")
        if not flash:
            supported = (*supported, "ontology")
        if args.system not in supported:
            parser.error(f"{args.system} does not support {args.suite}")
    else:
        if flash and args.rdf:
            parser.error("--rdf applies only to travel and oracle")
        args.systems = args.systems or (FLASH_SYSTEMS if flash else SYSTEMS)
        if set(args.systems) - set(supported) or len(set(args.systems)) != len(
            args.systems
        ):
            parser.error(f"Expected unique systems from {supported}")

    histories = cases(args.suite, args.data, args.per_category or 2, complete=args.all)
    if args.command == "run":
        runner.run(args, histories)
    else:
        print(json.dumps(results.export(args, histories), indent=2))


if __name__ == "__main__":
    main()
