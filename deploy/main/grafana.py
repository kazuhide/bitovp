#!/usr/bin/env python3
"""Publish the provisioned Live dashboard using the site's existing Grafana service."""

import base64
from collections import defaultdict
from datetime import datetime, timezone
from http.client import HTTPConnection, HTTPException
import json
import os
from pathlib import Path
import pwd
import re
import stat
import subprocess
import sys
import tempfile
import time
from uuid import uuid4

HEARTBEAT = "bitovp-heartbeat"
HEARTBEAT_TYPE = "grafana-postgresql-datasource"
ANALYTICS = "bitovp-analytics"
ANALYTICS_TYPE = "bitmovin-analytics-datasource"
EMPTY_ID = "00000000-0000-0000-0000-000000000000"
DASHBOARD = "bitovp-live"
DASHBOARD_SOURCE = Path("deploy/observability/dashboards") / f"{DASHBOARD}.json"


class PromotionError(RuntimeError):
    pass


def datasource(model):
    source = model.get("datasource")
    if source is None:
        return None
    if (
        not isinstance(source, dict)
        or not isinstance(source.get("uid"), str)
        or not source["uid"]
    ):
        raise PromotionError("Invalid Grafana dashboard datasource binding")
    uid, kind = source["uid"], source.get("type")
    for expected_uid, expected_kind in (
        (HEARTBEAT, HEARTBEAT_TYPE),
        (ANALYTICS, ANALYTICS_TYPE),
    ):
        if (uid == expected_uid) != (kind == expected_kind):
            raise PromotionError("Invalid Grafana dashboard datasource binding")
    return uid


