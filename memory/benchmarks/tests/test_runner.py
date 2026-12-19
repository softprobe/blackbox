import json

import pytest

from benchmarks import datasets, runner
from benchmarks.__main__ import main
from benchmarks.adapters import SYSTEMS, engine
from benchmarks.adapters.blackbox import verify_install
from benchmarks.datasets import Turn, messages, select, travel
from benchmarks.models import FLASH_SUITE
from benchmarks.results import MESSAGE_FINGERPRINTS, load_result, prepare, report
from benchmarks.scoring import grade, render, score_airports


def test_strata_stable_and_disjoint():
    data = [
        {"question_id": f"{c}{i}", "question_type": c}
        for c in ("a", "b")
        for i in range(4)
    ]
    sample = select(data, 2)
    assert sample == select(data[::-1], 2)
    assert [r["question_type"] for r in sample] == ["a", "a", "b", "b"]
    with pytest.raises(ValueError):
        select(data, 5)
    with pytest.raises(ValueError):
        select(data + data, 1)


def test_gold_never_in_messages():
    case = travel()[0]
    case["qa"][0]["answer"] = "secret"
    turns = messages(case)
    assert "secret" not in str(turns)
    assert turns[0].role == "user" and turns[0].text
    assert len({q["question_id"] for c in travel() for q in c["qa"]}) == sum(
        len(c["qa"]) for c in travel()
    )


def test_exact_airport_sets_and_context_budget():
    assert score_airports("PDX, SEA", "SEA PDX")
    assert not score_airports("SEA PDX", "SEA")
    assert not score_airports("", "NONE")
    assert not score_airports("NONE", "PDX")
    assert score_airports("NONE", "NONE")
    assert len(render(["x" * 9000])) == 6000
    assert len(render(["x"] * 50).splitlines()) == 20


def test_report_rejects_gaps_and_mixed_runs(tmp_path):
    with pytest.raises(ValueError):
        report(tmp_path, "travel", travel())
    row = {"system": "mem0", "suite": "travel", "case": "test", "rows": []}
    (tmp_path / "mem0.json").write_text(json.dumps(row))
    with pytest.raises(ValueError):
        report(tmp_path, "travel", travel())


def test_memeval_grade_without_loading_unrelated_adapters():
    case = travel()[0]
    (row,) = grade(case, {case["qa"][0]["question"]: "SEA"}, "travel")
    assert row["correct"] == row["f1"] == 1


def test_judge_error_is_not_a_score(monkeypatch):
    import os
    from unittest.mock import Mock

    import google.auth
    from agents_memory import evaluation

    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "test")
    monkeypatch.setenv("OPENAI_API_KEY", "before")
    monkeypatch.setattr(
        google.auth, "default", lambda **kw: (Mock(token="temporary"), None)
    )

    def failed(*args, **kwargs):
        assert os.environ["OPENAI_API_KEY"] == "temporary"
        print("LongMemEval judge error: ignored by upstream")
        return {"longmemeval_correct": 0}

    monkeypatch.setattr(evaluation, "evaluate_longmemeval", failed)
    case = travel()[0]
    with pytest.raises(RuntimeError, match="judge failed"):
        grade(case, {case["qa"][0]["question"]: "SEA"}, "oracle")
    assert os.environ["OPENAI_API_KEY"] == "before"


def test_resume_rejects_changed_inputs_and_wrong_history(tmp_path):
    cases = travel()
    prepare(tmp_path, "travel", cases)
    prepare(tmp_path, "travel", cases)
    cases[0]["conversation"]["session_1"][0]["text"] = "changed source"
    with pytest.raises(ValueError, match="different"):
        prepare(tmp_path, "travel", cases)
    target = tmp_path / "mem0-default.json"
    target.write_text(
        json.dumps(
            {"system": "graphiti", "suite": "travel", "case": "default", "rows": []}
        )
    )
    with pytest.raises(ValueError, match="Mismatched"):
        load_result(target, "mem0", "travel", cases[0])


