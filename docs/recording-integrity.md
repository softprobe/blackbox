# Arex recording and source upload integrity

The Java agent can only stop retrying a recording after its replay data is durable.
The authorized recording endpoint uses the authenticated workspace. Ordinary observation
traffic remains on the existing telemetry path.

The recording agent uses its dedicated recording credential for invalidation,
source uploads and version checks. Workspace operators
can submit the same requests. Observation-only credentials cannot change a
recording or publish source code. The recording credential grants no source
download or administration access.

## Invalidation and publication

Java CaseManager treats every successful HTTP status as delivered. Both
invalidation routes return HTTP 400 for invalid fields and HTTP 503 for
unavailable storage, preserving the application error envelope. Only a
committed invalidation can produce a successful status.

Both invalidation routes operate on workspace, application, trace and an optional segment.
An omitted segment invalidates the entire application trace. A single PostgreSQL transaction
writes a durable tombstone and removes affected entry indexes, deduplication pointers and
saved mockers. A late recording must never recreate these entries. The immutable telemetry
history in TheLake is retained under the workspace retention policy. Arex filters invalid
segments out of replay reads, including when a sibling segment survives.

Before exporting an authorized recording batch, check tombstones and the workspace
pseudonymization policy. A failed lookup must be retryable. Publish each entry's deduplication
claim, saved mocker and rolling index together after TheLake accepts the batch. Serialize
publication with invalidation and recheck the tombstone. Return HTTP 503 on storage failure.
A retry may repeat telemetry delivery. Stable record IDs and transactional upserts keep one
replay entry and prevent a failed pin from reserving the scene.

## Sensitive data

Use the existing workspace pseudonymization switch and applicable sensitive policies.
Apply field and pattern rules before recording payloads reach TheLake, the saved mocker or
the replay index. Use a persistent workspace key for deterministic pseudonyms, separate from
authentication secrets. A missing key or unusable policy must prevent enabled ingestion.
Replay artifacts have already passed through the recording policy.

The enabled path combines the default Java field and content patterns with configured
workspace and application rules. It protects JSON, wrapped JSON, Base64 bodies, query
parameters, OTLP event attributes and status messages. This covers field-name, regex
and content rules. Unsupported rule groups cause the recording request to fail. The
pseudonyms are deterministic within a workspace. Matching Java's generated values or
per-type checksum formats remains outside this contract.

The schema migration provisions a separate key for each already-enabled workspace.
The enable endpoint provisions the key for a new workspace. Disabling and re-enabling
preserves it. Back up the key table along with the control plane. A missing key while
enabled returns HTTP 503. Only the dedicated pseudonymization APIs can change the
switch. The generic configuration editor cannot replace or remove it.

## Source uploads

Accept Java agent manifests and hash-checked class and text batches. Scope upload parts
and content by workspace and application. Confirm storage only after commit. The manifest
identifies the content required for sealing. Missing material leaves an upload in progress
or incomplete when the agent finishes. A missing version or invalid batch is an error.
Keep the existing inline JSON file manifest for the Rust client.

## Verification

Run the isolated PostgreSQL integration tests for recording ingestion and source storage.
Check the stored bytes and queryable mockers, retry failed writes, invalidate a single
segment and then the trace, and repeat a late upload. Check both TheLake and PostgreSQL
for policy-protected values. Verify cross-workspace isolation and rejection of malformed
or incomplete source uploads.