def without_playback(panels):
    active = []
    for panel in panels:
        if datasource(panel) == ANALYTICS:
            continue
        if panel.get("targets"):
            panel["targets"] = [
                target for target in panel["targets"] if datasource(target) != ANALYTICS
            ]
            if not panel["targets"]:
                continue
        if panel.get("panels"):
            panel["panels"] = without_playback(panel["panels"])
            if not panel["panels"]:
                continue
        active.append(panel)

    # Fill vacancies in uniform, full-width rows without altering mixed grids.
    rows = defaultdict(list)
    kept = defaultdict(list)
    for panel in panels:
        rows[panel["gridPos"]["y"]].append(panel["gridPos"])
    for panel in active:
        kept[panel["gridPos"]["y"]].append(panel["gridPos"])
    for top, row in kept.items():
        original = sorted(rows[top], key=lambda cell: cell["x"])
        if len(row) == len(original) or len({cell["h"] for cell in original}) != 1:
            continue
        boundaries = [0] + [cell["x"] + cell["w"] for cell in original]
        if [cell["x"] for cell in original] != boundaries[:-1] or boundaries[-1] != 24:
            continue
        cells = sorted(row, key=lambda cell: cell["x"])
        span = sum(cell["w"] for cell in cells)
        width = 0
        for cell in cells:
            left = 24 * width // span
            width += cell["w"]
            cell.update(x=left, w=24 * width // span - left)
    return active


def provisioned_dashboard(source):
    body = json.loads(source)
    if (
        not isinstance(body, dict)
        or body.get("uid") != DASHBOARD
        or body.get("editable") is not False
    ):
        raise PromotionError("Invalid provisioned Grafana dashboard identity")
    return body


def render(source, observability):
    body = provisioned_dashboard(source)
    for panel in all_panels(body["panels"]):
        datasource(panel)
        for target in panel.get("targets", []):
            datasource(target)
    for variable in body["templating"]["list"]:
        datasource(variable)
    if not observability:
        body["panels"] = without_playback(body["panels"])
        body["templating"]["list"] = [
            var
            for var in body["templating"]["list"]
            if datasource(var) != ANALYTICS and var["name"] != "videoId"
        ]
        body["description"] = body["description"].replace(
            " and Bitmovin playback measurements", ""
        )
    return body


def content(dashboard):
    # Grafana owns the database record ID and the stored version counter.
    return {
        key: value for key, value in dashboard.items() if key not in ("id", "version")
    }


def all_panels(panels):
    for panel in panels:
        yield panel
        yield from all_panels(panel.get("panels", []))


def postgres_queries(dashboard):
    """Check the deployed views through Grafana with a synthetic run selection."""
    queries = []
    for panel in all_panels(dashboard["panels"]):
        for target in panel.get("targets", []):
            if datasource(target) == HEARTBEAT:
                queries.append(dict(target))

    variables = {"channel": EMPTY_ID, "run": EMPTY_ID}
    for variable in dashboard["templating"]["list"]:
        if datasource(variable) == HEARTBEAT:
            queries.append(
                {
                    "datasource": variable["datasource"],
                    "format": "table",
                    "rawSql": variable["query"],
                }
            )

    def replace_var(match):
        name = match[1]
        if name not in variables:
            raise PromotionError("Unsupported Grafana heartbeat query variable")
        return f"'{variables[name]}'"

    for number, query in enumerate(queries):
        query["refId"] = f"Q{number}"
        raw_sql = re.sub(r"\$\{([A-Za-z]+):sqlstring\}", replace_var, query["rawSql"])
        if "${" in raw_sql:
            raise PromotionError("Invalid Grafana heartbeat query variable")
        query["rawSql"] = raw_sql
    if not queries:
        raise PromotionError("The Grafana dashboard has no heartbeat queries")
    return queries


def observability_probe(dashboard, now):
    # Follow the pinned frontend plugin's IMPRESSION_ID count request through
    # Grafana's proxy. A unique synthetic encoding avoids reusing a cached
    # result from before a Grafana restart.
    filters = [{"name": "VIDEO_ID", "operator": "EQ", "value": "$videoId"}]
    target = next(
        (
            target
            for panel in all_panels(dashboard["panels"])
            for target in panel.get("targets", [])
            if datasource(target) == ANALYTICS
            and target.get("dimension") == "IMPRESSION_ID"
            and target.get("metric") == "count"
            and not target.get("hide")
            and target.get("interval") == "MINUTE"
            and target.get("resultFormat") == "time_series"
            and target.get("filter") == filters
            and target.get("groupBy") == []
            and target.get("orderBy") == []
            and not target.get("useVariableForLicense")
            and target.get("license") == "bitovp"
        ),
        None,
    )
    if target is None:
        raise PromotionError("Dashboard has no supported Bitmovin playback count query")

    def utc(seconds):
        return (
            datetime.fromtimestamp(seconds, timezone.utc)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z")
        )

    end = int(now) // 60 * 60 - 60
    return {
        "licenseKey": target["license"],
        "dimension": target["dimension"],
        "filters": [{**filters[0], "value": str(uuid4())}],
        "groupBy": [],
        "orderBy": [],
        "interval": target["interval"],
        "start": utc(end - 60),
        "end": utc(end),
    }


def validate_observability_result(response):
    data = response.get("data") if isinstance(response, dict) else None
    result = data.get("result") if isinstance(data, dict) else None
    if not isinstance(result, dict):
        raise PromotionError("Invalid Bitmovin playback query result")
    rows, count, columns = (
        result.get(key) for key in ("rows", "rowCount", "columnLabels")
    )
    if (
        not isinstance(rows, list)
        or len(rows) > 2
        or any(not isinstance(row, list) or len(row) != 2 for row in rows)
        or type(count) is not int
        or not 0 <= count <= len(rows)
        or not isinstance(columns, list)
        or len(columns) != 2
        or any(
            not isinstance(column, dict) or not isinstance(column.get("label"), str)
            for column in columns
        )
    ):
        raise PromotionError("Invalid Bitmovin playback query result")


def dashboard_file(settings):
    path = Path(settings["dashboard"])
    if not path.is_absolute() or path.suffix != ".json":
        raise PromotionError("Grafana requires an absolute provisioned dashboard path")
    return path


class Grafana:
    def __init__(self, settings):
        self.port = settings.get("port", 3301)
        if type(self.port) is not int or not 1 <= self.port <= 65535:
            raise PromotionError("Invalid Grafana origin port")
        self.service = settings.get("service", "bitovp-monitor-prod.service")
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.@-]*\.service", self.service):
            raise PromotionError("Invalid Grafana systemd service")
        self.observability = settings.get("observability", False)
        if type(self.observability) is not bool:
            raise PromotionError("Grafana observability must be a boolean")
        self.file = dashboard_file(settings)
        username = settings.get("admin_username", "admin")
        password = Path(settings["admin_password_file"]).read_bytes().strip()
        if not password or ":" in username:
            raise PromotionError("Invalid Grafana API credentials")
        self.authorization = (
            "Basic " + base64.b64encode(username.encode() + b":" + password).decode()
        )

    def api(self, endpoint, payload=None, extra_headers=None):
        # Keep the authorization header on the loopback origin even if it redirects.
        conn = HTTPConnection("127.0.0.1", self.port, timeout=12)
        try:
            headers = {
                "Authorization": self.authorization,
                "Content-Type": "application/json",
                **(extra_headers or {}),
            }
            conn.request(
                "GET" if payload is None else "POST",
                endpoint,
                body=None if payload is None else json.dumps(payload),
                headers=headers,
            )
            response = conn.getresponse()
            if response.status != 200:
                raise PromotionError(
                    f"Grafana {endpoint} returned HTTP {response.status}"
                )
            return json.load(response)
        finally:
            conn.close()

    def preflight(self, want):
        if self.api(f"/api/datasources/uid/{HEARTBEAT}/health").get("status") != "OK":
            raise PromotionError("Grafana heartbeat datasource is unhealthy")
        queries = postgres_queries(want)
        now = int(time.time() * 1000)
        # The heartbeat role has a small connection limit. Grafana can run
        # targets within one request concurrently, so check them one at a time.
        for query in queries:
            result = (
                self.api(
                    "/api/ds/query",
                    {"queries": [query], "from": str(now - 300_000), "to": str(now)},
                )
                .get("results", {})
                .get(query["refId"], {})
            )
            if result.get("error") or not isinstance(result.get("frames"), list):
                raise PromotionError(
                    f"Grafana heartbeat target {query['refId']} failed"
                )

        if self.observability:
            self.verify_observability(want)

    def verify_observability(self, want):
        payload = observability_probe(want, time.time())
        source = self.api(f"/api/datasources/uid/{ANALYTICS}")
        if (
            datasource({"datasource": source}) != ANALYTICS
            or source.get("access") != "proxy"
            or source.get("jsonData", {}).get("apiKey") != "proxy"
            or source.get("jsonData", {}).get("isAdAnalytics") is not False
        ):
            raise PromotionError("Invalid provisioned Bitmovin playback datasource")
        response = self.api(
            f"/api/datasources/proxy/uid/{ANALYTICS}/analytics/queries/count",
            payload,
            extra_headers={
                "X-Api-Key": "proxy",
                "X-Api-Client": "analytics-grafana-datasource",
            },
        )
        validate_observability_result(response)

    def verify(self, want):
        if self.api("/api/health").get("database") != "ok":
            raise PromotionError("Grafana settings database is unhealthy")
        result = self.api(f"/api/dashboards/uid/{DASHBOARD}")
        meta = result.get("meta", {})
        if (
            meta.get("provisioned") is not True
            or meta.get("provisionedExternalId") != self.file.name
            or content(result.get("dashboard", {})) != content(want)
        ):
            raise PromotionError(
                "Grafana did not load the expected provisioned dashboard"
            )

    def restart(self):
        subprocess.run(
            ["/usr/bin/systemctl", "--user", "restart", self.service],
            check=True,
            timeout=40,
        )

    def wait(self, want):
        deadline = time.monotonic() + 35
        while True:
            try:
                self.verify(want)
                return
            except (OSError, HTTPException, ValueError, PromotionError) as error:
                if time.monotonic() >= deadline:
                    raise PromotionError(
                        "Grafana dashboard failed authenticated readback"
                    ) from error
                time.sleep(1)


