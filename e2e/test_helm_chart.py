import shutil
import subprocess
from pathlib import Path

import pytest
import yaml


CHART = Path(__file__).resolve().parents[1] / "deploy/helm/blackbox"


@pytest.mark.skipif(not shutil.which("helm"), reason="requires Helm")
def test_hosted_profile_reuses_catalog_and_kubernetes_credentials(tmp_path):
    digest = "sha256:" + "a" * 64
    values = {
        "image": {"repository": "example.org/blackbox", "digest": digest},
        "catalog": {
            "type": "postgres",
            "existingSecret": "catalog",
            "metadataSchema": "existing",
            "workspaceScope": "shared",
        },
        "storage": {
            "type": "gcs", "bucket": "warehouse", "prefix": "existing",
            "existingSecret": "credentials",
        },
        "auth": {"mode": "supabase", "existingSecret": "credentials",
                 "secretKeys": ["SUPABASE_ANON_KEY", "GATEWAY_DATABASE_URL"]},
        "serviceAccountName": "warehouse-reader",
        "listeners": {"unified": 8091, "thelake": 8092, "otlpGrpc": True},
        "roles": {"all": {"strategy": "Recreate"}},
        "extraEnv": [{"name": "POLICY_SOURCE_UPLOAD_DIR", "value": "/policy"}],
        "extraVolumes": [{"name": "policy", "persistentVolumeClaim": {"claimName": "uploads"}}],
        "extraVolumeMounts": [{"name": "policy", "mountPath": "/policy"}],
        "config": {"maintenance": {"enabled": False},
                   "ducklake": {"catalog_alias": "existing", "data_inlining_row_limit": 500}},
    }
    values_file = tmp_path / "hosted.yaml"
    values_file.write_text(yaml.safe_dump(values))
    output = subprocess.check_output(
        ["helm", "template", "blackbox", str(CHART), "-f", str(values_file)], text=True,
    )
    resources = {item["kind"]: item for item in yaml.safe_load_all(output) if item}
    assert set(resources) == {"ConfigMap", "Deployment", "Service"}
    deployment = resources["Deployment"]["spec"]
    assert deployment["strategy"]["type"] == "Recreate"
    pod = deployment["template"]["spec"]
    assert pod["serviceAccountName"] == "warehouse-reader"
    assert {"name": "policy", "persistentVolumeClaim": {"claimName": "uploads"}} in pod["volumes"]
    container = pod["containers"][0]
    assert container["image"] == f"example.org/blackbox@{digest}"
    assert {"name": "policy", "mountPath": "/policy"} in container["volumeMounts"]
    assert "envFrom" not in container
    env = {entry["name"]: entry for entry in container["env"]}
    assert env["SOFTPROBE_GRPC_DISABLE"]["value"] == "0"
    assert env["SOFTPROBE_LISTEN_ADDR"]["value"] == "0.0.0.0:8091"
    assert env["SOFTPROBE_THELAKE_LISTEN_ADDR"]["value"] == "0.0.0.0:8092"
    assert env["GATEWAY_DATABASE_URL"]["valueFrom"]["secretKeyRef"]["name"] == "credentials"
    assert env["POLICY_SOURCE_UPLOAD_DIR"]["value"] == "/policy"
    assert {item["name"]: item["port"] for item in resources["Service"]["spec"]["ports"]} == {
        "http": 8090, "unified": 8091, "thelake": 8092, "otlp-grpc": 4317,
    }
    config = yaml.safe_load(resources["ConfigMap"]["data"]["blackbox.yaml"])
    assert config["maintenance"]["enabled"] is False
    assert config["ducklake"]["catalog_alias"] == "existing"
    assert config["ducklake"]["metadata_schema"] == "existing"
    assert config["ducklake"]["data_path"] == "gs://warehouse/existing/"
    assert config["ducklake"]["data_inlining_row_limit"] == 500
    assert "metadata_path" not in config["ducklake"]


@pytest.mark.skipif(not shutil.which("helm"), reason="requires Helm")
def test_split_mounts_extra_volumes_only_on_selected_roles(tmp_path):
    values = {
        "topology": "split",
        "image": {"repository": "example.org/blackbox", "tag": "local"},
        "catalog": {
            "type": "postgres",
            "existingSecret": "catalog",
            "workspaceScope": "shared",
        },
        "storage": {
            "type": "gcs", "bucket": "warehouse", "prefix": "existing",
            "existingSecret": "credentials",
        },
        "extraVolumeRoles": ["query"],
        "extraVolumes": [{"name": "policy", "persistentVolumeClaim": {"claimName": "uploads"}}],
        "extraVolumeMounts": [{"name": "policy", "mountPath": "/policy"}],
        "roles": {
            "query": {"replicas": 1},
            "ingest": {"replicas": 1},
            "maintenance": {"replicas": 1},
            "session-summary": {"replicas": 1},
        },
    }
    values_file = tmp_path / "split.yaml"
    values_file.write_text(yaml.safe_dump(values))
    output = subprocess.check_output(
        ["helm", "template", "blackbox", str(CHART), "-f", str(values_file)], text=True,
    )
    deployments = [item for item in yaml.safe_load_all(output) if item and item["kind"] == "Deployment"]
    names = {item["metadata"]["name"] for item in deployments}
    assert names == {"blackbox-query", "blackbox-ingest", "blackbox-maintenance", "blackbox-session-summary"}
    for item in deployments:
        volumes = item["spec"]["template"]["spec"].get("volumes", [])
        mounted = any(volume.get("name") == "policy" for volume in volumes)
        assert mounted is (item["metadata"]["name"] == "blackbox-query")


