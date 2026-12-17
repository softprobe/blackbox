from pathlib import Path

from thelake_memory import Store, load_ontology

from blackbox_memory.rdf_processor import Preference, RDFProcessor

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
