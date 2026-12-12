"""Unified Blackbox E2E target runner and preflight verifier."""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Callable, Mapping

VALID_ENVS = frozenset({"local", "staging"})
VALID_STATUSES = frozenset({"active", "disabled"})
VALID_STORAGE_MODES = frozenset(
    {"all", "sqlite-isolated", "postgres-isolated", "postgres-shared"}
)


def default_root_dir() -> Path:
    return Path(__file__).resolve().parents[1]


def validate_target(target: Any) -> None:
    if not isinstance(target, dict):
        raise ValueError("Target entry must be an object")
    target_id = target.get("id")
    if not isinstance(target_id, str) or not target_id:
        raise ValueError("Target entry missing string id")
    env = target.get("env")
    if env not in VALID_ENVS:
        raise ValueError(f'Target "{target_id}" has invalid env "{env}"')
    status = target.get("status")
    if status not in VALID_STATUSES:
        raise ValueError(f'Target "{target_id}" has invalid status "{status}"')
    runner = target.get("runner")
    if not isinstance(runner, dict) or not isinstance(runner.get("script"), str) or not runner.get("script"):
        raise ValueError(f'Target "{target_id}" missing runner.script')
    if "command" in runner and runner["command"] is not None:
        if not isinstance(runner["command"], str) or not runner["command"]:
            raise ValueError(f'Target "{target_id}" has invalid runner.command')
    invariants = target.get("invariants")
    if not isinstance(invariants, list) or len(invariants) == 0:
        raise ValueError(f'Target "{target_id}" must declare at least one invariant')


def load_targets(targets_path: str | Path) -> list[dict[str, Any]]:
    path = Path(targets_path)
    raw = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict) or not isinstance(raw.get("targets"), list):
        raise ValueError(f"Invalid targets manifest at {path}")
    seen: set[str] = set()
    for target in raw["targets"]:
        validate_target(target)
        target_id = target["id"]
        if target_id in seen:
            raise ValueError(f'Duplicate target id "{target_id}"')
        seen.add(target_id)
    return raw["targets"]


def default_command_exists(cmd: str) -> bool:
    return shutil.which(cmd) is not None


def run_preflight(
    target: Mapping[str, Any],
    *,
    root_dir: Path,
    command_exists: Callable[[str], bool] = default_command_exists,
    env: Mapping[str, str] | None = None,
) -> list[str]:
    errors: list[str] = []
    preflight = target.get("preflight") or {}
    for cmd in preflight.get("commands") or []:
        if not command_exists(cmd):
            errors.append(f'Missing required command "{cmd}"')
    environment = os.environ if env is None else env
    for variable in preflight.get("file_environment") or []:
        file_path = (root_dir / environment.get(variable, "")).resolve()
        if not file_path.is_file():
            errors.append(f'Missing artifact file in "{variable}"')
    runner_script = target["runner"]["script"]
    runner_path = (root_dir / runner_script).resolve()
    if not runner_path.exists():
        errors.append(f'Missing runner script "{runner_script}"')
    return errors


def default_exec_runner(
    script_path: Path,
    args: list[str],
    *,
    cwd: Path,
    env: Mapping[str, str],
    command: str | None = None,
) -> int:
    cmd = command or sys.executable
    exec_args = [str(script_path), *args] if cmd == sys.executable else list(args)
    completed = subprocess.run([cmd, *exec_args], cwd=cwd, env=dict(env))
    return completed.returncode


def _elapsed_ms(started_at: float) -> int:
    return int((time.monotonic() - started_at) * 1000)


