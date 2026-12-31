from pathlib import Path

from blackbox_memory.ontology import load_ontology
from blackbox_memory.rdf_processor import Preference, RDFProcessor
from blackbox_memory.storage import Store

EXAMPLES = Path(__file__).parents[1] / "examples"


def test_structured_proposals_never_assign_scope(tmp_path):
    store = Store(f"sqlite:///{tmp_path}/db", "test")
    profile = load_ontology((EXAMPLES / "requests.yaml").read_text())
    b = store.install(profile, profile="default", pipeline="test")
    processor = RDFProcessor()
    decisions = iter(
        [
            Preference(airports=["SEA"]),
            Preference(airports=["PDX"]),
            Preference(airports=["PDX"], exclusive=True),
            Preference(withdrawn=True),
        ]
    )
    processor.extract = lambda *_: next(decisions)
    for n in range(4):
        store.append(
            [
                dict(
                    event_id=str(n),
                    user_id="a",
                    session_id="s",
                    task_id="",
                    event_type="message.accepted",
                    timestamp_ns=n,
                    content=["Use SEA", "Also PDX", "Use PDX instead", "No preference"][
                        n
                    ],
                    attributes={},
                    ref="",
                    trace_id="",
                    span_id="",
                    signal="log",
                )
            ]
        )
        assert store.process_one(b, processor)
        assert len(store.recall("a")["items"]) == [1, 2, 1, 0][n]
    assert store.recall("a")["withdrawal"] == ["3"]
    store.close()


def test_provider_invalid_output_advances_and_network_errors_retry(tmp_path):
    import pytest

    db = Store(f"sqlite:///{tmp_path}/provider.db", "scope")
    profile = load_ontology((EXAMPLES / "requests.yaml").read_text())
    build = db.install(profile, profile="default", pipeline="test")
    processor = RDFProcessor()
    obs = {
        "user_id": "u",
        "session_id": "s",
        "task_id": "",
        "event_type": "message.accepted",
        "timestamp_ns": 10,
        "content": "I depart from Sea-Tac",
        "attributes": {},
        "ref": "",
        "trace_id": "",
        "span_id": "",
        "signal": "log",
    }
    db.append([dict(obs, event_id=str(i)) for i in range(2)])

    def offline(*args):
        raise TimeoutError

    processor.extract = offline
    with pytest.raises(TimeoutError):
        db.process_one(build, processor)
    assert db.next_job(build).cursor == 1
    processor.extract = lambda *_: Preference.model_validate_json("{")
    assert db.process_one(build, processor)
    assert db.rejections(build)[0]["event_id"] == "0"
    processor.extract = lambda *_: Preference(airports=["Sea-Tac"])
    assert db.process_one(build, processor)
    assert db.recall("u")["answer"] == "SEA"
    db.close()


def test_event_proposals_bind_speaker_and_preserve_statement_evidence():
    from blackbox_memory.ontology import Claim
    from blackbox_memory.rdf_processor import Claims

    proc = RDFProcessor()
    excerpts = [
        Claim(
            kind="competition", quote="I competed in fencing", name="fencing", who="I"
        ),
        Claim(kind="competition", quote="baseball matches", name="baseball"),
        Claim(kind="acquisition", quote="I want to get a bike", name="bike"),
        Claim(kind="move", quote="She moved to Lima", name="Lima"),
        Claim(
            kind="fundraiser",
            quote="I raised $75 for the library",
            name="library",
            when="Monday",
        ),
        Claim(kind="statement", quote="I have never said this"),
    ]
    proc.extract = lambda *_: Claims(claims=excerpts)
    text = ". ".join(item.quote for item in excerpts[:-1])
    accepted = proc.claims(dict(content=text, event_type="message.accepted"))
    assert [c.kind for c in accepted] == [
        "statement",
        "competition",
        "fundraiser",
    ]
    assert accepted[0] == Claim(quote=text)
    assert not any(c.who or c.when for c in accepted)
    assert proc.claims(dict(content=text, event_type="message.generated")) == [
        Claim(quote=text)
    ]


def test_first_person_attribution_does_not_turn_an_object_into_the_actor():
    from blackbox_memory.ontology import Claim
    from blackbox_memory.rdf_processor import Claims

    proc = RDFProcessor()
    events = [
        Claim(
            kind="occurrence",
            name="Food Fair",
            quote="I spoke with a vendor at the Food Fair today",
            who="vendor",
        ),
        Claim(
            kind="move",
            name="Boston",
            quote="My colleague Lisa moved to Boston",
            who="Lisa",
        ),
    ]
    proc.extract = lambda *_: Claims(claims=events)
    result = proc.claims(
        dict(content=". ".join(c.quote for c in events), event_type="message.accepted")
    )
    assert [(r.name, r.who) for r in result] == [
        ("", ""),
        ("Food Fair", ""),
        ("Boston", "Lisa"),
    ]


def test_reported_third_party_attendance_preserves_person():
    from blackbox_memory.ontology import Claim
    from blackbox_memory.rdf_processor import Claims

    proc = RDFProcessor()
    claim = Claim(
        kind="occurrence",
        who="Ari",
        name="Expo",
        when="yesterday",
        quote="I learned that Ari attended Expo yesterday",
    )
    proc.extract = lambda *_: Claims(claims=[claim])
    assert proc.claims(dict(content=claim.quote, event_type="message.accepted")) == [
        claim
    ]


def test_search_retains_the_source_when_extraction_loses_context(tmp_path):
    from blackbox_memory.ontology import Claim, Plan
    from blackbox_memory.rdf_processor import Claims

    proc = RDFProcessor()
    text = "We went to Kyoto. My family loved the trip. I bought a fan yesterday."
    purchase = Claim(
        quote="I bought a fan yesterday.",
        kind="acquisition",
        name="fan",
        when="yesterday",
    )
    proc.extract = lambda *_: Claims(
        claims=[Claim(quote="My family loved the trip."), purchase]
    )
    event = dict(event_type="message.accepted", content=text)
    assert proc.claims(event) == [Claim(quote=text), purchase]
    store = Store(f"sqlite:///{tmp_path}/source.db", "scope")
    try:
        build = store.install(
            load_ontology((EXAMPLES / "claims.yaml").read_text()),
            profile="default",
            pipeline="test",
        )
        store.append(
            [
                dict(
                    **event,
                    event_id="kyoto",
                    user_id="u",
                    session_id="s",
                    task_id="",
                    timestamp_ns=2 * 86400 * 10**9,
                    attributes={},
                    ref="",
                    span_id="",
                    trace_id="",
                    signal="log",
                )
            ]
        )
        assert store.process_one(build, proc)
        found = store.recall("u", query="Kyoto", plan=Plan(focus="user"))
        assert [r["content"] for r in found["items"]] == ["[1970-01-03] User: " + text]
        assert found["items"][0]["evidence"] == ["kyoto"]
        assert not store.recall("u", query="Kyoto", as_of=1)["items"]
        assert not store.recall("other", query="Kyoto")["items"]
        result = store.recall(
            "u",
            plan=Plan(focus="user", mode="elapsed", kind="acquisition", name="fan"),
            as_of=4 * 86400 * 10**9,
        )
        assert result["calculation"]["sources"] == ["kyoto"]
        assert len(result["calculation"]["revisions"]) == 1
    finally:
        store.close()
