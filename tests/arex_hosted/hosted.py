"""Exercise one Blackbox API listener with a real Java agent and npm driver."""

import base64
import hmac
import json
import os
import secrets
import socket
import subprocess
import sys
import time
import uuid
from contextlib import ExitStack, contextmanager
from hashlib import file_digest
from pathlib import Path
from tempfile import TemporaryDirectory

import requests
from evidence import results, verify_deliveries

HERE = Path(__file__).resolve().parent
CLASSIC = "docker.io/softprobe/demo-ota:v3.0.0-rc.6-classic@sha256:feedb76ef6ade1f5127ed2bdf62ffd2dfb2f21c148d11bda82e050e5b47a8986"
PROVIDER = "python:3.13-alpine@sha256:2dafa4c95926379dcc636436837cce19e084c7c42cf65f141e011529febca06e"


def docker(*args, env=None):
    return subprocess.check_output(
        ["docker", *args], text=True, env=env, timeout=180
    ).strip()


def wait_for(description, check):
    deadline = time.monotonic() + 90
    while time.monotonic() < deadline:
        try:
            if check():
                return
        except requests.RequestException:
            pass
        time.sleep(0.25)
    raise RuntimeError(f"Timed out waiting for {description}")


def events(provider):
    return [
        json.loads(line)
        for line in docker("logs", provider).splitlines()
        if line.startswith("{")
    ]


def assertion(secret, workspace, agent=None):
    def encode(value):
        return base64.urlsafe_b64encode(value).rstrip(b"=")

    claims = {
        "iss": "softprobe-edge",
        "aud": "sp-backend",
        "sub": "acceptance",
        "workspace_id": workspace,
        "roles": ["member"],
        "exp": int(time.time()) + 3600,
    }
    if agent:
        claims.update(agent_id=agent, capabilities=["ingest"])
    data = b".".join(
        encode(json.dumps(obj).encode())
        for obj in ({"alg": "HS256", "typ": "JWT"}, claims)
    )
    return (data + b"." + encode(hmac.digest(secret.encode(), data, "sha256"))).decode()


