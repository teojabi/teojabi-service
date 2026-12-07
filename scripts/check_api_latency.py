import argparse
import json
import statistics
import sys
import time
import urllib.error
import urllib.request

UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
ORIGIN = "https://teojabi.com"

TARGETS = [
    {"name": "api_health", "url": "https://api.teojabi.com/beta/api/health", "expected": {200}},
    {"name": "api_activity", "url": "https://api.teojabi.com/beta/api/activity", "expected": {200}},
    {"name": "api_users_me", "url": "https://api.teojabi.com/api/v1/users/me", "expected": {401}},
    {"name": "static_app_mjs", "url": "https://teojabi.com/app.mjs", "expected": {200}, "cache": True},
]


def fetch(url, timeout):
    request = urllib.request.Request(
        url,
        headers={"User-Agent": UA, "Origin": ORIGIN, "Accept": "*/*"},
    )
    started = time.perf_counter()
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            body = response.read(2048).decode("utf-8", errors="replace")
            return response.status, time.perf_counter() - started, dict(response.headers), body
    except urllib.error.HTTPError as error:
        body = error.read(2048).decode("utf-8", errors="replace")
        return error.code, time.perf_counter() - started, dict(error.headers), body


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--samples", type=int, default=5)
    parser.add_argument("--threshold", type=float, default=1.5)
    parser.add_argument("--timeout", type=float, default=20.0)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()

    results = []
    failed = False

    for target in TARGETS:
        if target.get("cache"):
            fetch(target["url"], args.timeout)

        samples = [fetch(target["url"], args.timeout) for _ in range(args.samples)]
        times = [sample[1] for sample in samples]
        statuses = [sample[0] for sample in samples]
        headers = samples[-1][2]
        body = samples[-1][3]
        status = statistics.mode(statuses)
        median = statistics.median(times)
        status_ok = status in target["expected"]
        latency_ok = median <= args.threshold
        cache_status = headers.get("cf-cache-status", headers.get("CF-Cache-Status", ""))

        hint = ""
        if not status_ok:
            if status in range(520, 531) or "Cloudflare Tunnel error" in body or "1033" in body or "1030" in body:
                hint = "tunnel_down: run Cloudflare Tunnel Setup and check /etc/cloudflared/token"
            elif status == 403:
                hint = "check Origin header and Cloudflare WAF/Security Events"

        if not status_ok or not latency_ok:
            failed = True

        results.append(
            {
                "name": target["name"],
                "status": status,
                "expected": sorted(target["expected"]),
                "median_s": round(median, 4),
                "min_s": round(min(times), 4),
                "max_s": round(max(times), 4),
                "cf_cache_status": cache_status,
                "hint": hint,
                "ok": status_ok and latency_ok,
            }
        )

    if args.json:
        print(json.dumps({"threshold_s": args.threshold, "results": results}, indent=2))
    else:
        print(f"threshold={args.threshold}s samples={args.samples}")
        for item in results:
            print(
                f"{item['name']:<16} status={item['status']:<3} "
                f"median={item['median_s']:.3f}s min={item['min_s']:.3f}s "
                f"max={item['max_s']:.3f}s cache={item['cf_cache_status'] or '-'} "
                f"ok={item['ok']}"
                + (f" hint={item['hint']}" if item["hint"] else "")
            )
        if any(item["name"] == "static_app_mjs" and item["cf_cache_status"] not in ("HIT", "REVALIDATED") for item in results):
            print("warning: static assets are not served from Cloudflare cache", file=sys.stderr)

    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