def verify_target(
    target_id: str,
    *,
    root_dir: Path | None = None,
    targets_path: str | Path | None = None,
    dry_run: bool = False,
    storage_mode: str | None = None,
    command_exists: Callable[[str], bool] = default_command_exists,
    exec_runner: Callable[..., int] = default_exec_runner,
    env: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    started_at = time.monotonic()
    resolved_root = root_dir if root_dir is not None else default_root_dir()
    resolved_targets = (
        Path(targets_path)
        if targets_path is not None
        else resolved_root / "e2e" / "targets.json"
    )
    base_env = os.environ if env is None else env

    targets = load_targets(resolved_targets)
    target = next((t for t in targets if t["id"] == target_id), None)
    if target is None:
        return {
            "targetId": target_id,
            "env": None,
            "stack": None,
            "status": "failed",
            "failedStage": "lookup",
            "durationMs": _elapsed_ms(started_at),
            "invariants": [],
            "error": f'Unknown target "{target_id}"',
        }

    if target["status"] != "active":
        return {
            "targetId": target["id"],
            "env": target["env"],
            "stack": target.get("stack"),
            "status": "failed",
            "failedStage": "lookup",
            "durationMs": _elapsed_ms(started_at),
            "invariants": target["invariants"],
            "error": f'Target "{target["id"]}" is {target["status"]}',
        }

    if storage_mode is not None and storage_mode not in VALID_STORAGE_MODES:
        return {
            "targetId": target["id"],
            "env": target["env"],
            "stack": target.get("stack"),
            "status": "failed",
            "failedStage": "preflight",
            "durationMs": _elapsed_ms(started_at),
            "invariants": target["invariants"],
            "error": (
                f'Invalid --storage-mode "{storage_mode}"; expected one of '
                f"{tuple(sorted(VALID_STORAGE_MODES))} (sqlite-shared is unsupported)"
            ),
        }

    preflight_errors = run_preflight(target, root_dir=resolved_root, command_exists=command_exists, env=base_env)
    if preflight_errors:
        return {
            "targetId": target["id"],
            "env": target["env"],
            "stack": target.get("stack"),
            "status": "failed",
            "failedStage": "preflight",
            "durationMs": _elapsed_ms(started_at),
            "invariants": target["invariants"],
            "error": "; ".join(preflight_errors),
        }

    if dry_run:
        result: dict[str, Any] = {
            "targetId": target["id"],
            "env": target["env"],
            "stack": target.get("stack"),
            "status": "dry-run-ok",
            "failedStage": None,
            "durationMs": _elapsed_ms(started_at),
            "invariants": target["invariants"],
            "error": None,
        }
        if storage_mode is not None:
            result["storageMode"] = storage_mode
        return result

    script_path = (resolved_root / target["runner"]["script"]).resolve()
    child_env = dict(base_env)
    runner_args = list(target["runner"].get("args") or [])
    if storage_mode is not None:
        runner_args.append(f"--storage-mode={storage_mode}")

    try:
        code = exec_runner(
            script_path,
            runner_args,
            cwd=resolved_root,
            env=child_env,
            command=target["runner"].get("command") or sys.executable,
        )
        result = {
            "targetId": target["id"],
            "env": target["env"],
            "stack": target.get("stack"),
            "status": "passed" if code == 0 else "failed",
            "failedStage": None if code == 0 else "runner",
            "durationMs": _elapsed_ms(started_at),
            "invariants": target["invariants"],
            "error": None if code == 0 else f"Runner exited with code {code}",
        }
        if storage_mode is not None:
            result["storageMode"] = storage_mode
        return result
    except Exception as exc:
        return {
            "targetId": target["id"],
            "env": target["env"],
            "stack": target.get("stack"),
            "status": "failed",
            "failedStage": "runner",
            "durationMs": _elapsed_ms(started_at),
            "invariants": target["invariants"],
            "error": str(exc),
        }


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Blackbox E2E target runner")
    choice = parser.add_mutually_exclusive_group()
    choice.add_argument("--target", default=None, help="Target id from targets.json")
    choice.add_argument("--all", action="store_true", help="Run every active target")
    parser.add_argument("--list", action="store_true", help="List registered targets")
    parser.add_argument("--dry-run", action="store_true", help="Run preflight checks only")
    parser.add_argument("--targets-file", type=Path, help="Target manifest shared by the workspace")
    parser.add_argument(
        "--storage-mode",
        default=None,
        help="Optional local storage/workspace mode filter (all, sqlite-isolated, postgres-isolated, postgres-shared)",
    )
    parser.add_argument("--json", action="store_true", help="Emit JSON output")
    return parser.parse_args(argv)


def format_target_table(targets: list[Mapping[str, Any]]) -> str:
    """Render registered targets as an aligned table with usage instructions."""
    rows = [
        (
            str(t.get("id") or ""),
            str(t.get("env") or ""),
            str(t.get("status") or ""),
            str(t.get("description") or ""),
        )
        for t in targets
    ]
    headers = ("TARGET", "ENV", "STATUS", "DESCRIPTION")
    widths = [
        max(len(headers[i]), *(len(r[i]) for r in rows)) if rows else len(headers[i])
        for i in range(3)
    ]
    lines = ["Blackbox E2E verification targets:", ""]
    lines.append(
        f"{headers[0]:<{widths[0]}}  {headers[1]:<{widths[1]}}  {headers[2]:<{widths[2]}}  {headers[3]}"
    )
    for tid, env, status, desc in rows:
        lines.append(
            f"{tid:<{widths[0]}}  {env:<{widths[1]}}  {status:<{widths[2]}}  {desc}"
        )
    lines.extend(
        [
            "",
            "Run a target:",
            "  python3 e2e/verify_target.py --target <id> [--dry-run] [--json]",
            "Example:",
            "  python3 e2e/verify_target.py --target demo-ota-local --dry-run",
        ]
    )
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    root_dir = default_root_dir()
    targets_path = args.targets_file or root_dir / "e2e" / "targets.json"

    if args.all:
        targets = [target for target in load_targets(targets_path) if target["status"] == "active"]
        if not targets:
            print("No active Blackbox E2E targets", file=sys.stderr)
            return 1
        verdicts = []
        for target in targets:
            verdict = verify_target(target["id"], root_dir=root_dir, targets_path=targets_path, dry_run=args.dry_run, storage_mode=args.storage_mode)
            verdicts.append(verdict)
            if not args.json:
                print(f"[blackbox-verify] target={verdict['targetId']} status={verdict['status']} durationMs={verdict['durationMs']}", flush=True)
                if verdict["error"]:
                    print(f"[blackbox-verify] failedStage={verdict['failedStage']} error={verdict['error']}", file=sys.stderr)
        if args.json:
            print(json.dumps({"targets": verdicts}, indent=2))
        verdict_file = os.environ.get("VERDICT_FILE")
        if verdict_file:
            Path(verdict_file).write_text(f"{json.dumps({'targets': verdicts}, indent=2)}\n", encoding="utf-8")
        return 0 if all(v["status"] in ("passed", "dry-run-ok") for v in verdicts) else 1

    if args.list or not args.target:
        targets = load_targets(targets_path)
        if args.json:
            print(json.dumps({"targets": targets}, indent=2))
        else:
            print(format_target_table(targets))
        return 0

    verdict = verify_target(
        args.target,
        root_dir=root_dir,
        targets_path=targets_path,
        dry_run=args.dry_run,
        storage_mode=args.storage_mode,
    )

    verdict_file = os.environ.get("VERDICT_FILE")
    if verdict_file:
        Path(verdict_file).write_text(f"{json.dumps(verdict, indent=2)}\n", encoding="utf-8")

    if args.json:
        print(json.dumps(verdict, indent=2))
    else:
        print(f"[blackbox-verify] target={verdict['targetId']} status={verdict['status']} durationMs={verdict['durationMs']}")
        if verdict["error"]:
            print(
                f"[blackbox-verify] failedStage={verdict['failedStage']} error={verdict['error']}",
                file=sys.stderr,
            )

    return 0 if verdict["status"] in ("passed", "dry-run-ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