def test_report_preserves_failures_and_paired_denominator(tmp_path):
    cases = travel()[:2]
    with pytest.raises(ValueError, match="Missing"):
        report(tmp_path, "travel", cases)
    for system in SYSTEMS:
        for case in cases:
            key = case["sample_id"]
            path = tmp_path / f"{system}-{key}.json"
            if system == "events" and key == "replace":
                path.with_suffix(".errors").write_text("Invalid\nInvalid\n")
                continue
            qa = case["qa"][0]
            rows = grade(case, {qa["question"]: qa["answer"]}, "travel")
            rows[0].update(read_s=1, records=1, chars=3)
            path.write_text(
                json.dumps(
                    {
                        "system": system,
                        "suite": "travel",
                        "case": key,
                        "write_s": 2,
                        "turns": 1,
                        "rows": rows,
                    }
                )
            )
    csv_path = tmp_path / "scores.csv"
    stats = report(tmp_path, "travel", cases, csv_path)
    assert stats["events"]["scored"] == stats["events"]["failed"] == 1
    assert stats["mem0"]["scored"] == 2
    assert stats["mem0"]["paired_correct"] == stats["mem0"]["paired_n"] == 1
    assert stats["mem0"]["paired_mean_chars"] == 3
    assert "Invalid" in csv_path.read_text() and "SEA" not in csv_path.read_text()
    assert len(csv_path.read_text().splitlines()) == 9


def test_public_normalization_preserves_timestamps_and_filters_labels(
    tmp_path, monkeypatch
):
    import hashlib

    sample = [
        {
            "question_id": "public",
            "question_type": "knowledge-update",
            "question_date": "2025/02/04 (Tue) 12:20",
            "question": "where?",
            "answer": "hidden",
            "haystack_dates": ["2025/02/03 (Mon) 18:07"],
            "haystack_sessions": [
                [
                    {"role": "user", "content": "first", "has_answer": True},
                    {"role": "assistant", "content": "second"},
                ]
            ],
        }
    ]
    data = tmp_path / "oracle.json"
    data.write_text(json.dumps(sample))
    with pytest.raises(ValueError, match="pinned"):
        datasets.cases("oracle", data, 1)
    monkeypatch.setattr(
        datasets, "ORACLE", hashlib.sha256(data.read_bytes()).hexdigest()
    )
    (case,) = datasets.cases("oracle", data, 1)
    assert case["question_date"] == sample[0]["question_date"]
    turns = messages(case)
    assert [(t.role, t.text) for t in turns] == [
        ("user", "first"),
        ("assistant", "second"),
    ]
    assert turns[0].date.isoformat() == "2025-02-03T18:07:00+00:00"
    assert "hidden" not in str(turns) and "has_answer" not in str(turns)


def test_cli_resumes_only_failed_cases_and_protects_logs(tmp_path, monkeypatch, capsys):

    calls = []

    def stub(case, system, suite, url):
        calls.append(case["sample_id"])
        if len(calls) == 1:
            raise RuntimeError("private credentials")
        predictions = {q["question"]: q["answer"] for q in case["qa"]}
        return {
            "system": system,
            "suite": suite,
            "case": case["sample_id"],
            "rows": grade(case, predictions, suite),
        }

    monkeypatch.setattr(runner, "run_case", stub)
    args = ["run", "travel", "mem0", "--output", str(tmp_path)]
    with pytest.raises(SystemExit, match="Incomplete cases"):
        main(args)
    assert "private credentials" not in capsys.readouterr().err
    assert (tmp_path / "travel" / "mem0-default.errors").read_text() == "RuntimeError\n"
    assert len(calls) == 6
    main(args)
    assert len(calls) == 7 and calls[-1] == "default"
    main([*args, "--workers", "2"])
    assert len(calls) == 7


def test_rdf_build_has_separate_run_identity(tmp_path):
    prepare(tmp_path, "travel", travel())
    with pytest.raises(ValueError, match="different"):
        prepare(tmp_path, "travel", travel(), rdf=True)


