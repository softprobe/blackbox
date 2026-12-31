"""Wire examples for the memory ingress. Fixtures contain synthetic data only."""

import json
import unittest

from opentelemetry.proto.collector.logs.v1.logs_service_pb2 import (
    ExportLogsServiceRequest,
    ExportLogsServiceResponse,
)
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
    ExportTraceServiceRequest,
    ExportTraceServiceResponse,
)

from blackbox_memory.otlp import accepted, decode, decode_batch

JSON = "application/json; charset=utf-8"
PROTO = "application/x-protobuf"
TRACE = "AB" * 16
SPAN = "cd" * 8


def attr(key, value):
    return {
        "key": key,
        "value": {"stringValue": value} if isinstance(value, str) else value,
    }


def logs(*records, resource=()):
    return json.dumps(
        {
            "resourceLogs": [
                {
                    "resource": {"attributes": list(resource)},
                    "scopeLogs": [{"logRecords": records}],
                }
            ]
        }
    ).encode()


class Records(unittest.TestCase):
    def test_structured_log_and_unmarked_prompt(self):
        record = {
            "eventName": "message.accepted",
            "timeUnixNano": "1730000000000000123",
            "traceId": TRACE,
            "spanId": SPAN,
            "attributes": [
                attr("sp.event.id", "e1"),
                attr("user.id", "person"),
                attr("gen_ai.conversation.id", "s1"),
                attr("sp.task.id", "trip-42"),
                attr("sp.event.sequence", {"intValue": "1"}),
                attr("sp.schema", "chat.message@1"),
                attr("workspace", "untrusted"),
                attr(
                    "facts",
                    {
                        "kvlistValue": {
                            "values": [
                                attr("departure_airport", "SEA"),
                                attr("confirmed", {"boolValue": False}),
                            ]
                        }
                    },
                ),
            ],
            "body": {
                "kvlistValue": {
                    "values": [
                        attr("role", "user"),
                        attr("content", "Use SEA. ✈"),
                        attr(
                            "parts",
                            {
                                "arrayValue": {
                                    "values": [
                                        {"bytesValue": "YWJj"},
                                        {"doubleValue": 1.5},
                                        {"intValue": "5"},
                                    ]
                                }
                            },
                        ),
                    ]
                }
            },
        }
        prompt = {"attributes": [attr("gen_ai.input.messages", "Use SEA. ✈")]}
        events, count = decode_batch("logs", logs(prompt, record, prompt), JSON)
        self.assertEqual(count, 3)
        (event,) = events
        self.assertNotIn("workspace", event)
        attrs = event.pop("attributes")
        self.assertEqual(
            event,
            {
                "event_id": "e1",
                "user_id": "person",
                "session_id": "s1",
                "event_type": "message.accepted",
                "task_id": "trip-42",
                "content": "Use SEA. ✈",
                "timestamp_ns": 1730000000000000123,
                "trace_id": TRACE.lower(),
                "span_id": SPAN,
                "signal": "log",
                "ref": "",
            },
        )
        self.assertEqual(attrs["sp.event.sequence"], 1)
        self.assertEqual(attrs["log.body"]["parts"], [{"bytesValue": "YWJj"}, 1.5, 5])
        self.assertEqual(
            attrs["facts"], {"departure_airport": "SEA", "confirmed": False}
        )
        self.assertEqual(attrs["sp.schema"], "chat.message@1")

    def test_protobuf_receipt_and_background_observation(self):
        request = ExportLogsServiceRequest()
        resource = request.resource_logs.add()
        resource.resource.attributes.add(key="enduser.id").value.string_value = "p"
        for name, event_id in [
            ("message.interrupted", "receipt"),
            ("calendar.updated", "b"),
        ]:
            record = resource.scope_logs.add().log_records.add(
                observed_time_unix_nano=123
            )
            record.attributes.add(key="sp.event.id").value.string_value = event_id
            record.attributes.add(key="sp.event.type").value.string_value = name
            if event_id == "receipt":
                record.attributes.add(
                    key="sp.event.ref"
                ).value.string_value = "generated"
                record.attributes.add(key="session.id").value.string_value = "s"
            else:
                record.body.string_value = "meeting moved"
        receipt, background = decode("logs", request.SerializeToString(), PROTO)
        self.assertEqual(receipt["ref"], "generated")
        self.assertEqual(receipt["event_type"], "message.interrupted")
        self.assertEqual(receipt["user_id"], "p")
        self.assertEqual(background["content"], "meeting moved")
        self.assertEqual(background["timestamp_ns"], 123)
        self.assertEqual(background["session_id"], "")

    def test_nested_events_inherit_context_only(self):
        request = ExportTraceServiceRequest()
        resource = request.resource_spans.add()
        resource.resource.attributes.add(key="sp.user.id").value.string_value = "p"
        resource.resource.attributes.add(
            key="sp.event.id"
        ).value.string_value = "ignored"
        spans = resource.scope_spans.add().spans
        spans.add(name="unmarked")
        span = spans.add(
            name="chat",
            start_time_unix_nano=1,
            trace_id=bytes.fromhex(TRACE),
            span_id=bytes.fromhex(SPAN),
        )
        for key, value in [
            ("ai.telemetry.metadata.sessionId", "s"),
            ("sp.task.id", "t"),
            ("sp.event.id", "g"),
            ("sp.event.type", "message.generated"),
            ("sp.event.content", "reply"),
        ]:
            span.attributes.add(key=key).value.string_value = value
        span.events.add(name="message.accepted")
        for name, identity in [("message.delivered", "d"), ("tool.finished", "f")]:
            event = span.events.add(name=name, time_unix_nano=2)
            event.attributes.add(key="sp.event.id").value.string_value = identity
            if identity == "d":
                event.attributes.add(key="sp.event.ref").value.string_value = "g"
        records, count = decode_batch("traces", request.SerializeToString(), PROTO)
        self.assertEqual(count, 2)
        self.assertEqual([r["event_id"] for r in records], ["g", "d", "f"])
        generated, receipt, _ = records
        self.assertEqual(generated["signal"], "span")
        self.assertEqual(generated["content"], "reply")
        self.assertEqual(receipt["signal"], "event")
        self.assertEqual(receipt["timestamp_ns"], 2)
        self.assertEqual(receipt["ref"], "g")
        self.assertEqual(receipt["content"], "")
        self.assertEqual(receipt["span_id"], SPAN)
        self.assertEqual(receipt["task_id"], "t")
        self.assertEqual(receipt["session_id"], "s")

    def test_json_spans_with_repeated_prompt_and_retry(self):
        def batch(trace_id):
            span = {
                "traceId": trace_id,
                "spanId": SPAN,
                "name": "model.call",
                "attributes": [
                    attr("gen_ai.input.messages", "replayed"),
                    attr("user.id", "p"),
                    attr("session.id", "s"),
                ],
            }
            message = {
                "name": "message.accepted",
                "attributes": [
                    attr("sp.event.id", "stable"),
                    attr("sp.event.content", "new"),
                ],
            }
            return json.dumps(
                {
                    "resourceSpans": [
                        {
                            "scopeSpans": [
                                {
                                    "spans": [
                                        span,
                                        dict(span, events=[message]),
                                        span,
                                    ]
                                }
                            ]
                        }
                    ]
                }
            ).encode()

        (first,) = decode("traces", batch(TRACE), JSON)
        (retry,) = decode("traces", batch("12" * 16), JSON)
        self.assertEqual(first["event_id"], retry["event_id"])
        self.assertNotEqual(first["trace_id"], retry["trace_id"])
        self.assertEqual(first["content"], "new")
        self.assertNotIn("gen_ai.input.messages", first["attributes"])

    def test_nested_actor_and_session_use_nearest_scope_across_aliases(self):
        wire = {
            "resourceSpans": [
                {
                    "resource": {
                        "attributes": [
                            attr("sp.user.id", "resource-actor"),
                            attr("sp.session.id", "resource-session"),
                        ]
                    },
                    "scopeSpans": [
                        {
                            "spans": [
                                {
                                    "attributes": [
                                        attr("user.id", "p"),
                                        attr("session.id", "s"),
                                    ],
                                    "events": [
                                        {
                                            "name": "message.accepted",
                                            "attributes": [
                                                attr("sp.event.id", "e"),
                                                attr("sp.event.content", "test"),
                                            ],
                                        }
                                    ],
                                }
                            ]
                        }
                    ],
                }
            ]
        }
        (event,) = decode("traces", json.dumps(wire).encode(), JSON)
        self.assertEqual((event["user_id"], event["session_id"]), ("p", "s"))

    def test_invalid_marked_record_rejects_whole_batch(self):
        marker = attr("sp.event.id", "x")
        actor = attr("user.id", "person")
        session = attr("session.id", "s")
        for name, attrs in [
            ("message.accepted", [marker, actor]),
            ("message.accepted", [marker, session]),
            ("message.delivered", [marker, actor, session]),
            (
                "message.interrupted",
                [marker, actor, session, attr("sp.event.ref", "x")],
            ),
            (
                "message.accepted",
                [marker, actor, session, attr("sp.event.type", "other")],
            ),
            ("a", [marker, actor, marker]),
            ("a", [marker, attr("user.id", {"intValue": "123"})]),
            ("a", [marker, actor, attr("sp.event.sequence", {"boolValue": True})]),
            ("a", [attr("sp.event.id", " "), actor]),
            ("", [marker, actor]),
        ]:
            with self.subTest(name=name, attrs=attrs), self.assertRaises(ValueError):
                decode("logs", logs({}, {"eventName": name, "attributes": attrs}), JSON)

    def test_invalid_wire_format(self):
        for body, content_type in [
            (b"[1]", JSON),
            (b"{", JSON),
            (b"{}", "text/plain"),
            (b"\xff", PROTO),
            (b'{"resourceLogs": {}}', JSON),
            (logs({"traceId": "bad"}), JSON),
        ]:
            with self.subTest(body=body), self.assertRaises(ValueError):
                decode("logs", body, content_type)


