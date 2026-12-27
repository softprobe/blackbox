"""Storage-agnostic E2E for pseudonymization, per-app DB isolation, sensitive policies, and RBAC."""

from __future__ import annotations

import json
import time
import uuid
from urllib.parse import quote, urlencode

import requests
from api_client import SpAPI
from support import APP_ID, post_recording, unwrap_body


def test_pseudonymize_and_isolation_status_contracts(require_stack: None) -> None:
    guest_api = SpAPI()
    guest_api.login_guest()
    assert (
        guest_api.get_json("/api/config/pseudonymize/status")
        .get("responseStatusType", {})
        .get("responseCode")
        != 0
    )
    assert (
        guest_api.get_json("/api/config/isolation/status")
        .get("responseStatusType", {})
        .get("responseCode")
        != 0
    )

    admin_api = SpAPI()
    pseudo_doc = admin_api.get_json("/api/config/pseudonymize/status")
    assert pseudo_doc.get("responseStatusType", {}).get("responseCode") == 0, pseudo_doc
    assert isinstance(pseudo_doc.get("body"), dict), pseudo_doc

    iso_doc = admin_api.get_json("/api/config/isolation/status")
    assert iso_doc.get("responseStatusType", {}).get("responseCode") == 0, iso_doc
    assert isinstance(iso_doc.get("body"), dict), iso_doc


def test_app_db_binding_redacts_malformed_connection_string_payload(require_stack: None) -> None:
    api = SpAPI()
    marker = uuid.uuid4().hex
    sentinel_secret = f"mongodb://admin:{marker}@bad-host:27017"
    raw_invalid_json = f'["not-an-object", "{sentinel_secret}"]'

    resp = api.session.post(
        f"{api.base}/api/config/appDb/bind",
        headers=api._headers(),
        data=raw_invalid_json.encode("utf-8"),
        timeout=30,
    )
    assert resp.status_code < 500, resp.text
    assert marker not in resp.text, resp.text
    assert resp.json().get("responseStatusType", {}).get("responseCode") != 0, resp.json()