@pytest.mark.skipif(not shutil.which("helm"), reason="requires Helm")
def test_split_keeps_unscoped_extra_volumes_on_every_role(tmp_path):
    values = {
        "topology": "split",
        "image": {"repository": "example.org/blackbox", "tag": "local"},
        "catalog": {
            "type": "postgres",
            "existingSecret": "catalog",
            "workspaceScope": "shared",
        },
        "storage": {
            "type": "gcs", "bucket": "warehouse", "prefix": "existing",
            "existingSecret": "credentials",
        },
        "extraVolumes": [
            {"name": "policy", "roles": ["query"], "persistentVolumeClaim": {"claimName": "uploads"}},
            {"name": "ca", "configMap": {"name": "supabase-ca"}},
        ],
        "extraVolumeMounts": [
            {"name": "policy", "roles": ["query"], "mountPath": "/policy"},
            {"name": "ca", "mountPath": "/ca", "readOnly": True},
        ],
        "roles": {
            "query": {"replicas": 1},
            "ingest": {"replicas": 1},
            "maintenance": {"replicas": 1},
            "session-summary": {"replicas": 1},
        },
    }
    values_file = tmp_path / "split.yaml"
    values_file.write_text(yaml.safe_dump(values))
    output = subprocess.check_output(
        ["helm", "template", "blackbox", str(CHART), "-f", str(values_file)], text=True,
    )
    deployments = [item for item in yaml.safe_load_all(output) if item and item["kind"] == "Deployment"]
    for item in deployments:
        volumes = item["spec"]["template"]["spec"].get("volumes", [])
        names = {volume.get("name") for volume in volumes}
        query = item["metadata"]["name"] == "blackbox-query"
        assert ("policy" in names) is query
        assert "ca" in names
        assert all("roles" not in volume for volume in volumes)


@pytest.mark.skipif(not shutil.which("helm"), reason="requires Helm")
def test_twright_uses_one_blackbox_image_without_warehouse_credentials():
    digest = "sha256:" + "b" * 64
    values = {
        "image": {"repository": "example.org/blackbox", "digest": digest},
        "serviceAccountName": "warehouse",
        "extraEnv": [{"name": "EXPLORER_PUBLIC_URL", "value": "https://example.org"}],
        "extraVolumes": [{"name": "ca", "configMap": {"name": "ca"}}],
        "twright": {
            "serviceAccountName": "qa",
            "existingSecret": "server-config",
            "existingClaim": "recordings",
        },
    }
    output = subprocess.check_output(
        ["helm", "template", "test", str(CHART), "-f", "-"],
        input=yaml.safe_dump(values), text=True,
    )
    resources = {(i["kind"], i["metadata"]["name"]): i["spec"] for i in yaml.safe_load_all(output) if i and "spec" in i}
    deployment = resources["Deployment", "test-twright"]
    service = resources["Service", "test-twright"]
    assert deployment["replicas"] == 1 and deployment["strategy"]["type"] == "Recreate"
    assert service["selector"] == deployment["template"]["metadata"]["labels"]
    assert service["type"] == "ClusterIP"
    assert service["ports"] == [{"name": "http", "port": 8787, "targetPort": "http"}]
    pod = deployment["template"]["spec"]
    assert pod["serviceAccountName"] == "qa"
    assert pod["automountServiceAccountToken"] is False
    assert pod["securityContext"]["runAsNonRoot"] is True
    assert pod["securityContext"]["runAsUser"] == pod["securityContext"]["fsGroup"] == 1000
    volumes = {v["name"]: v for v in pod["volumes"]}
    assert set(volumes) == {"source", "private", "scratch", "data"}
    assert volumes["source"]["secret"] == {"secretName": "server-config", "defaultMode": 0o440}
    assert volumes["data"]["persistentVolumeClaim"] == {"claimName": "recordings"}
    assert volumes["private"]["emptyDir"]["medium"] == "Memory"
    controller, = pod["containers"]
    init, = pod["initContainers"]
    for container in (controller, init):
        assert container["image"] == f"example.org/blackbox@{digest}"
        assert container["securityContext"]["readOnlyRootFilesystem"] is True
        assert container["securityContext"]["allowPrivilegeEscalation"] is False
        assert container["securityContext"]["capabilities"]["drop"] == ["ALL"]
        assert "envFrom" not in container and "env" not in container
    paths = {m["mountPath"]: m for m in controller["volumeMounts"]}
    assert set(paths) == {"/private", "/data", "/tmp"}
    assert paths["/private"]["readOnly"] is True
    assert controller["readinessProbe"]["httpGet"] == {"path": "/healthz", "port": "http"}
    assert resources["Deployment", "test"]["template"]["spec"]["serviceAccountName"] == "warehouse"


@pytest.mark.skipif(not shutil.which("helm"), reason="requires Helm")
def test_twright_requires_its_own_service_account():
    result = subprocess.run([
        "helm", "template", "test", str(CHART), "--set", "image.tag=local",
        "--set", "twright.existingSecret=qa,twright.existingClaim=recordings",
    ], text=True, capture_output=True)
    assert result.returncode != 0 and "serviceAccountName" in result.stderr
