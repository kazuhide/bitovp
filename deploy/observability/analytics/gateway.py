"""Small, read-only adapter between the Grafana plugin and one licensed audience."""
import hashlib
import http.client
import json
import math
import os
import re
import time
from concurrent.futures import Future
from dataclasses import dataclass
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import BoundedSemaphore, Lock

LICENSE_ALIAS = "bitovp"
LICENSE_PATH = "/analytics/licenses"
QUERIES = {
    "/analytics/metrics/MAX_CONCURRENTVIEWERS": {"MAX_CONCURRENTVIEWERS"},
    "/analytics/queries/avg": {"VIDEO_STARTUPTIME", "REBUFFER_PERCENTAGE", "ERROR_PERCENTAGE"},
    "/analytics/queries/count": {"IMPRESSION_ID"},
}
GROUPS = {"CDN_PROVIDER", "COUNTRY", "BROWSER", "DEVICE_CLASS"}
MINUTE = 60_000
MAX_CACHED_QUERIES = 256


class QueryError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


@dataclass(frozen=True)
class ProviderFailure:
    status: int
    message: str


@dataclass
class CachedQuery:
    outcome: Future
    expires: float = math.inf  # In-flight queries are shared until the request finishes.


def timestamp(value):
    if not isinstance(value, str):
        raise QueryError(400, "Expected a timestamp with a UTC offset")
    try:
        instant = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if instant.tzinfo is not None:
            return int(instant.timestamp() * 1000)
    except (ValueError, OverflowError, OSError):
        pass
    raise QueryError(400, "Invalid timestamp")


def iso(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).isoformat()


@dataclass(frozen=True)
class MinuteWindow:
    display_start: int
    display_end: int
    query_start: int
    query_end: int
    cache_range: tuple

    @classmethod
    def from_range(cls, start, end, now, relative):
        display_start = start - start % MINUTE
        display_end = end - end % MINUTE
        query_start = display_start if display_start == start else display_start + MINUTE
        query_end = min(display_end, now - now % MINUTE)
        # The requested window identifies fixed queries independently of which
        # minutes have closed on the server. The opt-in plugin also sends raw
        # Grafana date math so relative refreshes need no clock-skew heuristic.
        cache_range = ("fixed", query_start, display_end)
        if relative is not None:
            if not isinstance(relative, dict) or set(relative) != {"from", "to"}:
                raise QueryError(400, "Invalid relative time range")
            offsets = []
            units = {"s": 1, "m": 60, "h": 3600, "d": 86400, "w": 604800}
            for value in (relative["from"], relative["to"]):
                if not isinstance(value, str) or len(value) > 24:
                    raise QueryError(400, "Invalid relative time range")
                match = re.fullmatch(r"now(?:-([1-9][0-9]*)([smhdw]))?", value)
                if not match:
                    raise QueryError(400, "Invalid relative time range")
                offsets.append(int(match[1]) * units[match[2]] if match[1] else 0)
            if offsets[0] <= offsets[1]:
                raise QueryError(400, "Invalid relative time range")
            # Sub-day date math has a fixed duration. The plugin may round the
            # start down by less than one minute before sending the wire bounds.
            # Local-calendar days and weeks can also span a DST transition.
            if not any(value != "now" and value.endswith(("d", "w")) for value in relative.values()):
                duration = (offsets[0] - offsets[1]) * 1000
                if abs(end - start - duration) >= MINUTE:
                    raise QueryError(400, "Relative time range does not match query bounds")
            cache_range = ("relative", relative["from"], relative["to"])
        return cls(display_start, display_end, query_start, query_end, cache_range)


def query_spec(path, data, license_key, correlation_field, now):
    if path not in QUERIES:
        raise QueryError(404, "Unknown query")
    if not isinstance(data, dict) or data.get("licenseKey") != LICENSE_ALIAS:
        raise QueryError(403, "Query requires the configured audience")
    metric = data.get("metric") if "/metrics/" in path else data.get("dimension")
    if not isinstance(metric, str) or metric not in QUERIES[path]:
        raise QueryError(400, "Unknown metric")
    if data.get("interval") != "MINUTE" or data.get("orderBy") not in (None, []):
        raise QueryError(400, "Use a minute time series without ordering")
    groups = data.get("groupBy") or []
    if not isinstance(groups, list) or len(groups) > 1 or any(
        not isinstance(group, str) or group not in GROUPS for group in groups
    ):
        raise QueryError(400, "Unsupported grouping")
    start, end = timestamp(data.get("start")), timestamp(data.get("end"))
    if end <= start or end - start > 180 * MINUTE + MINUTE:
        raise QueryError(400, "Select a time window of up to three hours")
    filters = data.get("filters")
    if not isinstance(filters, list) or len(filters) > 3:
        raise QueryError(400, "Select one encoding")
    encoding = []
    scope = []
    for item in filters:
        if not isinstance(item, dict) or set(item) != {"name", "operator", "value"}:
            raise QueryError(400, "Invalid filter")
        name, operator, value = item["name"], item["operator"], item["value"]
        if name == "VIDEO_ID" and operator == "EQ":
            if value is not None and (not isinstance(value, str) or len(value) > 200):
                raise QueryError(400, "Invalid encoding ID")
            encoding.append(value)
            scope.append(dict(name=correlation_field, operator="EQ", value=value))
        elif ((name, operator) == ("VIDEO_STARTUPTIME", "GT") and type(value) is int and value == 0
              or (name, operator) == ("ERROR_CODE", "NE") and type(value) is int and value == 10000):
            scope.append(item)
        else:
            raise QueryError(400, "Unsupported dimension filter")
    if len(encoding) != 1:
        raise QueryError(400, "Select exactly one encoding")
    # Query complete UTC minutes. The last open minute remains unknown and repeated
    # dashboard refreshes in the same minute share the upstream result.
    window = MinuteWindow.from_range(start, end, now, data.get("bitovpRange"))
    body = dict(licenseKey=license_key, start=iso(window.query_start), end=iso(window.query_end),
                filters=scope, interval="MINUTE", groupBy=groups, limit=200)
    if "/metrics/" in path:
        upstream_path = "/analytics/metrics/max-concurrentviewers"
    else:
        upstream_path = path
        body["dimension"] = metric
    return upstream_path, body, bool(encoding[0]) and window.query_start < window.query_end, window


