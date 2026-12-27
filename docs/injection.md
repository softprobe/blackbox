# Live Arex injection in Blackbox

## Hosted workspaces

Run `blackbox serve --roles api` with the existing gateway in
`AUTH_MODE=supabase` and an Arex PostgreSQL database (`AREX_DATABASE_URL`).
Expose the unified listener through HTTPS and WSS. The driver uses its workspace
member or owner bearer token. The Java test deployment uses its own authenticated
agent identity with the ingestion capability. Keep that identity separate from
agents used for signed recorded replay. The current driver cannot sign recorded
requests. Only these dedicated test identities receive the live service
configuration. A session ID, service name or request header cannot switch a
recording agent into that configuration.

Provision a row in the Arex schema's `injection_catalog` table as an operator.
Set `workspace_id` to the gateway workspace UUID. The JSON `payload` has two keys.

- `catalog` holds the same operation catalog as the local example below.
- `agents` maps each entry service name to a distinct authenticated agent ID,
  for example `{"shop":"144baf38-c22c-40bb-939c-625520d4e200"}`. Include the
  entry services of any trusted hops. The local credential names do not grant
  access on this listener.

Give no driver or agent write access to this row. The server reads it on
first use and holds each workspace's catalog, heartbeats and sessions in
memory. Restart the process after changing it. Until a distributed owner
registry is available, route a workspace to one process. A driver receives
requests only from its own workspace for the sessions it registered. Missing
catalogs and unrecognized agent identities cannot select a live driver.
Recorded replay keeps its normal config and dependency lookup path.

## Local workspace

Use one isolated loopback workspace per test deployment. The existing
`blackbox up` command loads `injection.json` from its data directory at
startup. Without that file, recording and replay need no driver credentials.
Hosted workspaces do not load this file.

1. Set distinct random `SP_TOKEN` and `SP_INGESTION_KEY` values of at least
   32 printable non-space ASCII characters in the Blackbox process. Give the
   former to the driver and the latter to the Java agent. Keep both out of
   browser requests, logs and the catalog.
2. Put an operator-owned catalog like this one under the data directory.
   Use the entry origin as seen by the test driver and the service base URLs
   as seen by the instrumented application.

   ```json
   {
     "tenant": "local",
     "app": "shop",
     "build": "test",
     "entryService": "shop",
     "origin": "http://127.0.0.1:8080",
     "services": {"payment": "http://127.0.0.1:8082"},
     "operations": [{
       "operation": "charge", "entry": "/checkout",
       "service": "payment", "path": "/authorize",
       "client": "resttemplate", "fields": ["amount", "order.id"]
     }]
   }
   ```

3. Start `blackbox up --data-dir ./test-workspace` and set `SP_API_URL`
   to its primary listener URL in the Java application and driver. Use
   `SP_APP_ID=shop` for the example. The agent advertises its available
   clients every ten seconds. The driver needs a heartbeat within 30 seconds.
4. Discover available operations at `GET /api/inject/v1/inspect` with the
   driver bearer token. Register a session per test attempt through
   `@softprobe/injection`. The SDK owns the WebSocket, root IDs and receipts.
   Use a driver and agent supporting version 1 with `SEAL.payload.replayIds`.

An entry tagged with replay mode, a fresh 32-digit hexadecimal replay ID and
`sp.session.id` baggage can reach the registered owner. A probe of a
registered dependency selects its operation without invoking the driver.
Only approved scalar fields may reach a callback. The driver can return
JSON, exact response bytes, a read timeout or a blocked call. A missing
decision fails the call. The relay checks native receipts and entry completion
against each dispatched root before reporting a complete run. Disconnect,
close or lease expiry revokes the owner. Recorded replay stays independent
of the live relay.

For a trusted internal hop, add a `trustedHops` array with objects containing
`entryService`, `origin`, `method`, `path` and `credential`. The last field
names a distinct environment variable such as `SP_STOCK_KEY` whose value is
the child agent's ingestion key. Child entries propagate context and report
completion. They cannot register or select injection targets.