def test_sensitive_policy_masks_recorded_payload_on_readback(require_stack: None) -> None:
    admin_api = SpAPI()
    guest_api = SpAPI()
    guest_api.login_guest()

    list_doc = guest_api.get_json(f"/api/sensitive-policies/policies?appId={APP_ID}")
    assert list_doc.get("responseStatusType", {}).get("responseCode") == 0, list_doc
    assert isinstance(list_doc.get("body"), list), list_doc

    policy_name = f"e2e-mask-policy-{int(time.time() * 1000)}"
    secret_field = "e2eSensitiveVoucherSecret"
    raw_secret = "RAW_SECRET_VOUCHER_998877"
    trace_id = uuid.uuid4().hex
    policy_payload = {
        "apiVersion": "softprobe.ai/v1",
        "kind": "SensitivePolicy",
        "enabled": True,
        "metadata": {
            "name": policy_name,
            "description": "Temporary E2E masking policy",
            "priority": 100,
        },
        "selector": {
            "appIds": [APP_ID],
        },
        "spec": {
            "fieldNameRules": [
                {"pattern": f"(?i)^{secret_field}$", "type": "SUPPRESS"},
            ],
        },
    }

    created_policy_id = ""
    try:
        validate_doc = admin_api.post_json(
            "/api/sensitive-policies/policies/validate", policy_payload
        )
        assert validate_doc.get("responseStatusType", {}).get("responseCode") == 0, validate_doc
        assert unwrap_body(validate_doc).get("valid") is True, validate_doc

        save_doc = admin_api.post_json("/api/sensitive-policies/policies", policy_payload)
        assert save_doc.get("responseStatusType", {}).get("responseCode") == 0, save_doc
        saved = unwrap_body(save_doc)
        created_policy_id = str(saved.get("id") or "")
        assert created_policy_id, save_doc

        now_ms = int(time.time() * 1000)
        now_ns = str(now_ms * 1_000_000)
        span_raw = uuid.uuid4().bytes[:8]
        span_hex = span_raw.hex()
        resp_body_str = json.dumps(
            {
                secret_field: raw_secret,
                "publicOrderRef": "ORD-VISIBLE-42",
            }
        )
        otlp_batch = {
            "resourceSpans": [
                {
                    "resource": {
                        "attributes": [
                            {"key": "service.name", "value": {"stringValue": APP_ID}},
                        ]
                    },
                    "scopeSpans": [
                        {
                            "scope": {"name": "sp-agent"},
                            "spans": [
                                {
                                    "traceId": trace_id,
                                    "spanId": span_hex,
                                    "name": "/api/flights/search",
                                    "startTimeUnixNano": now_ns,
                                    "endTimeUnixNano": now_ns,
                                    "attributes": [
                                        {
                                            "key": "sp_category_type",
                                            "value": {"stringValue": "Servlet"},
                                        },
                                        {"key": "sp_trace_id", "value": {"stringValue": trace_id}},
                                        {"key": "sp_span_id", "value": {"stringValue": span_hex}},
                                        {
                                            "key": "sp_segment_id",
                                            "value": {"stringValue": span_hex},
                                        },
                                        {"key": "sp_span_kind", "value": {"stringValue": "SERVER"}},
                                        {"key": "sp_app_id", "value": {"stringValue": APP_ID}},
                                        {
                                            "key": "sp_operation_name",
                                            "value": {"stringValue": "/api/flights/search"},
                                        },
                                        {
                                            "key": "sp_record_environment",
                                            "value": {"intValue": "1"},
                                        },
                                        {
                                            "key": "sp_creation_time",
                                            "value": {"stringValue": str(now_ms)},
                                        },
                                        {
                                            "key": "sp_target_request_json",
                                            "value": {
                                                "stringValue": json.dumps(
                                                    {"body": "{}", "type": "java.lang.String"}
                                                )
                                            },
                                        },
                                        {
                                            "key": "sp_target_response_json",
                                            "value": {
                                                "stringValue": json.dumps(
                                                    {
                                                        "body": resp_body_str,
                                                        "type": "java.lang.String",
                                                    }
                                                )
                                            },
                                        },
                                    ],
                                    "events": [
                                        {
                                            "name": "http.request",
                                            "timeUnixNano": now_ns,
                                            "attributes": [
                                                {
                                                    "key": "http.request.body",
                                                    "value": {"stringValue": "{}"},
                                                },
                                                {
                                                    "key": "http.request.type",
                                                    "value": {"stringValue": "java.lang.String"},
                                                },
                                            ],
                                        },
                                        {
                                            "name": "http.response",
                                            "timeUnixNano": now_ns,
                                            "attributes": [
                                                {
                                                    "key": "http.response.body",
                                                    "value": {"stringValue": resp_body_str},
                                                },
                                                {
                                                    "key": "http.response.type",
                                                    "value": {"stringValue": "java.lang.String"},
                                                },
                                            ],
                                        },
                                    ],
                                }
                            ],
                        }
                    ],
                }
            ]
        }
        ingest_resp = post_recording(otlp_batch)
        ingest_resp.raise_for_status()

        call_id = ""
        deadline = time.monotonic() + 10.0
        while time.monotonic() < deadline:
            calls_doc = guest_api.post_json(
                "/api/storage/record/calls",
                {"traceId": trace_id, "category": "Servlet", "limit": 5, "appId": APP_ID},
            )
            items = (calls_doc.get("body") or {}).get("items") or []
            if items:
                call_id = str(items[0]["id"])
                break
            time.sleep(0.1)
        assert call_id, f"ingested trace {trace_id} did not appear in /calls"

        frag_doc = guest_api.get_json(
            f"/api/storage/record/body?{urlencode({'traceId': trace_id, 'category': 'Servlet', 'id': call_id, 'side': 'response', 'appId': APP_ID})}"
        )
        assert frag_doc.get("responseStatusType", {}).get("responseCode") == 0, frag_doc
        masked_text = str((frag_doc.get("body") or {}).get("text") or "")
        assert "ORD-VISIBLE-42" in masked_text, masked_text
        assert raw_secret not in masked_text, f"sensitive field leaked unmasked: {masked_text}"
    finally:
        if created_policy_id:
            admin_api.session.delete(
                f"{admin_api.base}/api/sensitive-policies/policies/{quote(created_policy_id, safe='')}",
                headers=admin_api._headers(""),
                timeout=30,
            )
        admin_api.session.get(
            f"{admin_api.base}/api/storage/edit/removeAll/",
            params={"srcProviderName": "Rolling", "traceId": trace_id},
            headers=admin_api._headers(""),
            timeout=30,
        )


def test_user_group_endpoints_enforce_authentication_and_visibility(require_stack: None) -> None:
    api = SpAPI()
    unauth = requests.get(
        f"{api.base}/api/userGroup/my",
        headers={"Accept": "application/json"},
        timeout=30,
    )
    assert unauth.status_code in (200, 401, 403), unauth.text
    if unauth.status_code == 200:
        doc = unauth.json()
        assert doc.get("responseStatusType", {}).get("responseCode") != 0, doc

    api.login_guest()
    my_doc = api.get_json("/api/userGroup/my")
    assert my_doc.get("responseStatusType", {}).get("responseCode") == 0, my_doc
    assert isinstance(my_doc.get("body"), list), my_doc

    names_doc = api.get_json("/api/userGroup/names")
    assert names_doc.get("responseStatusType", {}).get("responseCode") == 0, names_doc
    assert isinstance(names_doc.get("body"), list), names_doc
