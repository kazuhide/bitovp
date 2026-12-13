"""Receive a signed GitHub completion on one systemd-accepted loopback connection."""
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import socket
import sqlite3
import sys

from deploy_trigger import INBOX, enqueue
from qualify_event import REPOSITORY, candidate

REPOSITORY_ID = 1424464142
ROUTE = "/hooks/bitovp/workflow-run"
MAX_BODY = 1024 * 1024
FRESHNESS = timedelta(minutes=10)


def read_delivery(stream, key):
    line = stream.readline(256)
    if line not in (f"POST {ROUTE} HTTP/1.1\r\n".encode(), f"POST {ROUTE} HTTP/1.0\r\n".encode()):
        raise ValueError
    headers = {}
    remaining = 32768
    while True:
        line = stream.readline(remaining)
        remaining -= len(line)
        if remaining <= 0 or not line.endswith(b"\r\n"):
            raise ValueError
        if line == b"\r\n":
            break
        name, colon, value = line[:-2].partition(b":")
        if not colon or not re.fullmatch(rb"[A-Za-z0-9_-]+", name):
            raise ValueError
        name = name.lower()
        if name in headers:
            raise ValueError
        headers[name] = value.strip()
    size = headers.get(b"content-length", b"")
    if (not re.fullmatch(rb"[1-9][0-9]{0,6}", size) or int(size) > MAX_BODY
            or headers.get(b"content-type", b"").split(b";")[0].lower() != b"application/json"
            or b"transfer-encoding" in headers or b"content-encoding" in headers):
        raise ValueError
    body = stream.read(int(size))
    if len(body) != int(size):
        raise ValueError
    signature = b"sha256=" + hmac.new(key, body, hashlib.sha256).hexdigest().encode()
    if not hmac.compare_digest(signature, headers.get(b"x-hub-signature-256", b"")):
        raise ValueError
    event = json.loads(body.decode("utf-8"))
    if not isinstance(event, dict):
        raise ValueError
    return headers.get(b"x-github-event"), event


def matches(repository):
    return (isinstance(repository, dict) and repository.get("full_name") == REPOSITORY
            and repository.get("id") == REPOSITORY_ID)


def completion(event, now):
    run = event.get("workflow_run")
    # A workflow can fail after its required jobs passed. Only the host
    # can decide whether all required checks for current main are green.
    if (not matches(event.get("repository")) or not isinstance(run, dict)
            or not matches(run.get("head_repository"))
            or not isinstance(run.get("name"), str)
            or not candidate("workflow_run", event, "refs/heads/main", None)):
        return None
    identity = (run.get("id"), run.get("run_attempt"))
    timestamp = run.get("updated_at")
    if (not all(type(n) is int and 0 < n < 2**63 for n in identity)
            or not isinstance(timestamp, str)):
        return None
    updated = datetime.fromisoformat(timestamp)
    if updated.tzinfo is None or not -timedelta(seconds=60) <= now - updated <= FRESHNESS:
        return None
    return identity


def queue_once(inbox, identity, now):
    # Deduplicate on signed fields. A failed queue write rolls the claim back.
    db = sqlite3.connect(inbox / "workflow-runs.sqlite", timeout=2, isolation_level=None)
    try:
        db.execute("BEGIN IMMEDIATE")
        db.execute("CREATE TABLE IF NOT EXISTS runs (run INTEGER, attempt INTEGER, "
                   "expires INTEGER, PRIMARY KEY(run,attempt))")
        db.execute("DELETE FROM runs WHERE expires < ?", (int(now.timestamp()),))
        added = db.execute("INSERT OR IGNORE INTO runs VALUES(?,?,?)",
                           (*identity, int((now + 2 * FRESHNESS).timestamp()))).rowcount
        if added:
            enqueue(inbox)
        db.commit()
        return 202 if added else 204
    finally:
        db.close()


def handle(connection, inbox, key, now):
    connection.settimeout(5)
    try:
        with connection.makefile("rb") as stream:
            kind, event = read_delivery(stream, key)
        identity = completion(event, now) if kind == b"workflow_run" else None
        status = queue_once(inbox, identity, now) if identity else 204
    except (ValueError, OverflowError, RecursionError):
        status = 400
    except (OSError, sqlite3.Error):
        status = 503
    reason = {202: "Accepted", 204: "No Content", 400: "Bad Request", 503: "Service Unavailable"}
    connection.sendall(f"HTTP/1.1 {status} {reason[status]}\r\nConnection: close\r\n\r\n".encode())


if __name__ == "__main__":
    secret = (Path(os.environ["CREDENTIALS_DIRECTORY"]) / "webhook").read_bytes().removesuffix(b"\n")
    if not re.fullmatch(rb"[0-9a-f]{64}", secret):
        raise SystemExit("Invalid webhook credential")
    with socket.fromfd(sys.stdin.fileno(), socket.AF_INET, socket.SOCK_STREAM) as client:
        if client.getpeername()[0] != "127.0.0.1":
            raise SystemExit("Expected a loopback proxy")
        handle(client, INBOX, secret, datetime.now(timezone.utc))