def observations(result, group_by, window):
    """Validate only the rows actually observed in this upstream query."""
    rows = result.get("rows")
    if not isinstance(rows, list) or len(rows) > 200:
        raise ValueError("Invalid rows")
    # A capped grouped response may omit entire series or their most recent
    # observations. Those missing rows cannot be interpreted as empty buckets.
    if group_by and len(rows) == 200:
        raise QueryError(422, "Breakdown reached the row limit; select a shorter time range")
    values = {}
    for row in rows:
        if not isinstance(row, list) or len(row) != len(group_by) + 2:
            raise ValueError("Invalid row")
        ms, value = row[0], row[-1]
        if type(ms) is not int or ms % MINUTE or ms < window.query_start or ms > window.query_end:
            raise ValueError("Invalid observation timestamp")
        if value is not None and (type(value) not in (int, float) or not math.isfinite(value)):
            raise ValueError("Invalid observation value")
        if ms == window.query_end:
            continue
        group = tuple(row[1:-1])
        if any(key is not None and not isinstance(key, str) for key in group):
            raise ValueError("Invalid grouping")
        samples = values.setdefault(group, {})
        if ms in samples:
            raise ValueError("Duplicate observation")
        samples[ms] = value
    return values


def frame(values, group_by, metric, window):
    # Project the saved observations onto this request. In a moving dashboard
    # old minutes roll out and new minutes remain null until actually queried.
    # Supplying explicit nulls prevents v1.8.0 of the plugin from padding with 0.
    padded = []
    row_count = 0
    for group, samples in values.items():
        visible = {minute: value for minute, value in samples.items()
                   if window.query_start <= minute < window.query_end}
        if visible:
            row_count += len(visible)
            padded.extend([minute, *group, visible.get(minute)]
                          for minute in range(window.display_start, window.display_end + MINUTE, MINUTE))
    labels = [{"key": key, "label": key} for key in ["TIMESTAMP", *group_by, metric]]
    return {"data": {"result": {"rows": padded, "rowCount": row_count, "columnLabels": labels}}}


def fetch_result(path, query, organization, key):
    # Fixed TLS host, no redirects, no caller-provided headers, paths or credentials.
    upstream = http.client.HTTPSConnection("api.bitmovin.com", timeout=12)
    try:
        upstream.request("POST", "/v1" + path, json.dumps(query), {
            "Content-Type": "application/json", "X-Api-Key": key,
            "X-Tenant-Org-Id": organization, "X-Api-Client": "bitovp-grafana",
        })
        response = upstream.getresponse()
        if response.status != 200:
            raise QueryError(503 if response.status == 429 else 502,
                             f"Analytics query returned HTTP {response.status}")
        raw = response.read(1_000_001)
        if len(raw) > 1_000_000:
            raise ValueError("Unexpected response size")
        result = json.loads(raw)["data"]["result"]
        if not isinstance(result, dict):
            raise ValueError("Invalid result")
        return result
    finally:
        upstream.close()


