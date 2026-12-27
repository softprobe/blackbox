"""Replay all recorded OTA endpoints and verify the persisted plan report."""

from support import (
    REPLAY_TARGET_ENV,
    REQUIRED_SERVLET_ENDPOINTS,
    poll_replay_plan_finished,
    query_plan_statistic_report,
)


def test_replay_plan_create_run_and_report(session, replay_plan) -> None:
    plan_id = replay_plan["plan_id"]
    stats = poll_replay_plan_finished(session, plan_id)
    total = int(stats["totalCaseCount"])
    assert total >= len(REQUIRED_SERVLET_ENDPOINTS)
    report = query_plan_statistic_report(session, plan_id)
    for row in (stats, report["planStatistic"]):
        assert row["planId"] == plan_id
        assert int(row["totalCaseCount"]) == total
        assert int(row["failCaseCount"]) == 0
        assert int(row["successCaseCount"]) == total
        assert int(row["waitCaseCount"]) == 0
        assert int(row["errorCaseCount"]) == 0
        assert int(row["status"]) == 2
        assert row["targetEnv"] == REPLAY_TARGET_ENV
