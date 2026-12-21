#!/usr/bin/env python3
"""Merge Softprobe softprobe.promotion.v1 telemetry_columns YAML fragments (stdlib-only).

thelake allows one active telemetry_columns spec per tenant. Softprobe AI o11y
(`llm-v1.yaml`) and testing/replay (`mocker-v1.yaml`) therefore must be merged
before POST /v1/promotions/apply.

This parser understands the constrained shape used under manifests/*.yaml
(specVersion/target/columns with name/type/nullable/source). It rejects
duplicate column names with conflicting type/source (same as thelake merge).
Identical duplicate definitions are de-duplicated (first wins).

Usage:
  python3 scripts/merge_telemetry_manifests.py manifests/llm-v1.yaml manifests/mocker-v1.yaml
  python3 scripts/merge_telemetry_manifests.py manifests/llm-v1.yaml manifests/mocker-v1.yaml -o config/softprobe-promotion.yaml
  python3 scripts/merge_telemetry_manifests.py --check
  python3 scripts/merge_telemetry_manifests.py --check config/softprobe-promotion.yaml manifests/llm-v1.yaml manifests/mocker-v1.yaml
"""

from __future__ import annotations

import argparse
import difflib
import re
import sys
from pathlib import Path
from typing import Any


def _parse_scalar(raw: str) -> Any:
    raw = raw.strip()
    if raw in ("true", "True"):
        return True
    if raw in ("false", "False"):
        return False
    if raw in ("null", "Null", "~", ""):
        return None
    if re.fullmatch(r"-?\d+", raw):
        return int(raw)
    if (raw.startswith('"') and raw.endswith('"')) or (
        raw.startswith("'") and raw.endswith("'")
    ):
        return raw[1:-1]
    if raw.startswith("[") and raw.endswith("]"):
        inner = raw[1:-1].strip()
        if not inner:
            return []
        return [_parse_scalar(part) for part in inner.split(",")]
    return raw


def _parse_manifest(text: str) -> dict[str, Any]:
    """Minimal indentation YAML loader for Softprobe promotion manifests."""
    lines = text.splitlines()
    root: dict[str, Any] = {}
    # stack entries: (indent, container)
    stack: list[tuple[int, Any]] = [(-1, root)]
    i = 0
    while i < len(lines):
        raw = lines[i]
        i += 1
        if not raw.strip() or raw.lstrip().startswith("#"):
            continue
        indent = len(raw) - len(raw.lstrip(" "))
        content = raw.strip()
        while stack and indent <= stack[-1][0] and not isinstance(stack[-1][1], list):
            # Pop dict frames that are done; list frames handled below.
            if isinstance(stack[-1][1], dict) and indent <= stack[-1][0]:
                stack.pop()
            else:
                break
        # After finishing a list item's nested dict, pop back to the list.
        while len(stack) >= 2 and isinstance(stack[-1][1], dict) and isinstance(
            stack[-2][1], list
        ) and indent <= stack[-2][0]:
            stack.pop()

        parent = stack[-1][1]

        if content.startswith("- "):
            item_body = content[2:]
            if not isinstance(parent, list):
                raise ValueError(f"list item without list parent: {raw}")
            if ":" in item_body:
                key, _, val = item_body.partition(":")
                key = key.strip()
                val = val.strip()
                item: dict[str, Any] = {}
                parent.append(item)
                stack.append((indent, item))
                if val == "":
                    # nested mapping under this key
                    child: dict[str, Any] = {}
                    item[key] = child
                    stack.append((indent + 2, child))
                else:
                    item[key] = _parse_scalar(val)
            else:
                parent.append(_parse_scalar(item_body))
            continue

        if ":" not in content:
            raise ValueError(f"expected key: value, got: {raw}")
        key, _, val = content.partition(":")
        key = key.strip()
        val = val.strip()
        if not isinstance(parent, dict):
            raise ValueError(f"mapping entry without dict parent: {raw}")
        if val == "":
            # Peek next non-empty line to decide list vs dict.
            j = i
            next_indent = None
            next_content = ""
            while j < len(lines):
                peek = lines[j]
                j += 1
                if not peek.strip() or peek.lstrip().startswith("#"):
                    continue
                next_indent = len(peek) - len(peek.lstrip(" "))
                next_content = peek.strip()
                break
            if next_indent is not None and next_indent > indent and next_content.startswith("- "):
                child_list: list[Any] = []
                parent[key] = child_list
                stack.append((indent, child_list))
            else:
                child_dict: dict[str, Any] = {}
                parent[key] = child_dict
                stack.append((indent, child_dict))
        else:
            parent[key] = _parse_scalar(val)

    return root


