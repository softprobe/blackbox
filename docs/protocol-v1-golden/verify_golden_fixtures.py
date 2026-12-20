#!/usr/bin/env python3
"""Gate 1 validator: verifies cross-repo softprobe.telemetry.v1 constants and golden OTLP vectors."""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
constants = json.loads((ROOT / "constants.json").read_text(encoding="utf-8"))
golden = json.loads((ROOT / "golden_otlp_spans.json").read_text(encoding="utf-8"))

assert constants["protocol_schema_version"] == "softprobe.telemetry.v1"
assert constants["ingest_provenance_values"] == ["AUTHORIZED_RECORDING", "OBSERVATION"]
assert len(constants["reserved_agent_control_tags"]) == 13
assert len(set(constants["reserved_agent_control_tags"])) == 13
assert len(constants["legacy_payload_attributes"]) == 15
assert len(set(constants["legacy_payload_attributes"])) == 15
assert len(constants["http_body_aliases"]["request"]) == 4
assert len(constants["http_body_aliases"]["response"]) == 4
assert len(constants["unauthorized_target_attributes"]) == 6
assert len(constants["mocker_recording_promoted_columns"]) == 12
assert len(constants["target_decoding_states"]) == 4

b = constants["budgets"]
assert b["producer"]["per_body_max_bytes"] == 524288
assert b["producer"]["headers_max_bytes"] == 16384
assert b["receiver_normalized"]["http_event_max_bytes"] == 557056
assert b["receiver_normalized"]["http_event_max_bytes"] - (
    b["producer"]["per_body_max_bytes"] + b["producer"]["headers_max_bytes"]
) == 16384
assert b["receiver_normalized"]["span_aggregate_max_bytes"] == 1114112
assert b["receiver_normalized"]["max_mq_events"] == 64
assert b["receiver_normalized"]["max_events"] == 128

session_re = re.compile(constants["session_id_regex"])
assert session_re.match("sess+abc=123")
assert not session_re.match("bad space")
assert not session_re.match("")

assert golden["schema"] == "softprobe.telemetry.v1"
assert len(golden["cases"]) >= 6
for case in golden["cases"]:
    rs = case["otlp"]["resourceSpans"]
    assert isinstance(rs, list) and len(rs) >= 1
    for r in rs:
        for ss in r["scopeSpans"]:
            for sp in ss["spans"]:
                assert re.fullmatch(r"[0-9a-f]{32}", sp["traceId"]), case["id"]
                assert re.fullmatch(r"[0-9a-f]{16}", sp["spanId"]), case["id"]

print(f"GATE1_GOLDEN_OK: {len(golden['cases'])} cases, all canonical counts & budgets verified.")
