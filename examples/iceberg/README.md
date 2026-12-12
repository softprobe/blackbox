# Read a demo-ota session through Iceberg

Run the published demo-ota v3.0.0 classic web and Java REST variant against a disposable Blackbox workspace backed by PostgreSQL and S3-compatible storage. Complete a search, booking, payment and ticket issuance using the [end-to-end travel guide](https://docs.softprobe.ai/en/blackbox/end-to-end-session-tracing). Keep the session ID and the UTC window shown by Blackbox. DuckDB reads the source DuckLake catalog directly. Trino uses the Iceberg REST interface over the existing DuckLake data. DuckIceLake writes catalog and manifest metadata, while both engines read the original warehouse objects.

## Connect the readers

1. Set up DuckIceLake at [4de2eab](https://github.com/KellerKev/duckicelake/tree/4de2eab21a20cbe98adb400fdb7a17338b31a2f6). Register the workspace's PostgreSQL metadata schema and S3 data prefix as one catalog with DuckIceLake's admin `POST /v1/catalogs`. Use `create_default_namespace: false` for an existing workspace. Keep a distinct metadata schema such as `ducklake_rc_fixture`. Apply the [pinned compatibility patch](duckicelake.patch) to that checkout with `git apply /path/to/blackbox/examples/iceberg/duckicelake.patch` before installation. The DuckIceLake service writes Iceberg metadata next to the source files. Give its query client read-only catalog access and an S3 credential scoped to that workspace's prefix.
2. Configure [Trino 484](https://trino.io/docs/484/connector/iceberg.html) with the DuckIceLake REST catalog. The OAuth scope should match the table namespace.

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
   iceberg.rest-catalog.metrics-reporting-enabled=false
   fs.s3.enabled=true
   s3.endpoint=http://warehouse:9000
   s3.region=us-east-1
   s3.path-style-access=true
   s3.aws-access-key=<workspace-readonly-key>
   s3.aws-secret-key=<workspace-readonly-secret>
   ```

3. For this Trino 484 read, leave the pinned bridge at its default metadata format. The example reads scalar span columns and HTTP payload text. Trino rejected the bridge's v3 metadata because it lacked `next-row-id`. Set the Iceberg table property `schema.name-mapping.default` with a bridge admin token. The name mapping resolves columns in Blackbox direct-ingest Parquet files without field IDs. The following example builds the mapping from the table's current field IDs. Keep it in sync with schema changes.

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

The script uses the DuckLake snapshot reported by the bridge. Use `--snapshot-id` to compare a retained snapshot that the bridge published. Pass UTC timestamps with an explicit offset. Both engines apply a typed timestamp predicate with an inclusive start and an exclusive end, with up to nine fractional digits. The script compares ordered trace IDs, span IDs, exact nanosecond timestamps, HTTP statuses and captured HTTP bodies. For each span, Trino's `"$path"` must match the original source file returned by DuckDB at that snapshot.

Use this example with Parquet-backed snapshots and Iceberg format v2. DuckLake can store small inserts and deletes in PostgreSQL until maintenance flushes them. Flush inlined changes before running the Iceberg read. The patch publishes the sort direction and null ordering of a sorted DuckLake table using Iceberg's expected values. The bridge returns HTTP 503 when the latest table snapshot needs row-level DuckLake visibility. Use DuckDB with the source catalog to query inlined rows and historical snapshots that need row-level visibility. Keep the selected source snapshot available until both reads finish.

## Read scalar session data with Presto

Presto 0.300 reads the session, span IDs, HTTP statuses and bodies when the Iceberg REST catalog exposes the scalar schema. Use the existing unpartitioned Iceberg v2 metadata from the same DuckLake snapshot. The local REST projection inherits its manifests and references to the original files. Use DuckDB or Trino for nanosecond timestamp filters.

Start the read-only catalog on the host where Presto runs. Give it read access to the existing S3 metadata. Copy the loopback URL the command prints into the Presto catalog configuration.

```sh
uv run --no-project --with 'duckdb==2.0.1' --with boto3 --with httpx \
  python examples/iceberg/verify-presto.py serve \
  --schema ducklake_rc_fixture --snapshot-id 57 \
  --metadata-uri s3://warehouse/traces/metadata/unpartitioned/v1.metadata.json
```

For S3-compatible storage pass `--s3-endpoint` to the catalog. Configure `iceberg.rest.uri` in Presto with the printed URL and give the Presto server read access to the Iceberg manifests and DuckLake data paths. For S3-compatible storage configure `hive.s3.endpoint` and `hive.s3.path-style-access` in the [Presto Iceberg connector](https://prestodb.github.io/docs/current/connector/iceberg.html#rest-catalog).

Run the verification against the Presto server and the direct DuckDB setup from step 4.

```sh
uv run --no-project --with 'duckdb==2.0.1' --with boto3 --with httpx \
  python examples/iceberg/verify-presto.py verify \
  --presto-url http://127.0.0.1:8080 --presto-user reader \
  --schema ducklake_rc_fixture --snapshot-id 57 \
  --session-id 12345678-1234-1234-1234-123456789abc \
  --duckdb-setup /path/to/duckdb-read.sql
```

The verifier checks the snapshot ID, compares the ordered spans and HTTP fields, and matches Presto's `"$path"` on every row with the source file DuckDB returned. The Travel OTA session at snapshot 57 matched 71 spans, 14 HTTP body pairs and two original Parquet paths.

## Read scalar session data with Impala

Impala 4.5.3 can query the scalar span and HTTP body columns through an external HadoopTables entry. Use an isolated Impala and Hive Metastore setup with Hadoop S3 access to the existing unpartitioned Iceberg v2 snapshot. Configure `--iceberg_allow_datafiles_in_table_location_only=false` on the Impala coordinator and catalog service so they can follow the original data paths from the separate metadata root. Use read-only storage access for the verifier and daemons.

Create a local metadata overlay with the existing Iceberg field IDs and manifest locations. Mount the generated directory read-only as `/tmp/impala-traces` in the coordinator, catalog service, and Hive Metastore. The overlay leaves the Parquet data and Iceberg manifests at their original locations.

```sh
metadata_root=$(mktemp -d)
uv run --no-project --with boto3 --with 'duckdb==2.0.1' --with 'impyla==0.23.0' --with httpx \
  python examples/iceberg/verify-impala.py project \
  --metadata-uri s3://warehouse/traces/metadata/unpartitioned/v1.metadata.json \
  --metadata-root "$metadata_root" --snapshot-id 57
```

Add `--s3-endpoint` for an S3-compatible service. Register the projected metadata in the isolated metastore using Impala SQL.

```sql
CREATE EXTERNAL TABLE default.scalar_traces
STORED AS ICEBERG
LOCATION 'file:///tmp/impala-traces'
TBLPROPERTIES ('iceberg.catalog' = 'hadoop.tables', 'external.table.purge' = 'false');
```

Run the verifier from the Blackbox repository. It connects to the local HiveServer2 endpoint and compares the pinned Impala query and exact snapshot data paths to a read-only DuckDB attachment of the source.

```sh
uv run --no-project --with boto3 --with 'duckdb==2.0.1' --with 'impyla==0.23.0' --with httpx \
  python examples/iceberg/verify-impala.py verify \
  --impala-database default --impala-table scalar_traces \
  --schema ducklake_rc_fixture --snapshot-id 57 --session-id 12345678-1234-1234-1234-123456789abc \
  --duckdb-setup /path/to/duckdb-read.sql
```

The verifier covers trace and span IDs, services, HTTP paths and statuses, and request and response body text. Use a reader with full-schema support for `timestamp_ns` and VARIANT fields. [Impala Iceberg setup](https://impala.apache.org/docs/build/html/topics/impala_iceberg.html)

## Read session payloads with StarRocks

StarRocks 4.2.0 reads the scalar span and HTTP payload columns when the Iceberg catalog omits the demo table's time partition transforms. The engine cannot select or filter the `timestamp_ns` column. Use the direct DuckLake query for nanosecond time filters.

Start a separate DuckIceLake reader with the pinned compatibility patch from step 1 and the [StarRocks patch](duckicelake-starrocks.patch). Apply the second patch with `git apply /path/to/blackbox/examples/iceberg/duckicelake-starrocks.patch`. The reader writes its Iceberg metadata under `metadata/unpartitioned/` and uses the existing DuckLake snapshot and Parquet paths. Give the service write access to its metadata prefix and the client read access to both that prefix and the original DuckLake files. Configure the name mapping as in step 3 and use a read-only namespace scope in the [StarRocks connection example](https://docs.softprobe.ai/en/blackbox/query/starrocks).

Compare the Parquet-backed snapshot shown by the StarRocks Iceberg metadata with direct DuckLake. Use the DuckDB setup file from step 4 and the session ID from your run.

```sh
uv run --no-project --with 'duckdb==2.0.1' --with httpx --with pymysql \
  python examples/iceberg/verify-starrocks.py \
  --starrocks-host 127.0.0.1 --starrocks-port 9030 --starrocks-user reader \
  --iceberg-catalog blackbox_iceberg --schema ducklake_rc_fixture \
  --duckdb-setup /path/to/duckdb-read.sql --snapshot-id 57 \
  --session-id 12345678-1234-1234-1234-123456789abc
```

The verifier pins both queries to the same snapshot and compares span IDs, services, HTTP paths, statuses, bodies and the original Parquet path for each span. The StarRocks reader relies on column and file statistics in place of the partition transforms.

## Read scalar session data with native Spark

Spark 4.1.4 with Iceberg 1.12.0 reads the scalar span and HTTP body columns from the same unpartitioned Iceberg snapshot used for StarRocks. The verifier presents a read-only scalar schema to Spark on loopback and uses the Parquet row reader. Spark follows the existing manifest and original warehouse paths. The vectorized reader fails on the original files' shredded `VARIANT` columns even when they are omitted from the projected schema.

Use the existing unpartitioned metadata JSON in S3 and the matching direct DuckDB setup. Give the Spark process read-only access to that metadata, its manifests and the original files. Download the `iceberg-spark-runtime-4.1_2.13-1.12.0.jar` and `iceberg-aws-bundle-1.12.0.jar` matching the verified versions.

```sh
uv run --no-project --with 'pyspark==4.1.4' --with 'duckdb==2.0.1' --with boto3 --with httpx \
  python examples/iceberg/verify-spark.py \
  --schema ducklake_rc_fixture --snapshot-id 57 --session-id 12345678-1234-1234-1234-123456789abc \
  --metadata-uri s3://warehouse/traces/metadata/unpartitioned/v1.metadata.json \
  --duckdb-setup /path/to/duckdb-read.sql \
  --jars /path/to/iceberg-spark-runtime-4.1_2.13-1.12.0.jar,/path/to/iceberg-aws-bundle-1.12.0.jar
```

For S3-compatible storage add `--s3-endpoint` with the warehouse endpoint. The test compares ordered span IDs, HTTP bodies and each row's original Parquet path. Use the [Spark JDBC example](../travel-session/spark-jdbc/README.md) for nanosecond timestamp predicates and the full Blackbox schema.

## Read scalar session data with Hive

Hive 4.2.1 can query the scalar schema over the original files when Parquet Java 1.18.2 precedes the Parquet classes bundled inside Hive. The full Blackbox schema requires a reader that supports `timestamp_ns`. Use DuckDB or Trino for typed nanosecond time filters.

Write the scalar HadoopTables metadata to a local table root that Hive can read. The overlay points to the original manifests and files.

```sh
uv run --no-project --with 'duckdb==2.0.1' --with boto3 --with httpx \
  python examples/iceberg/verify-hive.py project --snapshot-id 57 \
  --metadata-uri s3://warehouse/traces/metadata/unpartitioned/v1.metadata.json \
  --metadata-root /path/to/hive-traces
```

For S3-compatible storage add `--s3-endpoint`. Configure read-only access to the original metadata and data from Hive and to the selected metadata object from the projector.

With the Apache Hive 4.2.1 image, mount the emitted table root read-only. Download `parquet-hadoop-bundle-1.18.2.jar` from [Apache Parquet on Maven Central](https://repo.maven.apache.org/maven2/org/apache/parquet/parquet-hadoop-bundle/1.18.2/). Its verified SHA-256 is `d2dd293c2d13f66db0d04313860190ab74801571f0ca300d12fa14ffbcb960be`. Mount the JAR at `/opt/hive/lib/00-parquet-hadoop-bundle-1.18.2.jar` so Hive loads it first. For S3A in this image enable the bundled Hadoop AWS tools.

```sh
docker run --rm --detach --name hive-scalar -p 127.0.0.1::10000 \
  --env SERVICE_NAME=hiveserver2 --env HADOOP_OPTIONAL_TOOLS=hadoop-aws \
  --env HADOOP_CLASSPATH=/opt/hadoop/share/hadoop/tools/lib/hadoop-aws-3.4.1.jar:/opt/hadoop/share/hadoop/tools/lib/bundle-2.24.6.jar \
  --mount type=bind,source=/path/to/parquet-hadoop-bundle-1.18.2.jar,target=/opt/hive/lib/00-parquet-hadoop-bundle-1.18.2.jar,readonly \
  --mount type=bind,source=/path/to/hive-traces,target=/tmp/hive-traces,readonly \
  --mount type=bind,source=/path/to/core-site.xml,target=/opt/hive/conf/core-site.xml,readonly \
  --mount type=bind,source=/path/to/core-site.xml,target=/opt/hadoop/etc/hadoop/core-site.xml,readonly \
  apache/hive:4.2.1@sha256:b19bb5bd01f233a3f99d941ebf08acaff68c55911dd5fa42ea03928e51860b91
docker port hive-scalar 10000/tcp
```

Use the HiveServer2 port reported by Docker. Register the external Iceberg table with the emitted local metadata using the Hive query guide. Run the verification against Hive and the direct DuckDB catalog from step 4.

```sh
uv run --no-project --with 'duckdb==2.0.1' --with boto3 --with httpx \
  --with 'pyhive[hive_pure_sasl]==0.7.0' --with 'thrift==0.23.0' \
  python examples/iceberg/verify-hive.py verify --hive-port 10000 \
  --hive-database telemetry --hive-table traces --snapshot-id 57 --schema ducklake_rc_fixture \
  --session-id 12345678-1234-1234-1234-123456789abc \
  --duckdb-setup /path/to/duckdb-read.sql
```

The two readers matched the ordered session rows and payloads. The Hive Iceberg `files` metadata matched all six original data paths in the source snapshot, including both files that contain the session.

## Read scalar session data with DataFusion

Python DataFusion 54.0.0 and PyIceberg 0.12.0 use the pyiceberg-core 0.11.0 Iceberg table provider. The recipe loads an existing unpartitioned v2 Iceberg snapshot into a local temporary metadata document. The metadata projection keeps the original manifests and data files. Give the process read-only S3 access through the AWS credential chain and use the same DuckDB setup file from step 4.

```sh
uv run --no-project --with 'datafusion==54.0.0' --with 'pyiceberg[pyarrow]==0.12.0' \
  --with 'pyiceberg-core==0.11.0' --with 'duckdb==2.0.1' --with boto3 --with httpx \
  python examples/iceberg/verify-datafusion.py \
  --schema ducklake_rc_fixture --snapshot-id 57 --session-id 12345678-1234-1234-1234-123456789abc \
  --metadata-uri s3://warehouse/traces/metadata/unpartitioned/v1.metadata.json \
  --duckdb-setup /path/to/duckdb-read.sql
```

For S3-compatible storage add `--s3-endpoint` with the warehouse endpoint. The verifier compares ordered scalar results, including HTTP request and response strings, to direct DuckDB. It validates the Iceberg scan plan against the original snapshot file list. The provider uses the DataFusion 54 ABI. Use direct DuckDB for the full schema, nanosecond timestamp filters and unflushed DuckLake rows.

Both patches apply to the pinned revision under the [DuckIceLake MIT license](LICENSE-DUCKICELAKE).