def sync_directory(directory):
    directory_fd = os.open(directory, os.O_RDONLY)
    try:
        os.fsync(directory_fd)
    finally:
        os.close(directory_fd)


def replace_file(path, body):
    with tempfile.NamedTemporaryFile(
        dir=path.parent, prefix=".dashboard-", delete=False
    ) as out:
        temporary = Path(out.name)
        try:
            out.write(body)
            out.flush()
            os.fsync(out.fileno())
            os.replace(temporary, path)
            sync_directory(path.parent)
        finally:
            temporary.unlink(missing_ok=True)


def restore(client, backup):
    previous = backup.read_bytes()
    dashboard = provisioned_dashboard(previous)
    replace_file(client.file, previous)
    client.restart()
    client.wait(dashboard)
    backup.unlink()
    sync_directory(backup.parent)


def rollback_file(path):
    # Keep the durable restore point outside Grafana's *.json provisioning.
    return path.with_name(f".{path.stem}.rollback")


def has_rollback(path):
    try:
        mode = path.lstat().st_mode
    except FileNotFoundError:
        return False
    if not stat.S_ISREG(mode):
        raise PromotionError("Grafana rollback evidence is not a regular file")
    return True


def publish(client, want):
    path = client.file
    backup = rollback_file(path)
    if has_rollback(backup):
        restore(client, backup)

    client.preflight(want)
    previous = path.read_bytes()
    if content(provisioned_dashboard(previous)) == content(want):
        client.wait(want)
        return

    replace_file(backup, previous)
    try:
        replace_file(
            path, (json.dumps(want, ensure_ascii=False, indent=2) + "\n").encode()
        )
        client.restart()
        client.wait(want)
        client.preflight(want)
    except (
        OSError,
        HTTPException,
        RuntimeError,
        ValueError,
        subprocess.SubprocessError,
    ):
        restore(client, backup)
        raise
    backup.unlink()
    sync_directory(backup.parent)


