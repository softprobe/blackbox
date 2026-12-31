import json
import sys
from concurrent.futures import FIRST_COMPLETED, ProcessPoolExecutor, wait
from contextlib import nullcontext
from datetime import timedelta
from functools import partial
from itertools import islice
from time import perf_counter

from . import amb
from .adapters import engine, hindsight
from .adapters.blackbox import PROFILES, verify_install
from .datasets import date_time, messages
from .models import FLASH_SUITE, S_SUITE, vertex
from .results import load_result, prepare
from .scoring import answer, grade, render

SETUP_ERRORS = (AttributeError, ImportError, LookupError, NameError, TypeError)


def run_case(case, system, suite, url):
    turns = messages(case)
    timings = []
    predictions = {}
    client = vertex("global") if suite in (FLASH_SUITE, S_SUITE) else vertex()
    start = perf_counter()
    stamp = date_time(case["question_date"])
    as_of = int(stamp.timestamp()) * 10**9
    if suite == S_SUITE:
        next_day = stamp.replace(hour=0, minute=0) + timedelta(days=1)
        as_of = int(next_day.timestamp()) * 10**9 - 1
    replay = suite == S_SUITE and system == "hindsight"
    source = (
        nullcontext(None) if replay else engine(system, turns, suite, url, as_of=as_of)
    )
    with client, source as recall:
        write = perf_counter() - start
        for qa in case["qa"]:
            query = qa["question"]
            start = perf_counter()
            if replay:
                context = case["replay"]
                records = []
                trace = {"archive": hindsight.ARCHIVE_SHA}
            else:
                records = recall(query, qa.get("task", ""))
                trace = getattr(recall, "trace", None)
                context = trace.pop("context") if suite == S_SUITE else render(records)
            elapsed = perf_counter() - start
            timings.append(
                {
                    "read_s": None if replay else elapsed,
                    "records": context.count("## Memory ")
                    if replay
                    else len(records[:20]),
                    "chars": len(context),
                    "context": context,
                    "ranked": records,
                    "trace": trace,
                }
            )
            predictions[query] = answer(
                client, context, query, case["question_date"], suite
            )
    rows = grade(case, predictions, suite)
    for row, timing in zip(rows, timings, strict=True):
        row.update(timing)
    return {
        "system": system,
        "suite": suite,
        "case": case["sample_id"],
        "write_s": None if replay else write,
        "turns": len(turns),
        "rows": rows,
    }


def run_history(case, *, system, suite, url, directory):
    path = directory / f"{system}-{case['sample_id']}.json"
    if path.exists():
        load_result(path, system, suite, case)
        return None
    print("Running", path.name, flush=True)
    try:
        result = run_case(case, system, suite, url)
    except Exception as exc:
        with path.with_suffix(".errors").open("a") as log:
            print(type(exc).__name__, file=log)
        print("FAILED", path.name, type(exc).__name__, file=sys.stderr, flush=True)
        if isinstance(exc, SETUP_ERRORS):
            raise
        return path.name
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(result, indent=2))
    tmp.replace(path)
    return None


def parallel(evaluate, histories, workers):
    remaining = iter(histories)
    pending = set()
    with ProcessPoolExecutor(max_workers=workers) as pool:
        while True:
            pending.update(
                pool.submit(evaluate, case)
                for case in islice(remaining, workers - len(pending))
            )
            if not pending:
                return
            finished, pending = wait(pending, return_when=FIRST_COMPLETED)
            for job in finished:
                yield job.result()


def run(args, histories):
    if args.suite == S_SUITE:
        amb.verify()
    if args.system in (*PROFILES, "ontology"):
        verify_install(args.system)
    directory = args.output / args.suite
    prepare(directory, args.suite, histories, rdf=args.system == "ontology")
    evaluate = partial(
        run_history,
        system=args.system,
        suite=args.suite,
        url=args.hindsight_url,
        directory=directory,
    )
    if args.suite == S_SUITE and args.system == "hindsight":
        histories = hindsight.replay(
            histories, args.data.with_name("hindsight-s.json.gz")
        )
    results = (
        map(evaluate, histories)
        if args.workers == 1
        else parallel(evaluate, histories, args.workers)
    )
    try:
        failed = list(filter(None, results))
    except SETUP_ERRORS as exc:
        raise SystemExit(f"Stopped benchmark after {type(exc).__name__}") from None
    if failed:
        raise SystemExit(f"Incomplete cases: {failed}")