class Analytics:
    def __init__(self, env, fetch=fetch_result, clock=time.time, monotonic=time.monotonic):
        self.clock = clock
        self.monotonic = monotonic
        interval = env.get("BITMOVIN_ANALYTICS_QUERY_INTERVAL_SECONDS", "60")
        if not re.fullmatch(r"[0-9]{1,4}", interval) or not 10 <= int(interval) <= 3600:
            raise ValueError("BITMOVIN_ANALYTICS_QUERY_INTERVAL_SECONDS must be an integer from 10 to 3600")
        self.query_interval = int(interval)
        self.organization = env.get("BITMOVIN_ANALYTICS_ORG_ID", "")
        self.license_key = env.get("BITMOVIN_ANALYTICS_LICENSE_KEY", "")
        self.label = env.get("BITMOVIN_ANALYTICS_AUDIENCE_LABEL") or "Configured audience"
        self.key_file = env.get("BITMOVIN_ANALYTICS_API_KEY_FILE")
        self.correlation = env.get("BITMOVIN_ANALYTICS_CORRELATION_FIELD") or "VIDEO_ID"
        self.fetch = fetch
        self.cache = {}
        self.cache_lock = Lock()
        self.capacity = BoundedSemaphore(8)
        self.waiters = BoundedSemaphore(16)

    def configured_key(self):
        if not self.organization or not self.license_key or not self.key_file:
            raise QueryError(503, "Analytics is not configured")
        if not re.fullmatch(r"VIDEO_ID|CUSTOM_DATA_(?:[1-9]|[1-4][0-9]|50)", self.correlation):
            raise QueryError(503, "Invalid correlation field")
        try:
            key = Path(self.key_file).read_text(encoding="ascii").strip()
        except (OSError, UnicodeError):
            raise QueryError(503, "Analytics credential unavailable") from None
        if not key or not key.isprintable():
            raise QueryError(503, "Analytics credential unavailable")
        return key

    def handle(self, method, path, data):
        key = self.configured_key()
        if method == "GET":
            if path not in (LICENSE_PATH, "/analytics/virtual-licenses", "/analytics/demo-licenses"):
                raise QueryError(404, "Unknown resource")
            items = [{"licenseKey": LICENSE_ALIAS, "name": self.label}] if path == LICENSE_PATH else []
            return {"data": {"result": {"items": items}}}
        target, query, available, window = query_spec(
            path, data, self.license_key, self.correlation, int(self.clock() * 1000))
        metric = query.get("dimension") or "MAX_CONCURRENTVIEWERS"
        if not available:
            return frame({}, query["groupBy"], metric, window)
        series = {name: value for name, value in query.items() if name not in ("start", "end")}
        series_key = (target, json.dumps(series, sort_keys=True), hashlib.sha256(key.encode("ascii")).digest())
        outcome = self.query_samples(series_key, target, query, window, key)
        if isinstance(outcome, ProviderFailure):
            raise QueryError(outcome.status, outcome.message)
        return frame(outcome, query["groupBy"], metric, window)

    def query_samples(self, series_key, target, query, window, key):
        cache_key = (series_key, window.cache_range)
        with self.cache_lock:
            now = self.monotonic()
            # Keep active deadlines under pressure; evicting them can run a
            # provider query again before its configured interval elapses.
            self.cache = {k: entry for k, entry in self.cache.items() if now < entry.expires}
            cached = self.cache.get(cache_key)
            owner = cached is None
            if owner:
                if len(self.cache) >= MAX_CACHED_QUERIES or not self.capacity.acquire(blocking=False):
                    raise QueryError(503, "Analytics is busy")
                cached = self.cache[cache_key] = CachedQuery(Future())
        if not owner:
            if cached.outcome.done():
                return cached.outcome.result()
            if not self.waiters.acquire(blocking=False):
                raise QueryError(503, "Analytics is busy")
            try:
                return cached.outcome.result()
            finally:
                self.waiters.release()
        try:
            result = self.fetch(target, query, self.organization, key)
            outcome = observations(result, query["groupBy"], window)
        except QueryError as error:
            outcome = ProviderFailure(error.status, str(error))
        except Exception:
            # Provider/transport diagnostics can contain secrets. All readers
            # get a panel error during cooldown, including concurrent waiters.
            outcome = ProviderFailure(502, "Analytics response unavailable")
        finally:
            self.capacity.release()
        with self.cache_lock:
            cached.expires = self.monotonic() + self.query_interval
            cached.outcome.set_result(outcome)
        return outcome


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        # Avoid recording arbitrary request paths, identifiers, or secrets.
        pass

    def do_GET(self):
        self.respond()

    def do_POST(self):
        self.respond()

    def respond(self):
        try:
            data = None
            if self.command == "POST":
                try:
                    size = int(self.headers.get("Content-Length", "0"))
                except ValueError:
                    raise QueryError(400, "Invalid Content-Length") from None
                if not 0 < size <= 16384 or self.headers.get("Transfer-Encoding"):
                    raise QueryError(400, "Expected a bounded JSON body")
                try:
                    data = json.loads(self.rfile.read(size))
                except (ValueError, UnicodeError, RecursionError):
                    raise QueryError(400, "Invalid JSON") from None
            body = self.server.analytics.handle(self.command, self.path, data)
            status = 200
        except QueryError as error:
            status, body = error.status, {"message": str(error)}
        except (ValueError, KeyError, TypeError, OverflowError, OSError, RecursionError, http.client.HTTPException):
            status, body = 502, {"message": "Analytics response unavailable"}
        response = json.dumps(body, allow_nan=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(response)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(response)


if __name__ == "__main__":
    server = ThreadingHTTPServer(("0.0.0.0", 8080), Handler)
    server.analytics = Analytics(os.environ)
    server.serve_forever()