@contextmanager
def deployment(binary, agent, work, *, web_root=None):
    key = secrets.token_hex(32)
    admin = secrets.token_hex(32)
    ws = str(uuid.uuid4())
    aid = str(uuid.uuid4())
    network = "ota-" + secrets.token_hex(6)
    with ExitStack() as stack:

        def launch(image, *args, options=(), env=None):
            flags = [flag for key in env or {} for flag in ("-e", key)]
            name = docker(
                "run",
                "-d",
                *options,
                *flags,
                image,
                *args,
                env={**os.environ, **(env or {})},
            )
            stack.callback(docker, "rm", "-f", "-v", name)
            return name

        docker("network", "create", network)
        stack.callback(docker, "network", "rm", network)
        password = secrets.token_hex(24)
        db = launch(
            "postgres:17",
            options=[
                "--network",
                network,
                "--network-alias",
                "db",
                "-p",
                "127.0.0.1::5432",
            ],
            env={"POSTGRES_PASSWORD": password},
        )
        wait_for(
            "PostgreSQL",
            lambda: (
                subprocess.run(
                    [
                        "docker",
                        "exec",
                        db,
                        "pg_isready",
                        "-h",
                        "127.0.0.1",
                        "-U",
                        "postgres",
                    ],
                    stdout=subprocess.DEVNULL,
                    check=False,
                ).returncode
                == 0
            ),
        )
        db_addr = docker("port", db, "5432")
        dsn = f"postgres://postgres:{password}@{db_addr}/postgres"
        ota_password = secrets.token_hex(24)

        def sql(statement):
            subprocess.run(
                [
                    "docker",
                    "exec",
                    "-i",
                    db,
                    "psql",
                    "-U",
                    "postgres",
                    "-v",
                    "ON_ERROR_STOP=1",
                ],
                input=statement,
                text=True,
                check=True,
            )

        sql(
            f"CREATE ROLE ota LOGIN PASSWORD '{ota_password}'; CREATE DATABASE ota OWNER ota;"
        )
        provider = launch(
            PROVIDER,
            "python",
            "/providers.py",
            options=[
                "--network",
                network,
                "--network-alias",
                "provider",
                "-v",
                f"{HERE / 'providers.py'}:/providers.py:ro",
            ],
        )
        with socket.socket() as app_socket, socket.socket() as server_socket:
            app_socket.bind(("127.0.0.1", 0))
            server_socket.bind(("", 0))
            app_port = app_socket.getsockname()[1]
            port = server_socket.getsockname()[1]
        app = f"http://127.0.0.1:{app_port}"
        catalog = json.loads((HERE / "catalog.json").read_text())
        catalog["origin"] = app
        services = catalog["services"] = {
            "airline": "http://provider:8084/ndc/v21.3",
            "notification": "http://provider:8083",
            "payment": "http://provider:8082",
        }
        config = work / "blackbox.yaml"
        api = f"http://127.0.0.1:{port}"
        agent_api = f"http://host.docker.internal:{port}"
        config.touch(mode=0o600, exist_ok=False)
        stack.callback(config.unlink)
        config.write_text(
            json.dumps(
                {
                    "server": {"host": "0.0.0.0", "port": port},
                    "query": {"max_connections": 4, "cache_dir": str(work / "cache")},
                    "maintenance": {"enabled": False, "metadata_enabled": False},
                    "ingest": {"flush_interval_seconds": 0},
                    "ducklake": {
                        "metadata_path": dsn,
                        "data_path": str(work / "data") + "/",
                        "metadata_schema": "lake_hosted",
                        "extension_path": os.environ["DUCKLAKE_EXTENSION_PATH"],
                        "workspace_scope_mode": "isolated",
                        "data_inlining_row_limit": 0,
                        "writer_pool_size": 1,
                    },
                }
            )
        )
        log = work / "blackbox.log"
        proc = subprocess.Popen(
            [binary, "serve", "--roles", "api"],
            cwd=work,
            env={
                "HOME": str(work),
                "PATH": os.environ["PATH"],
                "DUCKLAKE_EXTENSION_PATH": os.environ["DUCKLAKE_EXTENSION_PATH"],
                "AUTH_MODE": "supabase",
                "SOFTPROBE_GRPC_DISABLE": "1",
                "SOFTPROBE_LISTEN_ADDR": f"0.0.0.0:{port}",
                "CONFIG_FILE": str(config),
                "ASSERTION_HMAC_SECRET": key,
                "AREX_DATABASE_URL": dsn,
                "GATEWAY_DATABASE_URL": dsn,
                "SOFTPROBE_ADMIN_API_KEY": admin,
                "LD_LIBRARY_PATH": os.environ.get("LD_LIBRARY_PATH", ""),
                "DYLD_LIBRARY_PATH": os.environ.get("DYLD_LIBRARY_PATH", ""),
            },
            stdout=stack.enter_context(log.open("w")),
            stderr=subprocess.STDOUT,
        )

        def stop():
            proc.terminate()
            try:
                proc.wait(timeout=15)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()

        stack.callback(stop)

        def ready():
            if proc.poll() is not None:
                raise RuntimeError(f"Blackbox exited with status {proc.returncode}")
            return requests.get(api + "/v1/version", timeout=1).ok

        wait_for("Blackbox", ready)
        provision = requests.post(
            api + "/v1/workspaces",
            headers={"Authorization": "Bearer " + admin},
            json={"workspaceId": ws},
            timeout=30,
        )
        provision.raise_for_status()
        assert provision.json()["workspaceId"] == ws
        payload = json.dumps(
            {"catalog": catalog, "agents": {catalog["entryService"]: aid}}
        ).replace("'", "''")
        sql(
            f"INSERT INTO arex.injection_catalog(workspace_id,payload) VALUES ('{ws}','{payload}');"
        )
        driver_token = assertion(key, ws)
        agent_token = assertion(key, ws, aid)
        inspect = api + "/api/inject/v1/inspect"

        def status(token):
            return requests.get(
                inspect, headers={"Authorization": "Bearer " + token}, timeout=2
            ).status_code

        assert status(driver_token) == 200
        assert status(agent_token) == 403
        assert status(assertion(key, str(uuid.uuid4()))) == 403
        assert requests.get(inspect, timeout=2).status_code == 401
        ota = launch(
            CLASSIC,
            options=[
                "--network",
                network,
                "-p",
                f"127.0.0.1:{app_port}:8080",
                "--add-host=host.docker.internal:host-gateway",
                "-v",
                f"{agent}:/opt/inject/sp-agent.jar:ro",
                *(["-v", f"{web_root}:/opt/ota-web:ro"] if web_root else []),
            ],
            env={
                "APP_JAVA_OPTS": "-javaagent:/opt/inject/sp-agent.jar",
                "SP_API_URL": agent_api,
                "SP_APP_ID": "travel-ota",
                "SP_INGESTION_KEY": agent_token,
                "SPRING_DATASOURCE_URL": "jdbc:postgresql://db:5432/ota",
                "SPRING_DATASOURCE_USERNAME": "ota",
                "SPRING_DATASOURCE_PASSWORD": ota_password,
                "TENANT_SALES_REGION": "MEA",
                "OTA_DOWNSTREAM_ENABLED": "true",
                "OTA_FAULT_SKIP_EMAIL": "false",
                "PAYMENT_SANDBOX_BASE_URL": services["payment"],
                "NOTIFICATION_SANDBOX_BASE_URL": services["notification"],
                "AIRLINE_NDC_BASE_URL": services["airline"],
            },
        )
        target = docker(
            "inspect", "--format", "{{range .Config.Env}}{{println .}}{{end}}", ota
        ).splitlines()
        assert [line for line in target if line.startswith("SP_API_URL=")] == [
            "SP_API_URL=" + agent_api
        ]
        wait_for("OTA", lambda: requests.get(app + "/", timeout=2).ok)
        yield (
            provider,
            {
                "OTA_BASE_URL": app,
                "OTA_DATABASE_URL": f"postgres://ota:{ota_password}@{db_addr}/ota",
                "SP_API_URL": api,
                "SP_TOKEN": driver_token,
            },
            agent_api,
        )