def settings_from(config):
    settings = config.get("grafana")
    if settings is None or settings is False:
        return None
    if not isinstance(settings, dict):
        raise PromotionError("Grafana configuration must be an object")
    return settings


def run_as_monitor(settings, **task):
    account = pwd.getpwnam(settings["user"])
    if account.pw_uid == 0:
        raise PromotionError("Use the non-root Grafana service account")
    runtime = f"/run/user/{account.pw_uid}"
    subprocess.run(
        ["/usr/bin/python3", "-I", "-S", str(Path(__file__).resolve())],
        input=json.dumps({"settings": settings, **task}),
        text=True,
        check=True,
        timeout=260,
        cwd="/",
        env={
            "HOME": account.pw_dir,
            "LANG": "C.UTF-8",
            "PATH": "/usr/bin:/bin",
            "XDG_RUNTIME_DIR": runtime,
            "DBUS_SESSION_BUS_ADDRESS": f"unix:path={runtime}/bus",
        },
        user=account.pw_uid,
        group=account.pw_gid,
        extra_groups=[],
    )


def recover(config):
    """Restore an interrupted dashboard replacement, independently of main."""
    settings = settings_from(config)
    if settings is None or not has_rollback(rollback_file(dashboard_file(settings))):
        return
    try:
        run_as_monitor(settings, operation="recover")
    except KeyError:
        raise PromotionError(
            "Grafana rollback is pending and its service account is unavailable"
        ) from None


def recover_dashboard(settings):
    backup = rollback_file(dashboard_file(settings))
    if has_rollback(backup):
        restore(Grafana(settings), backup)
        print("Restored interrupted Grafana dashboard update", flush=True)


def promote(candidate, commit, config):
    """Run the local dashboard promotion under the configured Grafana account."""
    settings = settings_from(config)
    if settings is None:
        return
    release = candidate.resolve(strict=True)
    dashboard = (release / DASHBOARD_SOURCE).resolve(strict=True)
    if not dashboard.is_relative_to(release):
        raise PromotionError("Grafana dashboard escapes the sealed candidate")
    run_as_monitor(settings, operation="promote", dashboard=dashboard.read_text())
    print(f"Grafana dashboard verified for main {commit}", flush=True)


def main():
    try:
        payload = json.load(sys.stdin)
        settings = payload["settings"]
        if payload["operation"] == "recover":
            recover_dashboard(settings)
        elif payload["operation"] == "promote":
            client = Grafana(settings)
            publish(client, render(payload["dashboard"], client.observability))
        else:
            raise PromotionError("Invalid Grafana operator action")
    except (
        OSError,
        ValueError,
        KeyError,
        PromotionError,
        HTTPException,
        subprocess.SubprocessError,
    ) as error:
        detail = (
            str(error) if isinstance(error, PromotionError) else type(error).__name__
        )
        print(f"Grafana promotion failed: {detail}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
