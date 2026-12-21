import hashlib
import json
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from benchmarks import datasets, runner, scoring
from benchmarks.adapters import FLASH_SYSTEMS
from benchmarks.adapters.blackbox import event_records
from benchmarks.models import FLASH_SUITE
from benchmarks.results import report


def test_oracle_excludes_development_families_and_keeps_nested_order(
    tmp_path, monkeypatch
):
    data = [
        {
            "question_id": f"{c}{i}" + suffix,
            "question_type": c,
            "question_date": "2025/01/01 10:00",
        }
        for c in ("a", "b")
        for i in range(70)
        for suffix in ("", "_abs")
    ]
    path = tmp_path / "input.json"
    path.write_text(json.dumps(data))
    with pytest.raises(ValueError, match="pinned"):
        datasets.cases(FLASH_SUITE, path)

    def load(rows):
        path.write_text(json.dumps(rows))
        monkeypatch.setattr(
            datasets, "ORACLE", hashlib.sha256(path.read_bytes()).hexdigest()
        )
        return datasets.cases(FLASH_SUITE, path)

    cases = load(data)
    assert len(cases) == 100
    assert cases == load(data[::-1])
    development = {
        x["question_id"].removesuffix("_abs") for x in datasets.select(data, 2)
    }
    selected = {c["sample_id"].removesuffix("_abs") for c in cases}
    assert len(selected) == 100 and not selected & development
    assert all(c["question_date"] == "2025/01/01 10:00" for c in cases)


def test_flash_judge_preserves_prompt_and_rejects_unknown_verdicts():
    create = Mock()
    choice = SimpleNamespace(
        message=SimpleNamespace(content="No."), finish_reason="stop"
    )
    create.return_value.choices = [choice]
    scoring.flash_verdict(create, messages=["same"], max_tokens=10)
    assert create.call_args.kwargs == {
        "messages": ["same"],
        "max_tokens": 2048,
        "reasoning_effort": "low",
    }
    for response in ("", "unknown", "yesterday", None):
        choice.message.content = response
        with pytest.raises(ValueError):
            scoring.flash_verdict(create, max_tokens=10)
    choice.message.content = "yes"
    choice.finish_reason = "length"
    with pytest.raises(ValueError):
        scoring.flash_verdict(create, max_tokens=10)


def test_flash_report_is_nested_paired_and_keeps_failures(tmp_path):
    import csv

    cases = datasets.travel()[:2]
    for system in FLASH_SYSTEMS:
        for case in cases:
            path = tmp_path / f"{system}-{case['sample_id']}.json"
            if case == cases[1] and system == "hindsight":
                path.with_suffix(".errors").write_text("TimeoutError\n")
                continue
            qa = case["qa"][0]
            row = scoring.grade(case, {qa["question"]: qa["answer"]}, "travel")[0]
            row.update(read_s=1, chars=3, records=1)
            path.write_text(
                json.dumps(
                    {
                        "system": system,
                        "suite": FLASH_SUITE,
                        "case": case["sample_id"],
                        "rows": [row],
                        "write_s": 2,
                    }
                )
            )
    small = tmp_path / "small.csv"
    first = report(tmp_path, FLASH_SUITE, cases, small, systems=FLASH_SYSTEMS, first=1)
    full = report(tmp_path, FLASH_SUITE, cases, systems=FLASH_SYSTEMS, first=2)
    assert first["hindsight"]["failed"] == 0
    assert full["hindsight"]["failed"] == 1
    assert full["events"]["scored"] == 2 and full["events"]["paired_n"] == 1
    with small.open(newline="") as stream:
        assert [r["id"] for r in csv.DictReader(stream)] == ["default-default"] * 2


def test_flash_answer_model_and_shared_budget():
    client = Mock()
    response = client.models.generate_content.return_value
    response.text = "Paris"
    response.candidates = [SimpleNamespace(finish_reason="STOP")]
    assert scoring.answer(client, "c", "q", "d", FLASH_SUITE) == "Paris"
    options = client.models.generate_content.call_args.kwargs
    assert options["model"] == "gemini-3.8-flash"
    assert options["config"].max_output_tokens == 2048
    assert options["config"].thinking_config.thinking_level == "LOW"
    response.candidates[0].finish_reason = "MAX_TOKENS"
    with pytest.raises(ValueError, match="Incomplete"):
        scoring.answer(client, "c", "q", "d", FLASH_SUITE)


