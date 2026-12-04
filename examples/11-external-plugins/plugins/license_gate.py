#!/usr/bin/env python3
"""
External JSON-RPC 2.0 Gate Plugin written in Python (`license-check`).

Demonstrates language-agnostic extensibility: FactoryFactoryImpl sends one
JSON-RPC 2.0 request line over stdin and reads one response line from stdout.
"""
import json
import sys


def handle_request(req: dict) -> dict:
    method = req.get("method")
    params = req.get("params") or {}

    if method == "plugin.describe":
        return {
            "name": "license-check",
            "version": "1.0.0",
            "kind": "gate",
            "description": "Rejects forbidden license headers in changed files",
        }

    if method == "gate.evaluate":
        cfg = params.get("config") or {}
        forbidden = cfg.get("forbidden") or ["GPL-3.0", "AGPL"]
        workspace = params.get("workspace") or {}
        changes = workspace.get("changes") or []

        violations = []
        for ch in changes:
            content = ch.get("content") or ""
            for token in forbidden:
                if token in content:
                    violations.append(f"{ch.get('path')}: contains forbidden license '{token}'")

        if violations:
            return {
                "passed": False,
                "reason": f"Forbidden license header detected ({len(violations)} violation(s))",
                "details": "\n".join(violations),
            }

        return {
            "passed": True,
            "reason": f"License check passed across {len(changes)} changed file(s)",
            "metrics": {"filesChecked": len(changes)},
        }

    raise ValueError(f"Unsupported RPC method: {method}")


def main() -> None:
    raw = sys.stdin.readline().strip()
    if not raw:
        sys.exit(1)
    req = json.loads(raw)
    req_id = req.get("id", 1)
    try:
        result = handle_request(req)
        resp = {"jsonrpc": "2.0", "id": req_id, "result": result}
    except Exception as exc:
        resp = {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32000, "message": str(exc)}}
    sys.stdout.write(json.dumps(resp) + "\n")
    sys.stdout.flush()


if __name__ == "__main__":
    main()
