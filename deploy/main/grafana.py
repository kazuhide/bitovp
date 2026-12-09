#!/usr/bin/env python3
"""Publish the provisioned Live dashboard using the site's existing Grafana service."""

import base64
from collections import defaultdict
from http.client import HTTPConnection, HTTPException
import json
import os
from pathlib import Path
import pwd
import re
import subprocess
import sys
import tempfile
import time

HEARTBEAT = "bitovp-heartbeat"
ANALYTICS = "bitovp-analytics"
DASHBOARD = "bitovp-live"
DASHBOARD_SOURCE = Path("deploy/observability/dashboards") / f"{DASHBOARD}.json"


class PromotionError(RuntimeError):
    pass


def datasource(model):
    return (model.get("datasource") or {}).get("uid")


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


def render(source, observability):
    body = json.loads(source)
    if body.get("uid") != DASHBOARD or body.get("editable") is not False:
        raise PromotionError("Invalid provisioned Grafana dashboard identity")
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

    variables = {
        "channel": "00000000-0000-0000-0000-000000000000",
        "run": "00000000-0000-0000-0000-000000000000",
    }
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
        self.file = Path(settings["dashboard"])
        username = settings.get("admin_username", "admin")
        password = Path(settings["admin_password_file"]).read_bytes().strip()
        if not password or ":" in username:
            raise PromotionError("Invalid Grafana API credentials")
        self.authorization = (
            "Basic " + base64.b64encode(username.encode() + b":" + password).decode()
        )

    def api(self, endpoint, payload=None):
        # Keep the authorization header on the loopback origin even if it redirects.
        conn = HTTPConnection("127.0.0.1", self.port, timeout=12)
        try:
            headers = {
                "Authorization": self.authorization,
                "Content-Type": "application/json",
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
        if self.observability:
            self.api(f"/api/datasources/uid/{ANALYTICS}")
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
    dashboard = json.loads(previous)
    replace_file(client.file, previous)
    client.restart()
    client.wait(dashboard)
    backup.unlink()
    sync_directory(backup.parent)


def publish(client, want):
    path = client.file
    # Grafana only watches .json files. Keep a durable restore point until
    # authenticated readback proves the new file was provisioned.
    backup = path.with_name(f".{path.stem}.rollback")
    if backup.exists():
        restore(client, backup)

    client.preflight(want)
    previous = path.read_bytes()
    if content(json.loads(previous)) == content(want):
        client.wait(want)
        return

    replace_file(backup, previous)
    try:
        replace_file(
            path, (json.dumps(want, ensure_ascii=False, indent=2) + "\n").encode()
        )
        client.restart()
        client.wait(want)
    except (OSError, RuntimeError, subprocess.SubprocessError):
        restore(client, backup)
        raise
    backup.unlink()
    sync_directory(backup.parent)


def promote(candidate, commit, config):
    """Run the local dashboard promotion under the configured Grafana account."""
    settings = config.get("grafana")
    if settings is None or settings is False:
        return
    if not isinstance(settings, dict):
        raise PromotionError("Grafana configuration must be an object")
    account = pwd.getpwnam(settings["user"])
    if account.pw_uid == 0:
        raise PromotionError("Use the non-root Grafana service account")
    release = candidate.resolve(strict=True)
    dashboard = (release / DASHBOARD_SOURCE).resolve(strict=True)
    if not dashboard.is_relative_to(release):
        raise PromotionError("Grafana dashboard escapes the sealed candidate")
    runtime = f"/run/user/{account.pw_uid}"
    subprocess.run(
        ["/usr/bin/python3", "-I", "-S", str(Path(__file__).resolve())],
        input=json.dumps({"settings": settings, "dashboard": dashboard.read_text()}),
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
    print(f"Grafana dashboard verified for main {commit}", flush=True)


def main():
    try:
        payload = json.load(sys.stdin)
        settings = payload["settings"]
        client = Grafana(settings)
        publish(client, render(payload["dashboard"], client.observability))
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
