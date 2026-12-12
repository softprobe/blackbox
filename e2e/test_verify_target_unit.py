"""Unit tests for the Blackbox E2E target runner."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from verify_target import (
    default_root_dir,
    format_target_table,
    load_targets,
    run_preflight,
    validate_target,
    verify_target,
)

pytestmark = pytest.mark.unit


def _write_targets(tmp_path: Path, payload: dict) -> Path:
    targets_path = tmp_path / "targets.json"
    targets_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    return targets_path


def test_loads_checked_in_targets_and_passes_dry_run_preflight():
    root_dir = default_root_dir()
    targets = load_targets(root_dir / "e2e" / "targets.json")
    assert [t["id"] for t in targets] == ["demo-ota-local", "demo-ota-managed-staging"]

    verdict = verify_target(
        "demo-ota-local",
        root_dir=root_dir,
        dry_run=True,
        command_exists=lambda _cmd: True,
    )
    assert verdict["status"] == "dry-run-ok"
    assert verdict["failedStage"] is None
    assert verdict["env"] == "local"


def test_validate_target_rejects_invalid_env_or_missing_runner_script():
    with pytest.raises(ValueError, match="invalid env"):
        validate_target(
            {
                "id": "bad",
                "env": "prod",
                "status": "active",
                "runner": {"script": "a.py"},
                "invariants": ["x"],
            }
        )

    with pytest.raises(ValueError, match=r"missing runner\.script"):
        validate_target(
            {
                "id": "bad",
                "env": "local",
                "status": "active",
                "runner": {},
                "invariants": ["x"],
            }
        )


def test_fails_in_preflight_when_required_command_is_missing():
    root_dir = default_root_dir()
    verdict = verify_target(
        "demo-ota-local",
        root_dir=root_dir,
        command_exists=lambda cmd: cmd != "docker",
    )
    assert verdict["status"] == "failed"
    assert verdict["failedStage"] == "preflight"
    assert 'Missing required command "docker"' in verdict["error"]


def test_preflight_requires_the_configured_candidate_artifact(tmp_path):
    artifact = tmp_path / "sp-agent.jar"
    artifact.touch()
    target = {
        "preflight": {"file_environment": ["E2E_AGENT_JAR"]},
        "runner": {"script": "e2e/verify_java_http2.py"},
    }
    assert run_preflight(target, root_dir=default_root_dir(), env={}) == [
        'Missing artifact file in "E2E_AGENT_JAR"'
    ]
    assert run_preflight(target, root_dir=default_root_dir(), env={"E2E_AGENT_JAR": str(artifact)}) == []


def test_propagates_runner_failure_and_passes_runner_success(tmp_path: Path):
    root_dir = default_root_dir()
    targets_path = _write_targets(
        tmp_path,
        {
            "targets": [
                {
                    "id": "sample",
                    "env": "local",
                    "stack": "test",
                    "status": "active",
                    "runner": {
                        "command": "uv",
                        "script": "e2e/conftest.py",
                        "args": ["run", "python", "-m", "pytest"],
                    },
                    "preflight": {"commands": ["uv"]},
                    "invariants": ["telemetry-contract"],
                }
            ]
        },
    )

    seen_command: list[str | None] = []

    def fail_runner(_script, _args, *, cwd, env, command=None):
        seen_command.append(command)
        return 2

    fail_verdict = verify_target(
        "sample",
        root_dir=root_dir,
        targets_path=targets_path,
        command_exists=lambda _cmd: True,
        exec_runner=fail_runner,
    )
    assert seen_command == ["uv"]
    assert fail_verdict["status"] == "failed"
    assert fail_verdict["failedStage"] == "runner"

    pass_verdict = verify_target(
        "sample",
        root_dir=root_dir,
        targets_path=targets_path,
        command_exists=lambda _cmd: True,
        exec_runner=lambda _script, _args, **_kwargs: 0,
    )
    assert pass_verdict["status"] == "passed"
    assert pass_verdict["failedStage"] is None


def test_format_target_table_aligns_columns_and_shows_usage():
    targets = load_targets(default_root_dir() / "e2e" / "targets.json")
    rendered = format_target_table(targets)
    lines = rendered.splitlines()
    assert "TARGET" in lines[2]
    assert "demo-ota-local" in rendered
    assert "python3 e2e/verify_target.py --target <id>" in rendered
    assert "\t" not in rendered


def test_all_runs_every_active_target_and_reports_failure(tmp_path: Path, monkeypatch, capsys):
    from verify_target import main

    e2e = tmp_path / "e2e"
    e2e.mkdir(parents=True)
    marker = tmp_path / "runs.txt"
    for name, exit_code in (("first", 1), ("second", 0), ("disabled", 0)):
        (e2e / f"{name}.py").write_text(
            f"from pathlib import Path\np = Path({str(marker)!r})\n"
            f"with p.open('a') as f: f.write({name!r} + '\\n')\n"
            f"raise SystemExit({exit_code})\n", encoding="utf-8"
        )
    targets = [
        {"id": name, "env": "local", "status": status,
         "runner": {"script": f"e2e/{name}.py"}, "invariants": ["capture"]}
        for name, status in (("first", "active"), ("second", "active"), ("disabled", "disabled"))
    ]
    (e2e / "targets.json").write_text(json.dumps({"targets": targets}), encoding="utf-8")
    monkeypatch.setattr("verify_target.default_root_dir", lambda: tmp_path)
    assert main(["--all"]) == 1
    assert marker.read_text(encoding="utf-8").splitlines() == ["first", "second"]
    output = capsys.readouterr()
    assert "target=first status=failed" in output.out
    assert "target=second status=passed" in output.out


def test_all_dry_run_covers_every_active_target(monkeypatch, capsys):
    from verify_target import main

    monkeypatch.setattr("verify_target.shutil.which", lambda _cmd: "/test/tool")
    assert main(["--all", "--dry-run", "--json"]) == 0
    result = json.loads(capsys.readouterr().out)
    expected = {target["id"] for target in load_targets(default_root_dir() / "e2e/targets.json") if target["status"] == "active"}
    assert expected == {"demo-ota-local", "demo-ota-managed-staging"}
    assert {target["targetId"] for target in result["targets"]} == expected
    assert all(target["status"] == "dry-run-ok" for target in result["targets"])


def test_forwards_valid_storage_mode_and_rejects_unsupported_mode():
    root_dir = default_root_dir()
    captured_args: list[list[str]] = []

    def capture_runner(_script, args, **_kwargs):
        captured_args.append(list(args))
        return 0

    verdict = verify_target(
        "demo-ota-local",
        root_dir=root_dir,
        storage_mode="sqlite-isolated",
        command_exists=lambda _cmd: True,
        exec_runner=capture_runner,
    )
    assert verdict["status"] == "passed"
    assert verdict["storageMode"] == "sqlite-isolated"
    assert "--storage-mode=sqlite-isolated" in captured_args[0]

    bad_verdict = verify_target(
        "demo-ota-local",
        root_dir=root_dir,
        storage_mode="sqlite-shared",
        command_exists=lambda _cmd: True,
    )
    assert bad_verdict["status"] == "failed"
    assert bad_verdict["failedStage"] == "preflight"
    assert "sqlite-shared is unsupported" in bad_verdict["error"]
