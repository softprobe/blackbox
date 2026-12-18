import json
from datetime import UTC, datetime
from unittest.mock import Mock

import pytest

from blackbox_memory.rdf_processor import RDFProcessor
from blackbox_memory.reasoning import Citation, RecallPlan, Suggestion, Timeline


def source(text, date="2024-03-01", generated=False):
    return {
        "value": json.dumps({"generated": generated}),
        "valid_from": int(datetime.fromisoformat(date).replace(tzinfo=UTC).timestamp())
        * 10**9,
        "content": f"[{date}] {'Assistant (generated)' if generated else 'User'}: {text}",
    }


def test_calendar_preserves_report_date_and_binds_relative_time_to_each_source():
    proc = RDFProcessor()
    recent = "I finished yesterday."
    earlier = "I started two weeks ago."
    data = {"items": [source(recent), source(earlier, "2024-02-23")]}
    proc.extract = Mock(
        return_value=Timeline(
            citations=[
                Citation(index=0, quote=recent),
                Citation(index=1, quote=earlier),
            ]
        )
    )
    proc.enrich(
        data,
        RecallPlan(intent="timeline", focus="user"),
        "How long did the project take?",
    )
    answer = data["answer"]
    assert answer.index(earlier) < answer.index(recent)
    assert "2024-02-09" in answer and "2024-02-29" in answer
    assert "2024-03-01" in answer and "2024-02-23" in answer
    assert data["items"][0] == source(recent)


def test_calendar_keeps_approximate_dates_and_does_not_invent_precision():
    proc = RDFProcessor()
    phrase = "I started about two weeks ago and finished last Saturday."
    data = {"items": [source(phrase)]}
    proc.extract = Mock(
        return_value=Timeline(citations=[Citation(index=0, quote=phrase)])
    )
    proc.enrich(data, RecallPlan(intent="timeline", focus="user"), "When did I finish?")
    assert "2024-02-24" in data["answer"] and "2024-02-16" not in data["answer"]
    assert phrase in data["answer"]


@pytest.mark.parametrize(
    "index,quote",
    [(0, "I like cheese"), (1, "I like cheese"), (-1, "No dairy"), (0, " ")],
)
def test_unverified_support_never_becomes_a_suggestion(index, quote):
    proc = RDFProcessor()
    data = {"items": [source("No dairy"), source("I like cheese", generated=True)]}
    proc.extract = Mock(
        return_value=Suggestion(
            citations=[Citation(index=index, quote=quote)], suggestion="Try cheddar."
        )
    )
    proc.enrich(
        data,
        RecallPlan(intent="recommendation", focus="user"),
        "What snack should I make?",
    )
    assert "answer" not in data
    assert "I like cheese" not in str(proc.extract.call_args)


def test_calculations_and_empty_or_generated_pages_skip_the_second_model_call():
    proc = RDFProcessor()
    proc.extract = Mock(side_effect=AssertionError)
    plan = RecallPlan(intent="timeline", focus="user")
    for data in (
        {"items": []},
        {"items": [source("From the bot", generated=True)]},
        {"items": [source("I bought my car today")], "calculation": {"text": "today"}},
    ):
        proc.enrich(data, plan, "When did I buy it?")
        assert "answer" not in data


def test_citation_cannot_drop_approximate_qualifier_or_change_same_day_order():
    proc = RDFProcessor()
    earlier = source("It began about two weeks ago.")
    later = source("Done today.")
    later["valid_from"] += 3600 * 10**9
    data = {"items": [later, earlier]}
    proc.extract = Mock(
        return_value=Timeline(
            citations=[
                Citation(index=0, quote="Done today."),
                Citation(index=1, quote="two weeks ago."),
            ]
        )
    )
    proc.enrich(data, RecallPlan(intent="timeline", focus="user"), "When?")
    answer = data["answer"]
    assert "2024-02-16" not in answer
    assert answer.index("two weeks ago.") < answer.index("Done today.")
    assert "item 2" in answer and "item 1" in answer


@pytest.mark.parametrize(
    "expression",
    [
        "1.5 weeks ago",
        "2-3 days ago",
        "one or two days ago",
        "more than three weeks ago",
    ],
)
def test_calendar_keeps_estimates_as_text(expression):
    from datetime import date

    from blackbox_memory.reasoning import calendar_notes

    assert list(calendar_notes(expression, date(2025, 1, 1), "")) == []
