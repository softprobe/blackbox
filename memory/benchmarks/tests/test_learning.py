"""Black-box decisions from independent, ordered episode histories."""

import json
from contextlib import closing

from benchmarks.learning import (
    Graph,
    History,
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


def test_budget_preserves_observations_before_lessons_and_counts_multiple_calls():
    from benchmarks.feedback_mcp import Budget

    budget = Budget()
    budget.remaining = 110
    page = json.loads(
        budget.encode(dict(lessons=["x" * 120], observations=[{"id": 1}], more=False))
    )
    assert page == dict(lessons=[], observations=[{"id": 1}], more=True)
    assert budget.encode({"text": "y" * 60}) == "Evidence budget exhausted"


def test_decision_and_writer_have_separate_contexts(tmp_path, monkeypatch):
    from benchmarks import codex_learning as agent
    from blackbox_memory.storage.learning import LearningTools

    skill = tmp_path / "SKILL.md"
    skill.write_text("scoped skill")
    seen = []

    def invoke(directory, database, phase, prompt):
        assert (
            directory / ".agents/skills/blackbox-learning/SKILL.md"
        ).read_text() == "scoped skill"
        assert "want" not in prompt and "reference" not in prompt
        with closing(Store(database, "replay")) as store:
            tools = LearningTools(store, "agent", "listing", "1")
            seen.append((phase, len(tools.recall({})["observations"])))
            if phase == "learn":
                assert prompt.endswith('["1-1","1-2","1-3"]')
                assert not tools.get("1-3")["accepted"]
                assert "projection" not in prompt
            else:
                assert (
                    len(json.loads(prompt.splitlines()[-1])["retries"]) == len(seen) - 1
                )
        return dict(reply=json.dumps({"label": agent.LABELS[0]}), calls=[])

    monkeypatch.setattr(agent, "grade", lambda _x, _y, submissions, _shown: submissions)
    result = agent.stream(
        tmp_path / "run",
        skill,
        ([{"kind": 1}], [agent.LABELS[1]], {"kind": "value"}),
        invoke,
    )
    assert result == [[agent.LABELS[0]] * 3]
    assert seen == [("decide", 0)] * 3 + [("learn", 1)]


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


def test_visible_rejections_require_delivered_feedback():
    from benchmarks.codex_learning import evidence

    def result(payload, status="completed"):
        return dict(status=status, result={"content": [{"text": json.dumps(payload)}]})

    observed = {"id": "1-2", "action": "go", "accepted": False}
    summary = {"action": "stop", "observations": [{"source": "2-1", "accepted": False}]}
    size, visible = evidence(
        [
            result(dict(observations=[dict(attempts=[observed])], lessons=[summary])),
            result(dict(neighbors=[dict(observed, id="3-1")])),
            result(dict(observed, id="4-1"), "failed"),
            result(dict(observed, id="5-1", accepted=True)),
        ]
    )
    assert size > 0
    assert visible == {(1, "go"), (2, "stop"), (3, "go")}