def test_flash_judge_uses_live_memeval_prompt_and_surfaces_invalid_response(
    monkeypatch,
):
    from contextlib import nullcontext

    import google.auth
    import openai

    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "test")
    monkeypatch.setattr(
        google.auth, "default", lambda **kw: (Mock(token="temporary"), None)
    )
    client = Mock()
    choice = SimpleNamespace(
        message=SimpleNamespace(content="Yes"), finish_reason="stop"
    )
    create = client.chat.completions.create
    create.return_value.choices = [choice]
    monkeypatch.setattr(openai, "OpenAI", lambda: nullcontext(client))
    case = datasets.travel()[0]
    qa = case["qa"][0]
    qa["question_id"] = "1_abs"
    assert scoring.judge(case, qa, "unknown", flash=True) == 1
    options = create.call_args.kwargs
    assert (
        options["model"] == "google/gemini-3.8-flash" and options["max_tokens"] == 2048
    )
    assert "unanswerable" in options["messages"][0]["content"]
    choice.message.content = "unusable"
    with pytest.raises(RuntimeError, match="judge failed"):
        scoring.judge(case, qa, "unknown", flash=True)


def test_complete_oracle_preserves_prefix_and_every_question_id(tmp_path, monkeypatch):
    data = [
        {
            "question_id": f"{i}{suffix}",
            "question_type": "a",
            "question_date": "2023/01/01 09:00",
        }
        for i in range(120)
        for suffix in ("", "_abs")
    ]
    path = tmp_path / "oracle.json"

    def load(rows):
        path.write_text(json.dumps(rows))
        monkeypatch.setattr(
            datasets, "ORACLE", hashlib.sha256(path.read_bytes()).hexdigest()
        )
        return datasets.cases(FLASH_SUITE, path, complete=True)

    cases = load(data)
    assert cases == load(data[::-1])
    assert cases[:100] == datasets.cases(FLASH_SUITE, path)
    assert len(cases) == len(data)
    assert {case["sample_id"] for case in cases} == {r["question_id"] for r in data}


def test_derived_context_counts_against_the_shared_budget():

    result = {
        "items": [{"content": str(i)} for i in range(20)],
        "answer": "anchored evidence",
    }
    records = event_records(result)
    assert scoring.render(records).splitlines() == [
        "anchored evidence",
        *map(str, range(19)),
    ]
    assert scoring.render(event_records({**result, "answer": "a" * 7000})) == "a" * 6000
    assert event_records({"items": result["items"]}) == [str(i) for i in range(20)]
    assert event_records({**result, "calculation": {"text": "three weeks"}}) == [
        "three weeks"
    ]


def test_elapsed_results_include_the_evidence_under_the_same_reader_limit():

    result = {
        "calculation": {"text": "5 days", "revisions": ["one", "three"]},
        "items": [
            {"id": "one", "content": "I started painting at the fair."},
            {"id": "two", "content": "unrelated"},
            {"id": "three", "content": "I finished the mural."},
        ],
    }
    assert event_records(result, elapsed=True) == [
        "5 days",
        "I started painting at the fair.",
        "I finished the mural.",
    ]
    assert event_records(result) == ["5 days"]


@pytest.mark.parametrize("arm", ["events", "generic", "guided"])
def test_all_claim_profiles_share_the_same_cutoff(arm, monkeypatch):
    from contextlib import contextmanager

    observed = []

    @contextmanager
    def stub(name, turns, suite, url, **options):
        observed.append((name, options))
        yield lambda query, task: []

    monkeypatch.setattr(runner, "messages", lambda case: [])
    monkeypatch.setattr(runner, "engine", stub)
    from contextlib import nullcontext

    monkeypatch.setattr(runner, "vertex", lambda *a: nullcontext())
    monkeypatch.setattr(runner, "grade", lambda *a: [])
    runner.run_case(
        {"question_date": "1970/01/01 01:00", "qa": [], "sample_id": "test"},
        arm,
        FLASH_SUITE,
        None,
    )
    assert observed == [(arm, {"as_of": 3600 * 10**9})]
