# Read a demo-ota session through Iceberg

Run the published demo-ota v3.0.0 classic web and Java REST variant against a disposable Blackbox workspace backed by PostgreSQL and S3-compatible storage. Complete a search, booking, payment and ticket issuance using the [end-to-end travel guide](https://docs.softprobe.ai/en/blackbox/end-to-end-session-tracing). Keep the session ID and the UTC window shown by Blackbox. DuckDB reads the source DuckLake catalog directly. Trino uses the Iceberg REST interface over the existing DuckLake data. DuckIceLake writes catalog and manifest metadata, while both engines read the original warehouse objects.

## Connect the readers

1. Set up DuckIceLake at [4de2eab](https://github.com/KellerKev/duckicelake/tree/4de2eab21a20cbe98adb400fdb7a17338b31a2f6). Register the workspace's PostgreSQL metadata schema and S3 data prefix as one catalog with DuckIceLake's admin `POST /v1/catalogs`. Use `create_default_namespace: false` for an existing workspace. Keep a distinct metadata schema such as `ducklake_rc_fixture`. The DuckIceLake service writes Iceberg metadata next to the source files. Give its query client read-only catalog access and an S3 credential scoped to that workspace's prefix.
2. Configure [Trino 484](https://trino.io/docs/484/connector/iceberg.html) with the DuckIceLake REST catalog. The OAuth scope should match the table namespace. For this bridge revision, disable view endpoints when querying tables. Its missing-view response otherwise prevents Trino from resolving a table of the same name.

   ```properties
   connector.name=iceberg
   iceberg.catalog.type=rest
   iceberg.rest-catalog.uri=http://bridge:8181
   iceberg.rest-catalog.warehouse=blackbox
   iceberg.rest-catalog.security=OAUTH2
   iceberg.rest-catalog.oauth2.server-uri=http://bridge:8181/v1/oauth/tokens
   iceberg.rest-catalog.oauth2.scope=ns:ducklake_rc_fixture:r
   iceberg.rest-catalog.oauth2.credential=<reader-id>:<reader-secret>
   iceberg.rest-catalog.oauth2.token-exchange-enabled=false
   iceberg.rest-catalog.view-endpoints-enabled=false
   iceberg.rest-catalog.metrics-reporting-enabled=false
   fs.s3.enabled=true
   s3.endpoint=http://warehouse:9000
   s3.region=us-east-1
   s3.path-style-access=true
   s3.aws-access-key=<workspace-readonly-key>
   s3.aws-secret-key=<workspace-readonly-secret>
   ```

3. For this Trino 484 read, leave the pinned bridge at its default metadata format. The example reads scalar span columns and HTTP payload text. Trino rejected the bridge's v3 metadata because it lacked `next-row-id`. Set the Iceberg table property `schema.name-mapping.default` with a bridge admin token. This lets Trino resolve columns in Blackbox's direct-ingest Parquet files that do not carry field IDs. The following example builds the mapping from the table's current field IDs. Keep it in sync with schema changes.

   ```bash
   table="$BRIDGE_URL/v1/blackbox/namespaces/ducklake_rc_fixture/tables/traces"
   mapping="$(curl -fsS -H "Authorization: Bearer $BRIDGE_ADMIN_TOKEN" "$table" |
     jq -c '.metadata | ."current-schema-id" as $id |
       .schemas[] | select(."schema-id" == $id) |
       [.fields[] | {"field-id": .id, names: [.name]}]')"
   jq -n --arg mapping "$mapping" '{requirements: [], updates: [{
     action: "set-properties", updates: {"schema.name-mapping.default": $mapping}
   }]}' | curl -fsS -X POST -H "Authorization: Bearer $BRIDGE_ADMIN_TOKEN" \
     -H 'Content-Type: application/json' --data-binary @- "$table" > /dev/null
   ```
 [Iceberg column projection](https://iceberg.apache.org/spec/#column-projection)
4. Create a local DuckDB SQL setup file that loads the PostgreSQL, HTTP and DuckLake extensions, configures read-only object storage access, and attaches the source as `blackbox`. Use the DuckLake extension matching your Blackbox build and a read-only role on the metadata schema.

   ```sql
   LOAD postgres;
   LOAD httpfs;
   LOAD '/path/to/ducklake.duckdb_extension';
   -- Set up the scoped S3 credential for the workspace here.
   ATTACH 'ducklake:postgres:<read-only PostgreSQL connection string>'
     AS blackbox (METADATA_SCHEMA 'ducklake_rc_fixture', READ_ONLY);
   ```

## Compare the captured session

With the Trino REST query endpoint available locally, run this from the Blackbox checkout. Replace the example session and window with the ones from your run.

```sh
uv run --no-project --with 'duckdb==2.0.1' --with httpx \
  python examples/iceberg/verify.py \
  --trino-url http://127.0.0.1:8080 --trino-user reader \
  --schema ducklake_rc_fixture --duckdb-setup /path/to/duckdb-read.sql \
  --session-id 12345678-1234-1234-1234-123456789abc \
  --from 2026-12-12T06:12:36Z --to 2026-12-12T06:12:49Z
```

The script uses the DuckLake snapshot reported by the bridge. Pass UTC timestamps with an explicit offset. The start is inclusive and the end is exclusive, with up to nine fractional digits. It compares ordered trace IDs, span IDs, exact nanosecond timestamps, HTTP statuses and captured HTTP bodies. For each span, Trino's `"$path"` must match the original source file returned by DuckDB at that snapshot.

DuckLake can store small inserts and deletes in PostgreSQL until maintenance flushes them. Compare after the source rows have reached Parquet and the bridge has published the resulting snapshot. Keep the source snapshot available until both reads finish. In the reference test, an inlined insert stayed invisible in Iceberg after a flush. A later Parquet-producing commit made the flushed rows visible. A position delete remained visible until DuckLake rewrote the affected file and the bridge published that snapshot. The pinned bridge can lose the published table when snapshot expiration leaves only a flush or compaction snapshot. Use the direct DuckLake query in DuckDB when the bridge cannot publish the expected snapshot.

The pinned bridge version serializes nanosecond timestamp bounds as microseconds. A Trino timestamp predicate can prune files containing matching rows. The verifier queries Trino by session ID and applies the UTC window to the returned projection. DuckDB applies the same window in its source query. [Iceberg timestamp bound encoding](https://iceberg.apache.org/spec/#binary-single-value-serialization)
