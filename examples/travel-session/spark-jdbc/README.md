# Query a Travel OTA session from Spark through DuckDB JDBC

Complete a [demo-ota v3.0.0 booking](https://docs.softprobe.ai/en/blackbox/end-to-end-session-tracing) in Blackbox. Record the session ID, workspace ID and UTC bounds from Explorer. This example reads the existing PostgreSQL/S3 DuckLake warehouse. Spark issues a bounded JDBC query and DuckDB applies the DuckLake snapshot and reads its original Parquet files. The example runs locally in Spark, with both clients using the same read-only warehouse configuration.

Install Java 17 or 21 and Python 3.11 or later. Run these commands in an activated virtual environment.

```sh
python -m pip install 'duckdb==2.0.1' 'pyspark==4.1.4'
```

Set `DUCKLAKE_INIT_SQL` to the path of a private initialization file. Use a PostgreSQL reader for the DuckLake metadata schema and an S3 credential with read access to the workspace's data prefix. Protect the file with `chmod 600 "$DUCKLAKE_INIT_SQL"`.

Write the following into the initialization file and fill in your reader settings. Use `main` for the DuckLake table schema if your deployment uses the default. The PostgreSQL metadata schema and the DuckLake table schema are separate settings.

```sql
INSTALL postgres;
INSTALL httpfs;
INSTALL ducklake;
LOAD postgres;
LOAD httpfs;
LOAD ducklake;
CREATE SECRET warehouse (
    TYPE S3, PROVIDER credential_chain, REGION 'us-east-1',
    SCOPE 's3://your-bucket/your-workspace/'
);
ATTACH 'ducklake:postgres:<read-only PostgreSQL connection string>' AS blackbox
    (METADATA_SCHEMA 'your_postgres_schema', READ_ONLY);
```

Use your platform's AWS credential chain. For an S3-compatible service, configure the read-only secret for that service in the same initialization file. The JDBC URL carries only the path to the file. [DuckDB JDBC connection initialization](https://duckdb.org/docs/2.0/clients/java/connecting) · [DuckDB S3 authentication](https://duckdb.org/docs/2.0/core_extensions/httpfs/s3api)

Set `SNAPSHOT_ID` to a committed source snapshot that contains the session after the storage buffer has flushed it to Parquet. To get the current snapshot, run `SELECT * FROM ducklake_current_snapshot('blackbox');` on the attached read-only catalog.

```sh
spark-submit --master 'local[2]' \
  --packages org.duckdb:duckdb_jdbc:2.0.1.0 \
  examples/travel-session/spark-jdbc/verify_session.py \
  --init-sql "$DUCKLAKE_INIT_SQL" --schema "$DUCKLAKE_SCHEMA" \
  --snapshot-id "$SNAPSHOT_ID" --workspace-id "$WORKSPACE_ID" \
  --session-id "$SESSION_ID" --from "$FROM_UTC" --to "$TO_UTC"
```

Use UTC bounds ending in `Z`. The window includes its start and excludes its end. The verifier compares Spark's result with a direct DuckDB query pinned to the same source snapshot. It checks ordered IDs, parentage, REST paths, statuses, payloads, and exact integer nanosecond timestamps. It also checks the original S3 path for each span against the files selected by DuckLake at that snapshot. The output contains counts and file paths. Captured bodies remain in memory, and the example creates no dataset, table, or export.
