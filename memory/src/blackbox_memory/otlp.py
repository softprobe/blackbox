"""Extract explicit logical events from OTLP/HTTP. Workspace comes from authentication."""

import base64
import json
import math

from google.protobuf.json_format import ParseDict, ParseError
from google.protobuf.message import DecodeError
from opentelemetry.proto.collector.logs.v1.logs_service_pb2 import (
    ExportLogsServiceRequest,
    ExportLogsServiceResponse,
)
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
    ExportTraceServiceRequest,
    ExportTraceServiceResponse,
)

# Keep aliases in sync with TheLake src/models/attr_keys.rs.
_SESSIONS = (
    "sp.session.id",
    "sp_session_id",
    "session.id",
    "gen_ai.conversation.id",
    "ai.telemetry.metadata.sessionId",
    "ai.telemetry.metadata.conversationId",
    "traceloop.association.properties.session_id",
    "enduser.session.id",
)
_ACTORS = (
    "sp.user.id",
    "user.id",
    "enduser.id",
    "ai.telemetry.metadata.userId",
    "traceloop.association.properties.user_id",
)
_CONTEXT = {*_SESSIONS, *_ACTORS, "sp.task.id", "service.name"}


def _protobuf(signal, content_type):
    if signal not in ("logs", "traces"):
        raise ValueError("unsupported OTLP signal")
    media = content_type.partition(";")[0].strip().lower()
    if media in ("application/x-protobuf", "application/protobuf"):
        return True
    if media == "application/json":
        return False
    raise ValueError("unsupported OTLP content type")


def _json_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate OTLP JSON field")
        # OTLP/JSON uses hexadecimal trace and span IDs. ProtoJSON expects base64.
        if key in ("traceId", "spanId", "parentSpanId"):
            if not isinstance(value, str) or len(value) not in (
                0,
                32 if key == "traceId" else 16,
            ):
                raise ValueError("invalid OTLP ID")
            value = base64.b64encode(bytes.fromhex(value)).decode("ascii")
        result[key] = value
    return result


def _json(body):
    try:
        data = json.loads(body, object_pairs_hook=_json_object)
    except RecursionError as exc:
        raise ValueError("OTLP JSON nesting too deep") from exc
    if not isinstance(data, dict):
        raise TypeError("expected OTLP JSON object")
    return data


def accepted(
    signal: str, body: bytes, content_type: str, *, expected_count: int | None = None
) -> None:
    """Verify a successful HTTP response before appending any logical events."""
    message = (
        ExportLogsServiceResponse()
        if signal == "logs"
        else ExportTraceServiceResponse()
    )
    try:
        if _protobuf(signal, content_type):
            message.ParseFromString(body)
        else:
            data = _json(body)
            if "success" in data:
                count = data.pop("ingested_count", None)
                rejected = data.pop("rejected_count", 0)
                if (
                    data.pop("success") is not True
                    or type(count) is not int
                    or count < 0
                    or type(rejected) is not int
                    or rejected != 0
                    or (expected_count is not None and count != expected_count)
                ):
                    raise ValueError("Blackbox rejected part or all of the batch")
                data.pop("message", None)
            if any(not isinstance(value, dict) for value in data.values()):
                raise ValueError("malformed OTLP partial success")
            ParseDict(data, message)
    except (DecodeError, ParseError, TypeError, OverflowError) as exc:
        raise ValueError("invalid OTLP response") from exc
    if message.partial_success.ByteSize():
        raise ValueError("OTLP partial success")


def _value(value):
    kind = value.WhichOneof("value")
    if kind is None:
        return None
    item = getattr(value, kind)
    if kind == "kvlist_value":
        return _attributes(item.values)
    if kind == "array_value":
        return [_value(child) for child in item.values]
    if kind == "bytes_value":
        return {"bytesValue": base64.b64encode(item).decode("ascii")}
    if kind == "double_value" and not math.isfinite(item):
        raise ValueError("nonfinite event value")
    return item


def _attributes(pairs, *, context_only=False):
    result = {}
    for pair in pairs:
        if context_only and pair.key not in _CONTEXT:
            continue
        if not pair.key or pair.key in result:
            raise ValueError("missing or duplicate attribute key")
        result[pair.key] = _value(pair.value)
    return result


