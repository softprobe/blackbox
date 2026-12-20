"""Black-box decisions from independent, ordered episode histories."""

import json
from contextlib import closing

import httpx

from benchmarks.learning import (
    Graph,
    History,
    Ontology,
    compare,
    evaluate,
    score,
    visible_rejections,
)
from blackbox_memory.storage import Store


def test_grade_retries_only_across_episodes_and_reset_after_change():
    rows = score(
        ["a"] * 4,
        ["x", "x", "y", "y"],
        [["z", "x"], ["z", "x"], ["x", "y"], ["x", "y"]],
        [set(), {(1, "z")}, {(2, "z")}, {(2, "x")}],
    )
    assert [r["eligible"] for r in rows] == [False, True, False, True]
    assert [r["repeat"] for r in rows] == [False, True, False, True]
    assert [r["repeat_visible"] for r in rows] == [False, True, False, False]
    other = [
        *rows[:1],
        dict(rows[1], repeat=False, repeat_visible=False, first=True),
        *rows[2:],
    ]
    pair = compare(rows, other)
    assert pair["repeats_removed"] == [2]
    assert pair["first_gained"] == [2]
    assert compare(other, rows)["first_lost"] == [2]


def test_count_only_visible_rejections():
    history = [
        dict(
            episode=1,
            attempts=[
                dict(action="x", accepted=False),
                dict(action="y", accepted=True),
            ],
        )
    ]
    graph = [
        dict(last_episode="1", action="x", last_outcome="rejected"),
        dict(last_episode="1", action="y", last_outcome="accepted"),
    ]
    assert visible_rejections(history) == visible_rejections(graph) == {(1, "x")}


def test_live_adapter_uses_only_available_observations_and_no_label_overrides():
    requests = []

    def respond(request):
        body = json.loads(request.content)
        data = json.loads(body["messages"][1]["content"])
        requests.append(data)
        field = body["format"]["properties"]
        assert "projection" not in data and "want" not in data
        answer = {"probe": "value:a"} if "probe" in field else {"all_of": ["value:a"]}
        return httpx.Response(
            200,
            json=dict(
                done_reason="stop",
                prompt_eval_count=18,
                eval_count=8,
                message=dict(content=json.dumps(answer)),
            ),
        )

    with (
        closing(Store("sqlite://", "test")) as store,
        httpx.Client(
            base_url="http://test", transport=httpx.MockTransport(respond)
        ) as client,
    ):
        agent = Ontology(store, client)
        actions, seen = evaluate(
            [{"a": "one", "b": 1}, {"a": "one", "b": 2}],
            ["y", "y"],
            agent,
            lambda *_: "x",
        )
        assert actions == [["x"] * 3, ["x"] * 3]
        assert seen == [set(), {(1, "x")}]
        assert requests[1]["neighbors"] == []
        assert requests[3]["neighbors"][0]["id"] == "1-3"
        assert agent.generate.stats == dict(calls=4, input_tokens=72, output_tokens=32)


def test_both_readers_leave_actions_unchanged_even_after_a_rejection():
    class Encoder:
        def rerank(self, query, records, batch_size):
            assert len(records) == 1 and "private" not in query
            return [1.0]

    records = [{"a": 1, "b": "private"}, {"a": 1, "b": "new"}]
    with closing(Store("sqlite://", "test")) as store:
        for memory in (History(Encoder()), Graph(store, {"a": "value"})):
            actions, seen = evaluate(records, ["y", "y"], memory, lambda *_: "x")
            assert actions == [["x"] * 3, ["x"] * 3]
            assert seen == [set(), {(1, "x")}]


def test_reader_never_gets_gold_labels_or_a_future_episode():
    class Memory:
        def __init__(self):
            self.past = []

        def read(self, inputs):
            assert inputs == {"kind": len(self.past)}
            return list(self.past)

        def observe(self, episode, inputs, attempts):
            self.past.append(dict(episode=episode, attempts=attempts))

    answers = iter(["x", "y", "y"])

    def choose(inputs, memory, retries):
        assert len(memory) == inputs["kind"]
        if retries:
            assert retries == [{"action": "x", "accepted": False}]
        return next(answers)

    actions, visible = evaluate(
        [{"kind": 0}, {"kind": 1}], ["y", "y"], Memory(), choose
    )
    assert visible == [set(), {(1, "x")}]
    assert actions == [
        ["x", "y"],
        ["y"],
    ]
