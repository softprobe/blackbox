# Blackbox on Kubernetes

This chart runs the Blackbox server with the built-in Explorer and HTTP MCP. The default install runs one pod with a SQLite catalog and Parquet on a persistent volume. PostgreSQL supports one combined workload or independent query, ingest, maintenance, and session-summary Deployments.

Use an image built from the Blackbox release source with `make image IMAGE=softprobe/blackbox:local` or load the tested image from [Blackbox CI](https://github.com/softprobe/blackbox/actions/workflows/ci.yml). Make that image available to the cluster before installing the chart. For an immutable deployment, supply `image.digest` as `sha256:…` in place of `image.tag`. For kind, use `kind load docker-image softprobe/blackbox:local` after a local build.

```sh
helm upgrade --install blackbox deploy/helm/blackbox \
  --namespace blackbox --create-namespace --wait \
  --set-string image.tag=local
kubectl -n blackbox port-forward svc/blackbox 8090:http
```

Open Explorer at `http://127.0.0.1:8090`, connect an MCP client to `http://127.0.0.1:8090/mcp`, and send OTLP/HTTP to `http://127.0.0.1:8090/v1/traces`. For stdio clients, run `blackbox --url http://127.0.0.1:8090 mcp`.

## Catalog and roles

For PostgreSQL, create a database and a Secret in the release namespace containing a `dsn` key. Use a libpq connection string such as `host=db.example.internal dbname=blackbox user=blackbox password=...` for a user that can create and migrate application schemas. The chart reads that key on startup. Configure a distinct database and warehouse prefix per release.

```yaml
image:
  tag: local
topology: split
catalog:
  type: postgres
  existingSecret: blackbox-catalog
  workspaceScope: isolated
storage:
  type: minio
  bucket: telemetry
  prefix: blackbox
  endpoint: https://minio.example.internal
  existingSecret: blackbox-object-store
roles:
  query:
    replicas: 2
  ingest:
    replicas: 4
  maintenance:
    replicas: 1
  session-summary:
    replicas: 1
```

Save the example as `blackbox-values.yaml` and pass `-f blackbox-values.yaml` to `helm upgrade --install`. Port-forward `svc/blackbox-query` for Explorer, HTTP queries and MCP. Point exporters at `http://blackbox-ingest.blackbox.svc:8090/v1/traces`, or at a private ingress to the ingest Service.

| Workload | Blackbox server roles | Endpoints |
| --- | --- | --- |
| `all` | `all` | Explorer, MCP, HTTP queries, workspace administration and OTLP/HTTP |
| `query` | `query,admin,mcp,ui` | Explorer, MCP, HTTP queries and Explorer’s workspace administration APIs |
| `ingest` | `ingest` | OTLP/HTTP |
| `maintenance` | `maintenance` | Pod health probes |
| `session-summary` | `session-summary` | Pod health probes |

The `query` workload runs the Explorer UI, its query and administration APIs, and MCP on the same endpoint. Set a split workload’s replicas to zero to suspend it. To resize a workload, change its `roles.<role>.replicas` value and upgrade. Each workload also accepts Kubernetes `resources`.

PostgreSQL supports `workspaceScope: isolated` or `shared`. SQLite requires `isolated`, `topology: all` and one replica. With PostgreSQL and object storage, the `all` Deployment can also scale horizontally. Allow enough PostgreSQL connections for all replicas, including temporary replicas during rolling updates. Session-summary workers use PostgreSQL claims to share pending work. Maintenance uses leases, with one active holder per job and warehouse scope. Commit pending telemetry before scaling ingest down. A successful ingest response can precede the Parquet commit. Portable replay sessions in the server live in the process that created them.

## Storage

| `storage.type` | Required inputs |
| --- | --- |
| `filesystem` | A writable Kubernetes volume. The chart creates a PVC unless you set `persistence.existingClaim`. Multi-pod PostgreSQL with a filesystem requires a shared PVC mounted at the same location for every pod. Set `persistence.accessMode: ReadWriteMany` and use a claim or storage class that provides it. |
| `s3` | `bucket`, `region`, and an `existingSecret` with `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and optionally `AWS_SESSION_TOKEN`. Use `endpoint` for an S3-compatible service or leave it empty for AWS. |
| `gcs` | `bucket` and an `existingSecret` with `GCS_HMAC_ACCESS_KEY_ID` and `GCS_HMAC_SECRET`. |
| `minio` | `bucket`, the full `endpoint` URL, and an `existingSecret` with the S3 keys above. |
| `azure` | Azure Blob container name as `bucket`, the URL of an S3 gateway backed by that Azure Blob account as `endpoint`, and an `existingSecret` with the gateway’s S3 keys. Provision the gateway separately. |

Precreate each bucket or container and optionally set `storage.prefix`. For MinIO or a gateway, use an `http://` or `https://` endpoint with no path. The chart sends path-style S3 requests to a configured endpoint. Azure Blob installations can use [rclone serve s3](https://rclone.org/commands/rclone_serve_s3/) backed by the [Azure Blob remote](https://rclone.org/azureblob/). The gateway holds Azure credentials and the Blackbox Secret holds its S3 credentials. The current image accesses Azure Blob through this gateway.

SQLite always keeps its catalog on the PVC, including with object storage. The chart retains its managed PVC on uninstall. Back up the catalog and warehouse together before switching storage or catalog settings. PostgreSQL profiles may need network access to DuckDB’s extension repository on first start.

## Access

Services use ClusterIP. The default `auth.mode: local` gives anyone who can reach the Services access to its single workspace. For team access, configure `auth.mode: supabase`, supply the server’s Supabase environment variables through `auth.existingSecret`, and publish the query and ingest endpoints over HTTPS. Use the same auth settings across every role and configure `EXPLORER_PUBLIC_URL` for the query endpoint. See [Self-host Blackbox](https://docs.softprobe.ai/en/blackbox/self-hosting).

## Existing hosted deployments

The chart takes a Kubernetes service account name in `serviceAccountName` and existing volumes and mounts in `extraVolumes` and `extraVolumeMounts`. Those mounts are added to every role. Set `roles` on one volume or mount, or set `extraVolumeRoles`, to limit the entries that do not name their own roles. Use `roles: [query]` on a ReadWriteOnce policy claim so the other roles still receive shared mounts such as a CA bundle. Mount a retained policy uploads claim and set `POLICY_SOURCE_UPLOAD_DIR` in `extraEnv` to keep policy attachments across upgrades. With a single replica and a single-writer volume, set `roles.all.strategy: Recreate`. Put deployment-specific URLs and integration settings in `extraEnv`. Use Secret key references for credentials, or list the keys to import from `auth.existingSecret` with `auth.secretKeys`.

The main HTTP port is 8090. Set `listeners.unified` and `listeners.thelake` to keep those additional HTTP listeners on specific ports. Enable `listeners.otlpGrpc` for OTLP/gRPC on port 4317 in the combined or ingest workload. Existing Ingresses can forward to the chart Service's `http`, `unified`, or `thelake` named ports.

To attach an existing catalog and warehouse, use their PostgreSQL schema, catalog alias, storage prefix, workspace scope and inlining settings. Keep the existing storage location when upgrading. Change runtime settings such as `query.max_connections`, `maintenance.enabled` or `ingest.flush_interval_seconds` through `config`. The chart still derives the catalog connection and warehouse path from `catalog` and `storage`.

## Verify an installation

Use a disposable release to run the smoke test. The test writes a uniquely identified span, reads its payload over HTTP and MCP, restarts the release workloads and reads the same span again. Use `--browser` to inspect the payload in Explorer and `--split` for separate query and ingest Services. Use `--install-only` for a telemetry round trip during installation verification.

```sh
uv run --no-project --with-requirements e2e/requirements.txt \
  python e2e/verify_helm_install.py \
  --context YOUR_CONTEXT --namespace blackbox --release blackbox --browser
```

Install Playwright Chromium before using `--browser`. After rotating a referenced Secret, restart the release Deployments to reload credentials.

## Run Twright QA

The Blackbox image also contains the [Twright controller and dashboard](../../../twright/recordings/README.md).
Create a dedicated service account without role bindings, a ReadWriteOnce claim for
the job database and recordings, and a Secret with the private configuration.
Set these three names together when installing the chart.

```yaml
twright:
  existingSecret: twright-controller
  existingClaim: twright-recordings
  serviceAccountName: twright
```

Mount only trusted files in that Secret. Include `server.json`, `app.json`, the
repository profile and its trusted cloud adapter. Use absolute paths under
`/private` for the files and `/data` for state. Keep pull request code and
browser execution in the disposable runner. The controller never needs a
Kubernetes API token, a Docker socket, or the Blackbox warehouse credentials.

The chart runs one controller per release from the same image as Blackbox.
Its Service is `<release>-twright` on port 8787. Use a dedicated HTTPS hostname
that matches the configured origin. Disable buffering and allow long-lived
connections at ingress for live playback. Check `GET /healthz` before enabling
the webhook. After a Secret rotation restart the controller so the init container
can copy the new private files. Stop active jobs and verify cleanup before
an upgrade. Retain the claim across restarts and upgrades.