def _text(attrs, key):
    if key not in attrs:
        return ""
    value = attrs[key]
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"invalid {key}")
    return value


def _event(signal, record, source, resource, parent=None):
    attrs = _attributes(record.attributes)
    identity = _text(attrs, "sp.event.id")
    kind = _text(attrs, "sp.event.type")
    content = attrs.get("sp.event.content", "")
    if signal == "span":
        kind = kind or record.name
        timestamp = record.start_time_unix_nano
    else:
        native = record.event_name if signal == "log" else record.name
        if native and kind and kind != native:
            raise ValueError("conflicting native name and sp.event.type")
        kind = native or kind
        timestamp = record.time_unix_nano
    if signal == "log":
        timestamp = timestamp or record.observed_time_unix_nano
        if record.HasField("body"):
            body = _value(record.body)
            if not isinstance(body, str):
                if "log.body" in attrs:
                    raise ValueError("duplicate structured log body")
                attrs["log.body"] = body
            content = body.get("content", body) if isinstance(body, dict) else body
    if not isinstance(content, str):
        content = json.dumps(
            content, sort_keys=True, ensure_ascii=False, separators=(",", ":")
        )

    parent = parent or {}

    def lookup(keys):
        for layer in (attrs, parent, resource):
            for key in keys:
                if key in layer:
                    return _text(layer, key)
        return ""

    actor = lookup(_ACTORS)
    session = lookup(_SESSIONS)
    ref = _text(attrs, "sp.event.ref")
    if not kind.strip() or not actor:
        raise ValueError("event requires a type and user.id")
    if kind.startswith("message.") and not session:
        raise ValueError("message requires a session")
    if kind in ("message.interrupted", "message.delivered") and (
        not ref or ref == identity
    ):
        raise ValueError("receipt requires sp.event.ref to the generated item")
    if "sp.event.sequence" in attrs:
        sequence = attrs["sp.event.sequence"]
        if type(sequence) is not int or sequence < 0:
            raise ValueError("invalid sp.event.sequence")
    if timestamp > 2**63 - 1:
        raise ValueError("event timestamp out of range")
    if len(source.trace_id) not in (0, 16) or len(source.span_id) not in (0, 8):
        raise ValueError("invalid OTLP trace or span ID")
    return {
        "event_id": identity,
        "event_type": kind,
        "user_id": actor,
        "session_id": session,
        "task_id": lookup(("sp.task.id",)),
        "ref": ref,
        "content": content,
        "timestamp_ns": timestamp,
        "trace_id": source.trace_id.hex(),
        "span_id": source.span_id.hex(),
        "signal": signal,
        "attributes": resource | parent | attrs,
    }


def _marked(record):
    return any(attr.key == "sp.event.id" for attr in record.attributes)


def decode_batch(signal: str, body: bytes, content_type: str) -> tuple[list[dict], int]:
    """Return journal candidates and the count of wire records for Blackbox's receipt."""
    logs = signal == "logs"
    request = ExportLogsServiceRequest() if logs else ExportTraceServiceRequest()
    try:
        if _protobuf(signal, content_type):
            request.ParseFromString(body)
        else:
            data = _json(body)
            if data and not isinstance(
                data.get("resourceLogs" if logs else "resourceSpans"), list
            ):
                raise ValueError("invalid OTLP envelope")
            ParseDict(data, request, ignore_unknown_fields=True)
    except (DecodeError, ParseError, TypeError, OverflowError) as exc:
        raise ValueError("invalid OTLP request") from exc

    events = []
    count = 0
    for resource in request.resource_logs if logs else request.resource_spans:
        context = _attributes(resource.resource.attributes, context_only=True)
        for scope in resource.scope_logs if logs else resource.scope_spans:
            for record in scope.log_records if logs else scope.spans:
                count += 1
                if _marked(record):
                    events.append(
                        _event("log" if logs else "span", record, record, context)
                    )
                if not logs:
                    parent = None
                    for event in record.events:
                        if _marked(event):
                            if parent is None:
                                parent = _attributes(
                                    record.attributes, context_only=True
                                )
                            events.append(
                                _event("event", event, record, context, parent)
                            )
    return events, count


def decode(signal: str, body: bytes, content_type: str) -> list[dict]:
    return decode_batch(signal, body, content_type)[0]
