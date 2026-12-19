import json

import pytest

from benchmarks.models import FLASH, FLASH_SUITE
from benchmarks.profiles import audit, compare, reported


def case_and_file(tmp_path):
    case = {
        "sample_id": "q",
        "qa": [
            {
                "question_id": "q",
                "question": "How many?",
                "answer": "2",
                "category": "test",
            }
        ],
        "question_date": "2025/01/01 12:00",
        "conversation": {
            "session_1_date_time": "2025/01/01 11:00",
            "session_1": [{"speaker": "user", "text": "Two."}],
        },
    }
    stamp = reported(case)["e0"]
    row = {
        "id": "q",
        "sample_id": "q",
        "question": "How many?",
        "ground_truth": "2",
        "predicted": "Two",
        "category": "test",
        "correct": 1,
        "longmemeval_correct": 1,
        "records": 1,
        "chars": 4,
        "context": "Two.",
        "ranked": ["Two."],
        "trace": {
            "evidence": [["e0"]],
            "calculation": None,
            "derived": None,
            "plan": {"mode": "search", "intent": "synthesis"},
            "reported": [stamp],
            "pipeline": f"rdf@{FLASH}/guided",
            "build": "build",
        },
    }
    result = {
        "system": "guided",
        "case": "q",
        "suite": FLASH_SUITE,
        "turns": 1,
        "rows": [row],
    }
    return case, tmp_path / "guided-q.json", result


def test_audit_checks_visible_evidence_and_result(tmp_path):
    case, path, result = case_and_file(tmp_path)
    path.write_text(json.dumps(result))
    assert audit(path, "guided", case, "build")["correct"] == 1
    case["question_date"] = "2025/01/01 10:00"
    with pytest.raises(ValueError):
        audit(path, "guided", case, "build")


@pytest.mark.parametrize(
    "change",
    [
        {"context": "more"},
        {"longmemeval_correct": 0},
        {"predicted": ""},
        {"id": "other"},
        {"records": 21},
        {"trace": {"reported": [123]}},
        {"trace": {"pipeline": f"rdf@{FLASH}/generic"}},
        {"trace": {"build": "old"}},
        {"trace": {"calculation": {"sources": ["e5"]}}},
    ],
)
def test_audit_rejects_misaligned_context_scores_and_builds(tmp_path, change):
    case, path, result = case_and_file(tmp_path)
    row = result["rows"][0]
    if "trace" in change:
        row["trace"].update(change["trace"])
    else:
        row.update(change)
    path.write_text(json.dumps(result))
    with pytest.raises(ValueError):
        audit(path, "guided", case, "build")


def test_compare_is_paired():
    assert compare(
        [{"a": 1, "b": 0}, {"a": 0, "b": 1}, {"a": 1, "b": 0}, {"a": 1, "b": 1}],
        "a",
        "b",
    ) == {"gained": 2, "lost": 1, "net": 1}


def test_summary_uses_all_ids_and_distinguishes_coverage_from_correctness():
    from benchmarks.profiles import ARMS, summarize

    rows = []
    for i in range(3):
        row = {"category": "test", "question_id": str(i), "later_sessions": i}
        for arm in ARMS:
            row[arm] = int(arm == "guided" and i == 1)
            row[arm + "_calculation"] = int(i == 0)
            row[arm + "_errors"] = int(i == 2)
        rows.append(row)
    summary = summarize(rows)
    assert summary["typed_calculations"]["generic"] == 1
    assert summary["scores"]["no_later"]["generic"] == 0
    assert summary["scores"]["later"]["guided"] == 1
    assert summary["scores"]["all"]["n"] == 3
    assert len(summary["paired"]) == 6
    assert summary["paired"]["guided_vs_generic"]["gained"] == 1
    assert summary["failed_attempts"]["guided"] == 1


def test_only_fixed_release_can_be_the_control(tmp_path, monkeypatch):
    from benchmarks import profiles

    monkeypatch.setattr(
        profiles, "cases", lambda *a, **kw: [{"sample_id": str(i)} for i in range(500)]
    )
    folder = tmp_path / FLASH_SUITE
    folder.mkdir()
    (folder / "run.sha256").write_text(profiles.ARCHIVED_HINDSIGHT)
    with pytest.raises(ValueError, match="fixed event control"):
        profiles.paired(None, tmp_path, tmp_path, tmp_path)