def digest(path):
    with path.open("rb") as f:
        return file_digest(f, "sha256").hexdigest()


def run(suite, output):
    binary = Path(os.environ["BLACKBOX"]).resolve(strict=True)
    agent = Path(os.environ["SP_AGENT_JAR"]).resolve(strict=True)
    hashes = {"blackbox": digest(binary), "agent": digest(agent)}
    print("SHA-256:", hashes, flush=True)
    with (
        TemporaryDirectory() as folder,
        deployment(binary, agent, Path(folder)) as (provider, connection, agent_api),
    ):
        driver_api = connection["SP_API_URL"]
        print(
            f"Single API listener: agent {agent_api}, driver {driver_api}", flush=True
        )
        driver_env = {**os.environ, **connection, "E2E_TELEMETRY_DISABLED": "1"}
        subprocess.run(
            ["node", "wait-agent.mjs"],
            cwd=suite,
            env=driver_env,
            check=True,
            timeout=90,
        )
        proc = subprocess.run(
            [
                "node_modules/.bin/playwright",
                "test",
                "--workers=1",
                "--retries=0",
                "--reporter=json",
            ],
            check=False,
            cwd=suite,
            env=driver_env,
            stdout=subprocess.PIPE,
            timeout=1800,
        )
        report = json.loads(proc.stdout)
        if proc.returncode or report["errors"]:
            failed = [
                f"{case}={r['status']}"
                for case, r in results(report["suites"])
                if r["status"] != "passed"
            ]
            raise RuntimeError(
                f"Playwright exited {proc.returncode}: {', '.join(failed)}"
            )
        evidence = verify_deliveries(report, events(provider))
        assert "Service Unavailable" not in Path(folder, "blackbox.log").read_text()
    assert hashes == {"blackbox": digest(binary), "agent": digest(agent)}
    evidence.update(
        agent_api=agent_api,
        driver_api=driver_api,
        sha256=hashes,
        packages=json.loads((suite / "installed.json").read_text()),
    )
    output.write_text(json.dumps(evidence, indent=2) + "\n")
    print(f"PASS {len(evidence['passed'])}/88 classic Playwright cases, no retries")
    print(
        f"{evidence['sessions']} sessions, {evidence['rootTraces']} root traces, "
        f"{evidence['operations']} operations, {len(evidence['receipts'])} matching receipts"
    )
    print("3 unmarked provider calls, 0 marked provider calls")
    print("Verified cases:", " ".join(evidence["passed"]))
    print("Evidence:", output)


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Test assertions require Python without -O")
    run(Path(sys.argv[1]), Path(sys.argv[2]))
