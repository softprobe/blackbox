# Dispatch recorded replay from Blackbox

## In-process delivery

A Java replay host advertises its available drivers in `mqReplayDrivers` on
`/api/config/agent/agentStatus`. For an `agent://`, `mq://` or `inproc://`
target the scheduler binds the recording and the replay ID before it offers
a command. A named host must match exactly. A wildcard accepts one compatible
host in the same workspace and application. A plan with no available host
records an error.

The agent receives `X-Sp-Mq-Replay-Pending: 1` on its heartbeat, including
a 304 response. It claims commands through `POST /api/replay/mq/poll`.
The recording supplies the queue name and message for MQ or the category,
operation, request type and attributes for an entry replayer. Both receive
the same replay headers as an HTTP request.

Only the host that claimed a command can acknowledge it through
`POST /api/replay/mq/ack`. A positive delivery requires both the delivered
flag and an outcome starting with `delivered:`. A refusal, timeout or missing
host fails the item and plan. A delivery receipt records the actual outcome.
It cannot establish HTTP response equality. Do not generate a synthetic
HTTP response or a matching comparison from an acknowledgment.

The waiting scheduler and pending commands share one serving process, like
the replay bindings. Keep agent and scheduler traffic on this process.
A restart drops pending commands. It cannot produce a successful delivery.

Configuration, heartbeat, poll and acknowledgment accept the existing
dedicated recording credential. For separate replay hosts, issue distinct
recording identities. A shared bearer token identifies one principal.
The server matches the authenticated principal and the host that claimed
the command. An observation-only ingestion key cannot read replay payloads.

## Java contract verification

Use a disposable `blackbox serve --roles api` with local authentication
and isolated PostgreSQL and DuckLake storage. Set `SP_INGESTION_KEY` to
its dedicated recording bearer token. Set `CLASSPATH` to the unshaded
`sp-instrumentation-foundation` test classpath built from the Java agent
checkout, including its compiled main classes. With JDK 21 run

```sh
classes="$(mktemp -d)"
javac -proc:none -cp "$CLASSPATH" -d "$classes" tests/arex/ReplayAgent.java
java -cp "$classes:$CLASSPATH" io.softprobe.foundation.services.ReplayAgent "$BLACKBOX_URL"
```

The fixture uses the Java agent's driver registry, polling service,
command parser and acknowledgment logic. It checks that a registered
consumer receives the original queue, trace, segment and message exactly
once. The scheduler and tenant isolation tests run under `make test-arex`.

## Signed recorded replay

Persisted Arex owns one managed P-256 signing key per workspace. The first key
request creates it in PostgreSQL. Grant access to the private key table and
database backups only to the trusted service operator. Keep independent
environments in separate databases. The workspace UUID is the Java agent's
`sp.replay.sig.envId`.

The agent loads `sp.replay.sig.mode=enforce` and public keys from `extendField`
on `POST /api/config/agent/load`. The same public key is available from
`GET /api/config/agent/replay-sig/jwks`. The server strips captured and
caller-supplied signature headers before signing recorded requests. The
agent verifies `X-SP-Replay-Sig` over the replay ID, recorded trace ID,
mode, environment, application and expiry. Signatures expire after 30 minutes.

Offline YAML execution has no persistent key store or agent configuration
service. A separately provisioned live injection deployment keeps its
session protocol. Request headers cannot change a recording agent's
verification mode.
