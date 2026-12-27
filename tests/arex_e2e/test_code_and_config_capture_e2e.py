"""Storage-agnostic E2E for restored code, external business config policy, and path guards."""

from __future__ import annotations

from urllib.parse import urlencode

from api_client import SpAPI
from support import APP_ID, unwrap_body


def test_code_settings_business_config_policy_roundtrip(require_stack: None) -> None:
    api = SpAPI()
    api.login_guest()

    initial_doc = api.get_json(f"/api/storage/code/settings?{urlencode({'appId': APP_ID})}")
    assert initial_doc.get("responseStatusType", {}).get("responseCode") == 0, initial_doc
    initial = unwrap_body(initial_doc)

    try:
        save_doc = api.post_json(
            "/api/storage/code/settings",
            {
                "appId": APP_ID,
                "versionEnabled": True,
                "contentEnabled": True,
                "ownPackages": ["org.example"],
                "config": {"enabled": True},
            },
        )
        assert save_doc.get("responseStatusType", {}).get("responseCode") == 0, save_doc

        readback = unwrap_body(
            api.get_json(f"/api/storage/code/settings?{urlencode({'appId': APP_ID})}")
        )
        assert readback.get("versionEnabled") is True, readback
        assert readback.get("contentEnabled") is True, readback
        assert isinstance(readback.get("configPolicy"), dict), readback
    finally:
        api.post_json(
            "/api/storage/code/settings",
            {
                "appId": APP_ID,
                "versionEnabled": initial.get("versionEnabled", True),
                "contentEnabled": initial.get("contentEnabled", True),
                "ownPackages": initial.get("ownPackages") or [],
                "config": initial.get("config") or {"enabled": False},
            },
        )


def test_code_versions_and_file_path_traversal_guard(require_stack: None) -> None:
    api = SpAPI()
    api.login_guest()

    missing_app = api.post_json("/api/storage/code/settings", {"appId": ""})
    assert missing_app.get("responseStatusType", {}).get("responseCode") != 0, missing_app

    versions_doc = api.get_json(f"/api/storage/code/versions?{urlencode({'appId': APP_ID})}")
    assert versions_doc.get("responseStatusType", {}).get("responseCode") == 0, versions_doc
    assert isinstance(versions_doc.get("body"), list), versions_doc

    current_doc = api.get_json(f"/api/storage/code/current-versions?{urlencode({'appId': APP_ID})}")
    assert current_doc.get("responseStatusType", {}).get("responseCode") == 0, current_doc

    traversal_doc = api.get_json(
        f"/api/storage/code/file?{urlencode({'appId': APP_ID, 'version': 'v0', 'path': '../Secret.java'})}"
    )
    assert traversal_doc.get("responseStatusType", {}).get("responseCode") != 0, traversal_doc
