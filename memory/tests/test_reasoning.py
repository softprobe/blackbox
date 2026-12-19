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
    records = json.loads(proc.extract.call_args.args[0])["records"]
    assert records[0]["weekday"] == "friday"
    assert records[0]["calendar"] == ["yesterday = 2024-02-29"]
    assert records[1]["calendar"] == ["two weeks ago = 2024-02-09"]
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


def test_elapsed_distinguishes_report_spacing_from_event_time():
    first = "I started the workshop yesterday."
    last = "I picked up my certificate today."
    data = {"items": [source(last, "2024-03-01"), source(first, "2024-02-22")]}
    proc = RDFProcessor()
    proc.extract = Mock(
        return_value=Timeline(
            citations=[Citation(index=0, quote=last), Citation(index=1, quote=first)]
        )
    )
    plan = RecallPlan(
        intent="timeline",
        focus="user",
        mode="elapsed",
        kind="occurrence",
        name="workshop",
        until="certificate",
    )
    proc.enrich(data, plan, "How long between workshop and certificate?")
    assert "Reports are 8 days apart (1 week and 1 day)" in data["answer"]
    assert "yesterday = 2024-02-21" in data["answer"]
    assert "today = 2024-03-01" in data["answer"]
    for other in (
        plan.model_copy(update={"mode": "search"}),
        plan.model_copy(update={"until": ""}),
    ):
        fresh = {"items": data["items"]}
        proc.enrich(fresh, other, "When?")
        assert "apart" not in fresh["answer"]
    data["items"][1] = source(first)
    fresh = {"items": data["items"]}
    proc.enrich(fresh, plan, "When?")
    assert "apart" not in fresh["answer"]


def test_timeline_interpretation_is_labeled_and_cannot_override_a_conflicting_weekday():
    text = "We went sailing two weeks ago on a Saturday morning."
    proc = RDFProcessor()
    data = {"items": [source(text, "2024-04-14")]}
    proc.extract = Mock(
        return_value=Timeline(
            citations=[Citation(index=0, quote=text)],
            interpretation="The trip was around the end of March.",
        )
    )
    proc.enrich(
        data,
        RecallPlan(intent="timeline", focus="user"),
        "When did we sail?",
        as_of=1713139200000000000,
    )
    assert "2024-04-15" in proc.extract.call_args.args[0]
    assert "Temporal interpretation (inferred)" in data["answer"]
    assert "around the end of March" in data["answer"]
    assert "2024-03-31" not in data["answer"]
    assert text in data["answer"]
    proc.extract = Mock(
        return_value=Timeline(citations=[], interpretation="The trip was in July.")
    )
    fresh = {"items": data["items"]}
    proc.enrich(fresh, RecallPlan(intent="timeline", focus="user"), "When?")
    assert "answer" not in fresh


def test_synthesis_links_operands_and_preserves_budget_and_actor():
    proc = RDFProcessor()
    rows = [
        source("I ordered 5 items."),
        source("I returned 2 items."),
        source("Other", generated=True),
    ]
    proc.extract = Mock(
        return_value=Timeline(
            citations=[
                Citation(index=0, quote="I ordered 5 items."),
                Citation(index=1, quote="I returned 2 items."),
            ],
            interpretation="5 minus 2 leaves 3.",
        )
    )
    plan = RecallPlan(intent="synthesis", focus="user")
    data = {"items": rows}
    proc.enrich(data, plan, "How many items remain?")
    assert "Synthesis (inferred)" in data["answer"] and "3" in data["answer"]
    assert "Other" not in proc.extract.call_args.args[0]
    limited = {"items": rows}
    proc.enrich(limited, plan, "How many items remain?", max_tokens=100)
    assert "answer" not in limited


def test_assistant_recall_only_quotes_generated_records():
    proc = RDFProcessor()
    rows = [
        source("Never cite my private notes."),
        source("Previous answer. I suggested the express train.", generated=True),
    ]
    proc.extract = Mock(
        return_value=Timeline(
            citations=[Citation(index=1, quote="the express train")],
            interpretation="unsupported",
        )
    )
    data = {"items": rows}
    plan = RecallPlan(focus="assistant")
    proc.enrich(data, plan, "Which train did you suggest?")
    assert "Assistant (generated)" in data["answer"]
    assert "the express train" in data["answer"]
    assert "unsupported" not in data["answer"]
    assert "private notes" not in proc.extract.call_args.args[0]


def test_calendar_interval_uses_literal_event_endpoints_across_concepts():
    from blackbox_memory.reasoning import Chronology, DatedCitation

    a = source("The shipment left two weeks ago.", "2024-03-14")
    b = source("Delivery occurred yesterday.", "2024-03-09")
    data = {"items": [a, b]}
    proc = RDFProcessor()

    def extract(text, schema, instruction):
        assert schema is Chronology
        return Chronology(
            citations=[
                DatedCitation(
                    index=1, quote="Delivery occurred yesterday.", when="yesterday"
                ),
                DatedCitation(
                    index=0,
                    quote="The shipment left two weeks ago.",
                    when="two weeks ago",
                ),
            ]
        )

    proc.extract = extract
    proc.enrich(
        data, RecallPlan(intent="timeline", focus="user"), "How long in transit?"
    )
    assert (
        "item 1 on 2024-02-29 to item 2 on 2024-03-08, 8 days (1 week and 1 day)"
        in data["answer"]
    )
    assert all("interval" not in r["content"] for r in data["items"])


def test_interval_to_question_time_requires_a_verified_exact_date():
    from blackbox_memory.reasoning import Chronology, DatedCitation

    proc = RDFProcessor()

    def read(text, phrase="yesterday", cutoff=1710028800000000000):
        proc.extract = Mock(
            return_value=Chronology(
                to_reference=True,
                citations=[DatedCitation(index=0, quote="yesterday", when=phrase)],
            )
        )
        data = {"items": [source(text, "2024-03-01")]}
        proc.enrich(
            data,
            RecallPlan(intent="timeline", focus="user"),
            "How long ago?",
            as_of=cutoff,
        )
        return data["answer"]

    assert "question date on 2024-03-10, 10 days" in read("I finished yesterday")
    assert "Calendar interval" not in read("I finished yesterday", phrase="today")
    assert "Calendar interval" not in read("I finished yesterday", cutoff=None)
    assert "Calendar interval" not in read("I finished yesterday on Friday")
