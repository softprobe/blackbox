#!/usr/bin/env python3
"""Export one captured Travel OTA session from a local DuckLake catalog."""

import argparse
import json
from datetime import datetime, timezone
from pathlib import Path

import duckdb


SESSION_QUERY = """
    SELECT workspace_id, session_id, trace_id, span_id, parent_span_id,
           service_name, span_kind, epoch_ns(timestamp) AS start_ns,
           http_request_method, http_request_path, http_response_status_code,
           http_request_body, http_response_body,
           CAST(to_json(attributes) AS VARCHAR) AS attributes_json
    FROM blackbox.main.traces AT (VERSION => ?)
    WHERE workspace_id = ?
      AND session_id = ?
      AND timestamp >= CAST(? AS TIMESTAMP_NS)
      AND timestamp < CAST(? AS TIMESTAMP_NS)
    ORDER BY timestamp, trace_id, span_id
"""


def utc_timestamp(value: str) -> str:
    if not value.endswith("Z"):
        raise argparse.ArgumentTypeError("use a UTC timestamp ending in Z")
    return value


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--catalog", required=True, type=Path, help="Blackbox catalog.sqlite")
    parser.add_argument("--data-path", type=Path, help="warehouse path when its mount differs from the catalog")
    parser.add_argument("--workspace-id", required=True, help="workspace that recorded the session")
    parser.add_argument("--session-id", required=True, help="session ID shown in Explorer")
    parser.add_argument("--from", dest="start", required=True, type=utc_timestamp)
    parser.add_argument("--to", dest="end", required=True, type=utc_timestamp)
    parser.add_argument("--snapshot-id", type=int, help="defaults to the latest committed snapshot")
    parser.add_argument("--output", required=True, type=Path, help="new export directory")
    args = parser.parse_args()

    try:
        catalog = "ducklake:sqlite:" + str(args.catalog.resolve(strict=True))
        literal = "'" + catalog.replace("'", "''") + "'"
        attach_options = "READ_ONLY"
        if args.data_path is not None:
            data_path = str(args.data_path.resolve(strict=True)).replace("'", "''")
            attach_options += f", DATA_PATH '{data_path}', OVERRIDE_DATA_PATH true"
        with duckdb.connect() as con:
            con.execute("INSTALL ducklake; INSTALL sqlite; LOAD ducklake; LOAD sqlite;")
            con.execute(f"ATTACH {literal} AS blackbox ({attach_options})")
            window_is_ordered = con.execute(
                "SELECT CAST(? AS TIMESTAMP_NS) < CAST(? AS TIMESTAMP_NS)",
                [args.start, args.end],
            ).fetchall()[0][0]
            if not window_is_ordered:
                parser.error("--from must precede --to")

            snapshot_id = args.snapshot_id
            if snapshot_id is None:
                snapshot_id = con.execute(
                    "SELECT max(snapshot_id) FROM ducklake_snapshots('blackbox')"
                ).fetchall()[0][0]
            rows = con.sql(
                SESSION_QUERY,
                params=[snapshot_id, args.workspace_id, args.session_id, args.start, args.end],
            )
            count = rows.count("*").fetchall()[0][0]
            if not count:
                parser.error("no spans matched the workspace, session, UTC window and snapshot")

            args.output.mkdir(mode=0o700)
            parquet = args.output / "travel-session.parquet"
            metadata = args.output / "snapshot.json"
            try:
                rows.write_parquet(str(parquet))
                manifest = {
                    "workspace_id": args.workspace_id,
                    "session_id": args.session_id,
                    "from_utc": args.start,
                    "to_utc": args.end,
                    "snapshot_id": snapshot_id,
                    "exported_at_utc": datetime.now(timezone.utc).isoformat(),
                    "span_count": count,
                }
                metadata.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
            except (OSError, duckdb.Error):
                parquet.unlink(missing_ok=True)
                metadata.unlink(missing_ok=True)
                args.output.rmdir()
                raise
    except (OSError, duckdb.Error) as exc:
        parser.error(str(exc))

    print(json.dumps(manifest))


if __name__ == "__main__":
    main()