def test_wrong_git_pin_aborts_before_live_calls(monkeypatch):
    from importlib import metadata
    from unittest.mock import Mock

    package = Mock()
    package.read_text.return_value = json.dumps({"vcs_info": {"commit_id": "wrong"}})
    monkeypatch.setattr(metadata, "distribution", lambda name: package)
    with pytest.raises(ValueError, match="separate environment"):
        verify_install("ontology")


def test_ranked_trace_preserves_records_beyond_reader_budget(monkeypatch):
    from contextlib import nullcontext

    monkeypatch.setattr(runner, "vertex", lambda: nullcontext(None))
    monkeypatch.setattr(
        runner, "engine", lambda *a, **kw: nullcontext(lambda *_: ["SEA" * 3000])
    )
    monkeypatch.setattr(runner, "answer", lambda *a: "SEA")
    row = runner.run_case(travel()[0], "events", "travel", None)["rows"][0]
    assert len(row["ranked"][0]) == 9000
    assert row["context"] == row["ranked"][0][:6000]


@pytest.mark.parametrize(
    ("arm", "guidance"), [("events", False), ("generic", False), ("guided", True)]
)
def test_direct_profile_adapter_persists_and_reads_without_external_models(
    arm, guidance, monkeypatch
):
    from datetime import UTC, datetime

    from blackbox_memory import embeddings, rdf_processor
    from blackbox_memory.reasoning import RecallPlan

    prompts = []

    def extract(self, text, schema, instructions):
        if schema is RecallPlan:
            return RecallPlan(focus="user")
        prompts.append(json.loads(instructions.splitlines()[-1]))
        return schema.model_validate({"claims": []})

    class Vectors:
        space = "synthetic"

        def __init__(self, **kwargs):
            pass

        def embed(self, text, *, query=False):
            if query and text == "When?":
                raise TimeoutError
            return [1.0, 0.0]

    monkeypatch.setattr(embeddings, "VertexEmbeddings", Vectors)
    monkeypatch.setattr(rdf_processor.RDFProcessor, "extract", extract)
    turns = [Turn(1, datetime(2025, 1, 1, tzinfo=UTC), "user", "I took the train.", "")]
    with engine(arm, turns, FLASH_SUITE, None, as_of=1735776000000000000) as read:
        assert "I took the train." in read("How did I travel?", "")[0]
        assert read.trace["pipeline"].endswith("/guided" if guidance else "/generic")
        assert read.trace["evidence"] == [["e0"]]
        with pytest.raises(TimeoutError):
            read("When?", "")
    assert len(prompts) == 1 and ("guidelines" in prompts[0]) == guidance
    assert "concepts" in prompts[0]


@pytest.mark.parametrize("archived", [False, True])
def test_compare_isolated_rdf_results_and_reject_wrong_fingerprint(
    tmp_path, archived, capsys
):
    base = tmp_path / "current"
    rdf = tmp_path / "rdf"
    for root, systems in [(base, SYSTEMS), (rdf, ("ontology",))]:
        folder = root / "travel"
        prepare(folder, "travel", travel(), rdf=root == rdf)
        for name in systems:
            for case in travel():
                (folder / f"{name}-{case['sample_id']}.errors").write_text(
                    "TimeoutError\n"
                )
    signature = rdf / "travel" / "run.sha256"
    if archived:
        signature.write_text(MESSAGE_FINGERPRINTS["travel"])
        with pytest.raises(ValueError, match="different run"):
            prepare(rdf / "travel", "travel", travel(), rdf=True)
    args = ["report", "travel", "--output", str(base), "--rdf", str(rdf)]
    main(args)
    scores = json.loads(capsys.readouterr().out)
    assert set(scores) == {*SYSTEMS, "ontology"}
    assert scores["ontology"]["failed"] == 8
    assert scores["events"]["paired_n"] == 0
    assert len((base / "travel-rdf.csv").read_text().splitlines()) == 41
    extra = base / "travel" / "blackbox-default.errors"
    extra.write_text("Invalid\n")
    with pytest.raises(ValueError, match="Unexpected cases"):
        main(args)
    extra.unlink()
    signature.write_text((base / "travel" / "run.sha256").read_text())
    with pytest.raises(ValueError, match="fingerprint"):
        main(args)
    signature.unlink()
    with pytest.raises(ValueError, match="Missing run fingerprint"):
        main(args)
    assert not signature.exists()


