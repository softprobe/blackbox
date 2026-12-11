"""Offline unit tests for image resolution and the disposable Blackbox stack."""

import subprocess

import pytest

import local_stack
from local_stack import STORAGE_MODES, ensure_blackbox_image, start_local_blackbox_stack

pytestmark = pytest.mark.unit


def test_builds_image_with_the_blackbox_repo_as_context(tmp_path, monkeypatch):
    monkeypatch.delenv("BLACKBOX_IMAGE", raising=False)
    monkeypatch.setattr(local_stack, "REPO_ROOT", tmp_path)
    for name in ("Cargo.toml", "Dockerfile", "Makefile"):
        (tmp_path / name).touch()
    commands = []

    def run(command, **kwargs):
        commands.append((command, kwargs["cwd"]))
        return subprocess.CompletedProcess(command, 0, "", "")

    monkeypatch.setattr(local_stack.subprocess, "run", run)
    assert ensure_blackbox_image() == "softprobe/blackbox:local"
    assert commands[-1] == (["make", "image", "IMAGE=softprobe/blackbox:local"], tmp_path)


@pytest.mark.parametrize("available", (True, False))
def test_uses_override_without_a_source_build(tmp_path, monkeypatch, available):
    monkeypatch.setenv("BLACKBOX_IMAGE", "example/blackbox:test")
    monkeypatch.setattr(local_stack, "REPO_ROOT", tmp_path)
    commands = []

    def docker(*args, **kwargs):
        commands.append(args)
        missing = args[:2] == ("image", "inspect") and not available
        return subprocess.CompletedProcess(args, int(missing), "", "")

    monkeypatch.setattr(local_stack, "_docker", docker)
    assert ensure_blackbox_image() == "example/blackbox:test"
    assert (("pull", "example/blackbox:test") in commands) == (not available)


@pytest.mark.parametrize("mode", STORAGE_MODES)
def test_stack_selects_catalog_and_uses_loopback_and_local_auth(tmp_path, monkeypatch, mode):
    monkeypatch.setattr(local_stack, "E2E_DIR", tmp_path)
    calls = []

    def docker(*args, **kwargs):
        calls.append((args, kwargs.get("env") or {}))
        address = "127.0.0.1:31000" if args[-1] == "8090/tcp" else "127.0.0.1:31001"
        return subprocess.CompletedProcess(args, 0, address if args[0] == "port" else "", "")

    monkeypatch.setattr(local_stack, "_docker", docker)
    monkeypatch.setattr(local_stack, "_wait_for_http", lambda *args, **kwargs: None)
    monkeypatch.setattr(local_stack, "provision_workspace", lambda **kwargs: ("workspace", "key-id", "fake-key"))
    stack = start_local_blackbox_stack(storage_mode=mode, image="blackbox:test")
    try:
        is_postgres = mode.startswith("postgres")
        cfg_path = stack.workdir / "blackbox.yaml"
        config = cfg_path.read_text()
        assert cfg_path.stat().st_mode & 0o777 == 0o600
        assert f'workspace_scope_mode: "{mode.partition("-")[2]}"' in config
        assert ('metadata_path: "host=' in config) == is_postgres
        assert ('metadata_path: "sqlite:' in config) != is_postgres

        server_args, server_env = next((args, env) for args, env in calls if args[-2:] == ("blackbox:test", "serve"))
        assert server_env["AUTH_MODE"] == "local"
        assert ("GATEWAY_DATABASE_URL" in server_env) == is_postgres
        assert "127.0.0.1::8090" in server_args and "127.0.0.1::8080" in server_args
        assert server_args[server_args.index("--network") + 1] == stack.network
        assert stack.explorer_url == "http://127.0.0.1:31000"
        assert stack.direct_thelake_url == "http://127.0.0.1:31001"
        assert stack.obi_traces_endpoint == f"http://{stack.server_container}:8080/v1/traces"
        pg_calls = [args for args, _ in calls if args[-1] == local_stack.POSTGRES_IMAGE]
        assert len(pg_calls) == int(is_postgres)
        if pg_calls:
            assert f'metadata_path: "host={stack.postgres_container} port=5432 dbname=postgres user=postgres password=' in config
            assert server_env["GATEWAY_DATABASE_URL"].startswith("postgresql://")
            assert "-p" not in pg_calls[0]
            assert pg_calls[0][pg_calls[0].index("--network") + 1] == stack.network
            assert any(args[:3] == ("exec", stack.postgres_container, "pg_isready") for args, _ in calls)
    finally:
        stack.stop()
    assert not stack.workdir.exists()
    assert calls[-1][0] == ("network", "rm", stack.network)


def test_stack_removes_resources_after_failed_start(tmp_path, monkeypatch):
    monkeypatch.setattr(local_stack, "E2E_DIR", tmp_path)
    monkeypatch.setattr("runtime.E2E_DIR", tmp_path)
    commands = []

    def docker(*args, **kwargs):
        commands.append(args)
        if args[:2] == ("run", "-d") and args[-1] == "serve":
            raise RuntimeError("could not start fixture")
        return subprocess.CompletedProcess(args, 0, "", "")

    monkeypatch.setattr(local_stack, "_docker", docker)
    with pytest.raises(RuntimeError, match="could not start fixture"):
        start_local_blackbox_stack(storage_mode="postgres-shared", image="blackbox:test")
    assert sum(args[:2] == ("rm", "-fv") for args in commands) == 2
    assert commands[-1][:2] == ("network", "rm")
    assert not list((tmp_path / ".cache/stacks").iterdir())

    diagnostic, = (tmp_path / ".cache/diagnostics").glob("*.log")
    assert "could not start fixture" in diagnostic.read_text()


def test_accepts_running_container_when_docker_run_client_times_out(monkeypatch):
    calls = []

    def docker(*args, **kwargs):
        calls.append(args)
        if args[0] == "run":
            raise subprocess.TimeoutExpired(args, kwargs["timeout"], output="container-id")
        return subprocess.CompletedProcess(args, 0, "running 0", "")

    monkeypatch.setattr(local_stack, "_docker", docker)
    local_stack._start_container("fixture", "image:test", env={}, timeout=2)
    assert [args[0] for args in calls] == ["run", "container"]