def _emit_scalar(value: Any) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if value is None:
        return "null"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, list):
        return "[" + ", ".join(str(v) for v in value) + "]"
    return str(value)


def _emit_manifest(manifest: dict[str, Any]) -> str:
    lines = [
        "# Merged Softprobe telemetry_columns promotion (llm-v1 ∪ mocker-v1).",
        "# Generated by scripts/merge_telemetry_manifests.py — do not hand-edit;",
        "# edit the fragment YAMLs under manifests/ and re-merge.",
        f"specVersion: {_emit_scalar(manifest.get('specVersion', 'softprobe.promotion.v1'))}",
        "target:",
    ]
    target = manifest.get("target") or {}
    lines.append(f"  kind: {_emit_scalar(target.get('kind', 'telemetry_columns'))}")
    tables = target.get("tables") or ["traces"]
    lines.append(f"  tables: [{', '.join(str(t) for t in tables)}]")
    lines.append("columns:")
    for col in manifest.get("columns") or []:
        lines.append(f"  - name: {_emit_scalar(col['name'])}")
        lines.append(f"    type: {_emit_scalar(col['type'])}")
        if "nullable" in col:
            lines.append(f"    nullable: {_emit_scalar(col['nullable'])}")
        source = col.get("source") or {}
        lines.append("    source:")
        for sk, sv in source.items():
            lines.append(f"      {sk}: {_emit_scalar(sv)}")
    lines.append("")
    return "\n".join(lines)


def _column_key(col: dict[str, Any]) -> tuple:
    source = col.get("source") or {}
    return (
        col.get("name"),
        col.get("type"),
        col.get("nullable"),
        tuple(sorted((str(k), str(v)) for k, v in source.items())),
    )


def merge_manifests(manifests: list[dict[str, Any]]) -> dict[str, Any]:
    if not manifests:
        raise ValueError("at least one manifest required")
    expected_tables: set[str] | None = None
    tables: list[Any] = []
    columns: list[dict[str, Any]] = []
    by_name: dict[str, tuple] = {}
    for man in manifests:
        if man.get("specVersion") != "softprobe.promotion.v1":
            raise ValueError(f"unsupported specVersion: {man.get('specVersion')}")
        target = man.get("target") or {}
        if target.get("kind") != "telemetry_columns":
            raise ValueError(f"unsupported target.kind: {target.get('kind')}")
        this_tables = [str(t) for t in (target.get("tables") or [])]
        this_set = set(this_tables)
        if expected_tables is None:
            expected_tables = this_set
            tables = list(this_tables)
        elif this_set != expected_tables:
            raise ValueError(
                "merge_target_tables_mismatch: all merged telemetry_columns "
                "manifests must target the exact same tables "
                f"(got {sorted(this_set)} vs {sorted(expected_tables)})"
            )
        for col in man.get("columns") or []:
            name = col.get("name")
            if not name:
                raise ValueError("column missing name")
            fingerprint = _column_key(col)
            if name in by_name:
                if by_name[name] != fingerprint:
                    raise ValueError(
                        f"column '{name}' conflict across manifests "
                        f"(type/source must match for merge)"
                    )
                continue
            by_name[name] = fingerprint
            columns.append(col)
    return {
        "specVersion": "softprobe.promotion.v1",
        "target": {"kind": "telemetry_columns", "tables": tables or ["traces"]},
        "columns": columns,
    }