@pytest.mark.parametrize(
    "command",
    [
        "run travel blackbox",
        "run travel hindsight",
        "run travel guided",
        "run travel events --all",
        "run oracle-flash mem0 --data unused",
        "run oracle events",
        "run oracle events --data unused --per-category 0",
        "run travel events --workers 0",
        "report travel --systems events events",
        "report oracle-flash --data unused --rdf unused",
    ],
)
def test_invalid_command_does_not_start_a_run(command, tmp_path):
    with pytest.raises(SystemExit) as error:
        main([*command.split(), "--output", str(tmp_path)])
    assert error.value.code == 2
    assert not list(tmp_path.iterdir())


def test_run_and_report_one_adapter_without_network(tmp_path, monkeypatch, capsys):
    from contextlib import nullcontext

    from blackbox_memory import rdf_processor

    monkeypatch.setattr(runner, "vertex", lambda: nullcontext())
    monkeypatch.setattr(runner, "answer", lambda client, context, *args: context)

    def extract(self, text, schema, instructions):
        return schema.model_validate({"claims": []})

    monkeypatch.setattr(rdf_processor.RDFProcessor, "extract", extract)
    main(["run", "travel", "events", "--output", str(tmp_path)])
    capsys.readouterr()
    main(["report", "travel", "--systems", "events", "--output", str(tmp_path)])
    assert json.loads(capsys.readouterr().out)["events"]["scored"] == 8
    assert (tmp_path / "travel.csv").is_file()


@pytest.mark.parametrize(
    "name", ["src/blackbox_memory/profile.yaml", "benchmarks/adapters/example.py"]
)
def test_resume_rejects_changed_checkout_or_adapter(tmp_path, monkeypatch, name):
    from benchmarks import results

    root = tmp_path / "benchmarks"
    root.mkdir()
    (root / "requirements.txt").touch()
    (tmp_path / "pyproject.toml").touch()
    monkeypatch.setattr(results, "ROOT", root)
    file = tmp_path / name
    file.parent.mkdir(parents=True)
    file.write_text("before")
    prepare(tmp_path, "travel", travel())
    file.write_text("after")
    with pytest.raises(ValueError, match="different run"):
        prepare(tmp_path, "travel", travel())


def test_current_adapter_rejects_a_stale_install_before_creating_output(
    tmp_path, monkeypatch
):
    import blackbox_memory

    monkeypatch.setattr(blackbox_memory, "__file__", str(tmp_path / "__init__.py"))
    with pytest.raises(ValueError, match="this checkout"):
        main(["run", "travel", "events", "--output", str(tmp_path)])
    assert not list(tmp_path.iterdir())


def test_broken_adapter_stops_the_batch_without_disclosing_inputs(
    tmp_path, monkeypatch, capsys
):
    from unittest.mock import Mock

    broken = Mock(side_effect=AttributeError("private credentials"))
    monkeypatch.setattr(runner, "run_case", broken)
    with pytest.raises(SystemExit, match="Stopped benchmark after AttributeError"):
        main(["run", "travel", "mem0", "--output", str(tmp_path)])
    broken.assert_called_once()
    assert "private credentials" not in capsys.readouterr().err
    assert (tmp_path / "travel/mem0-default.errors").read_text() == "AttributeError\n"


def fail_in_worker(case, *, directory, **kwargs):
    (directory / case["sample_id"]).touch()
    raise AttributeError("private credentials")


def test_parallel_setup_error_stops_submission(tmp_path, monkeypatch):
    from types import SimpleNamespace

    args = SimpleNamespace(
        workers=2, output=tmp_path, system="mem0", suite="travel", hindsight_url=None
    )
    monkeypatch.setattr(runner, "run_history", fail_in_worker)
    with pytest.raises(SystemExit, match="Stopped benchmark after AttributeError"):
        runner.run(args, [{"sample_id": str(i)} for i in range(10)])
    assert sorted(p.name for p in (tmp_path / "travel").glob("[0-9]")) == ["0", "1"]
