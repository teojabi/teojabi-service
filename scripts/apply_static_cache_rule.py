import argparse
import json
import os
import sys
import urllib.error
import urllib.request

ZONE_ID = os.environ.get("CF_ZONE_ID", "e176586bbb0a2c68101640ad2e5a0150")
API_BASE = "https://api.cloudflare.com/client/v4"

EXPRESSION = (
    '(http.host eq "teojabi.com" or http.host eq "www.teojabi.com") and ('
    'ends_with(http.request.uri.path, ".mjs") or '
    'ends_with(http.request.uri.path, ".js") or '
    'ends_with(http.request.uri.path, ".css") or '
    'ends_with(http.request.uri.path, ".png") or '
    'ends_with(http.request.uri.path, ".jpg") or '
    'ends_with(http.request.uri.path, ".jpeg") or '
    'ends_with(http.request.uri.path, ".gif") or '
    'ends_with(http.request.uri.path, ".svg") or '
    'ends_with(http.request.uri.path, ".webp") or '
    'ends_with(http.request.uri.path, ".ico") or '
    'ends_with(http.request.uri.path, ".woff") or '
    'ends_with(http.request.uri.path, ".woff2") or '
    'ends_with(http.request.uri.path, ".ttf") or '
    'starts_with(http.request.uri.path, "/assets/"))'
)

RULE = {
    "description": "Cache Teojabi static assets (.mjs, css, images, fonts)",
    "action": "set_cache_settings",
    "enabled": True,
    "expression": EXPRESSION,
    "action_parameters": {
        "cache": True,
        "edge_ttl": {"mode": "override_origin", "default": 86400},
        "browser_ttl": {"mode": "override_origin", "default": 3600},
    },
}


def request(method, path, token, payload=None):
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(
        f"{API_BASE}{path}",
        data=data,
        method=method,
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as response:
            return response.status, json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        body = error.read().decode("utf-8", errors="replace")
        return error.code, body


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    token = os.environ.get("CF_API_TOKEN")
    if not token:
        print("CF_API_TOKEN is required", file=sys.stderr)
        return 2

    path = f"/zones/{ZONE_ID}/rulesets/phases/http_request_cache_settings/entrypoint"
    status, current = request("GET", path, token)

    if args.dry_run:
        print(json.dumps({"rule": RULE, "existing_status": status}, indent=2))
        return 0

    if status == 200 and current.get("result", {}).get("rules"):
        print(json.dumps(current["result"], indent=2))
        print("Cache ruleset already exists. Updating entrypoint with the static rule.")
    elif status not in (200, 404):
        print(f"Failed to read cache ruleset: HTTP {status} {current}", file=sys.stderr)
        return 1

    status, result = request("PUT", path, token, {"rules": [RULE]})
    if status not in (200, 201):
        print(f"Failed to apply cache rule: HTTP {status} {result}", file=sys.stderr)
        return 1

    print(json.dumps(result, indent=2))
    print("Static cache rule applied.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