def _default_fragment_paths() -> list[Path]:
    repo_root = Path(__file__).resolve().parents[1]
    return [
        repo_root / "manifests" / "llm-v1.yaml",
        repo_root / "manifests" / "mocker-v1.yaml",
    ]


def _default_committed_path() -> Path:
    return Path(__file__).resolve().parents[1] / "config" / "softprobe-promotion.yaml"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "manifests",
        nargs="*",
        type=Path,
        help="fragment YAML paths (order preserved; defaults to manifests/llm-v1.yaml manifests/mocker-v1.yaml when --check is used)",
    )
    parser.add_argument("-o", "--output", type=Path, help="write merged YAML (default: stdout)")
    parser.add_argument(
        "--check",
        nargs="?",
        const=str(_default_committed_path()),
        default=None,
        help="verify generated YAML matches the committed target file byte-for-byte (defaults to config/softprobe-promotion.yaml)",
    )
    parser.add_argument("--self-test", action="store_true", help="run built-in merge assertions")
    args = parser.parse_args()
    if args.self_test:
        return _self_test()
    manifest_paths = list(args.manifests)
    if not manifest_paths:
        if args.check is not None:
            manifest_paths = _default_fragment_paths()
        else:
            parser.error("at least one manifest path is required (or pass --check / --self-test)")
    parsed = [_parse_manifest(path.read_text(encoding="utf-8")) for path in manifest_paths]
    merged = merge_manifests(parsed)
    text = _emit_manifest(merged)
    if args.check is not None:
        target = Path(args.check)
        committed = target.read_bytes()
        generated = text.encode("utf-8")
        if committed != generated:
            diff = "".join(
                difflib.unified_diff(
                    committed.decode("utf-8", errors="replace").splitlines(keepends=True),
                    text.splitlines(keepends=True),
                    fromfile=str(target),
                    tofile="<generated>",
                )
            )
            sys.stderr.write(
                f"ERROR: {target} is out of date with manifests/ fragments.\n"
                "Re-run: python3 scripts/merge_telemetry_manifests.py "
                "manifests/llm-v1.yaml manifests/mocker-v1.yaml -o config/softprobe-promotion.yaml\n"
                f"{diff}"
            )
            return 1
        print(f"MANIFEST_BYTE_IDENTITY_OK: {target} ({len(generated)} bytes, {len(merged['columns'])} columns)")
        return 0
    if args.output:
        args.output.write_text(text, encoding="utf-8")
    else:
        sys.stdout.write(text)
    return 0


def _self_test() -> int:
    root = Path(__file__).resolve().parents[1] / "manifests"
    llm = _parse_manifest((root / "llm-v1.yaml").read_text(encoding="utf-8"))
    mocker = _parse_manifest((root / "mocker-v1.yaml").read_text(encoding="utf-8"))
    merged = merge_manifests([llm, mocker])
    names = {c["name"] for c in merged["columns"]}
    assert "observation_type" in names, names
    assert "db_operation" in names, names
    assert "record_category" in names, names
    assert "record_environment" in names, names
    assert "ingest_provenance" not in names, names
    assert merged["target"]["tables"] == ["traces"]
    committed = _default_committed_path().read_bytes()
    generated = _emit_manifest(merged).encode("utf-8")
    assert committed == generated, "config/softprobe-promotion.yaml must match merged manifests byte-for-byte"
    logs_only = {
        "specVersion": "softprobe.promotion.v1",
        "target": {"kind": "telemetry_columns", "tables": ["logs"]},
        "columns": [
            {
                "name": "x",
                "type": "string",
                "nullable": True,
                "source": {"from": "attribute", "key": "x"},
            }
        ],
    }
    try:
        merge_manifests([llm, logs_only])
    except ValueError as err:
        assert "merge_target_tables_mismatch" in str(err), err
    else:
        raise AssertionError("expected table-set mismatch")
    print("merge_telemetry_manifests self-test ok", len(merged["columns"]), "columns")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
