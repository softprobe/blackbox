import json
import sys
from concurrent.futures import FIRST_COMPLETED, ProcessPoolExecutor, wait
from functools import partial
from itertools import islice
from time import perf_counter

from .adapters import engine
from .adapters.blackbox import PROFILES, verify_install
from .datasets import date_time, messages
from .models import FLASH_SUITE, vertex
from .results import load_result, prepare
from .scoring import answer, grade, render

SETUP_ERRORS = (AttributeError, ImportError, LookupError, NameError, TypeError)


def run_case(case, system, suite, url):
    turns = messages(case)
    timings = []
    predictions = {}
    client = vertex("global") if suite == FLASH_SUITE else vertex()
    start = perf_counter()
    as_of = int(date_time(case["question_date"]).timestamp()) * 10**9
    with client, engine(system, turns, suite, url, as_of=as_of) as recall:
        write = perf_counter() - start
        for qa in case["qa"]:
            query = qa["question"]
            start = perf_counter()
            records = recall(query, qa.get("task", ""))
            elapsed = perf_counter() - start
            context = render(records)
            timings.append(
                {
                    "read_s": elapsed,
                    "records": len(records[:20]),
                    "chars": len(context),
                    "context": context,
                    "ranked": records,
                    "trace": getattr(recall, "trace", None),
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
        "write_s": write,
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
