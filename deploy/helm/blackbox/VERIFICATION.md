# Helm verification

Tested on Kubernetes 1.29.2 with Helm 3.12.3 and the Blackbox Linux amd64 CI image `sha-b65ce48a1a5e8dbcea29606f3544094f449cef32`. The benchmark and self-hosting guide informed the workload split and server configuration. [TheLake cluster benchmark](https://github.com/softprobe/thelake/blob/89c57b1cf936aa3e988e27dd7dd32e2ad0b2fd21/docs/benchmarks/report.md) · [Self-host Blackbox](https://docs.softprobe.ai/en/blackbox/self-hosting)

## Live installation matrix

Every cell installed an isolated Helm release, sent a unique OTLP/HTTP span, checked its exact payload through HTTP and MCP, and found actual Parquet in the configured warehouse. Each split install also checked that the query workload refused an ingest request and the ingest workload returned HTTP 404 for an MCP request.

| Warehouse used in the test | SQLite isolated, all | PostgreSQL isolated, all | PostgreSQL isolated, split | PostgreSQL shared, all | PostgreSQL shared, split |
| --- | --- | --- | --- | --- | --- |
| Filesystem on kind | Pass | Pass | Pass | Pass | Pass |
| S3-compatible endpoint on MinIO | Pass | Pass | Pass | Pass | Pass |
| Live Google Cloud Storage with HMAC credentials | Pass | Pass | Pass | Pass | Pass |
| MinIO | Pass | Pass | Pass | Pass | Pass |
| Azure Blob through rclone and Azurite | Pass | Pass | Pass | Pass | Pass |

## Additional checks

- Explorer showed the exact stored payload after restarts in five profiles, one per warehouse selection. The stdio MCP bridge returned the expected payload from the split MinIO query workload.
- Independently scaled `all` on PostgreSQL with S3-compatible storage and the four split workloads on PostgreSQL with MinIO from one replica to two. Each target reached Ready with the other split workloads at one replica. PostgreSQL held the expected session summary and a physical maintenance lease.
- The live matrix used the original workload names. After adopting the Blackbox runtime names, all 25 rendered manifests matched the live-tested manifests after applying the corresponding resource and label renames. The replica controls rendered independently under the new keys, and the smoke test targets the query and ingest Services.
- Helm strict lint and packaging passed. The renderer accepted all 25 combinations, rejected 12 invalid inputs, and accepted a read-only Supabase manifest. Kubernetes API dry-run accepted the split MinIO and default AWS endpoint manifests. Blackbox's E2E harness unit suite passed 68 tests.
- Some pods retried concurrent PostgreSQL schema creation on a fresh database. Helm reached Ready. An initial simultaneous rollout exhausted the fixture's 100 PostgreSQL connections. The chart now sets the query pool size to four, the restart smoke rolls the Deployments individually, and the later PostgreSQL fixture used 256 maximum connections.
- Reinstalled and rechecked the three profiles used before the query-pool change with the final chart settings. SQLite with filesystem, PostgreSQL isolated split with GCS, and PostgreSQL shared split with MinIO all passed the telemetry round trip and Parquet check again.
- Managed AWS S3, managed Azure Blob, multi-node RWX, and an authenticated Supabase sign-in were outside the live fixtures. Filesystem split used one shared path on a single kind node. The Azure check verified actual Blob I/O through the gateway against Azurite.

Repeat the HTTP, MCP, restart, and Explorer checks with the [installation smoke test](../../../e2e/verify_helm_install.py). The storage matrix also verified that the provider held the Parquet object for each test prefix.

## Workspace checks

- The isolated workspace `make e2e SP_CI_PREBUILT=1` run finished with 84 passes, one platform skip, and one failed feature-coverage audit. After fetching the main-branch history the audit needs, the audit identified seven historical backend or Java agent changes with missing coverage mappings.
- The existing `sp-backend` Helm smoke script stopped at its assertion that maintenance jobs must not use legacy filesystem containers.
- The kind cluster, isolated Compose project, GCS test bucket, HMAC key, and test service account were removed after verification.