class Acknowledgements(unittest.TestCase):
    def test_full_acceptance(self):
        accepted("logs", b"{}", JSON, expected_count=1)
        accepted("traces", b'{"partialSuccess":{}}', JSON)
        accepted("logs", b"", PROTO)
        accepted(
            "traces",
            b'{"success":true,"ingested_count":2,"message":"ok"}',
            JSON,
            expected_count=2,
        )

    def test_rejection_or_ambiguous_response(self):
        for body in [
            b'{"partialSuccess":[]}',
            b'{"partialSuccess":""}',
            b'{"partialSuccess":null}',
            b'{"success":false}',
            b'{"partialSuccess":{"rejectedLogRecords":"1"}}',
            b'{"partialSuccess":{"errorMessage":"partial"}}',
            b'{"success":true,"ingested_count":1,"rejected_count":1}',
            b'{"success":true,"ingested_count":0}',
            b'{"error":"oops"}',
            b"",
            b"[]",
        ]:
            with self.subTest(body=body), self.assertRaises(ValueError):
                accepted("logs", body, JSON, expected_count=1)
        traces = ExportTraceServiceResponse()
        traces.partial_success.rejected_spans = 1
        logs_response = ExportLogsServiceResponse()
        logs_response.partial_success.error_message = "partial"
        for signal, response in [("traces", traces), ("logs", logs_response)]:
            with self.subTest(signal=signal), self.assertRaises(ValueError):
                accepted(signal, response.SerializeToString(), PROTO)
