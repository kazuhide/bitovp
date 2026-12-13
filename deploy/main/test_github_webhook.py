"""Loopback tests for the optional workflow completion receiver."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import hmac
import json
from pathlib import Path
import socket
import tempfile
import unittest
from unittest.mock import patch

import github_webhook as hook


class WorkflowTest(unittest.TestCase):
    def setUp(self):
        self.inbox = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.pending = self.inbox / "pending"
        self.now = datetime(2026, 12, 1, tzinfo=timezone.utc)
        self.key = b"e" * 64
        self.repo = {"full_name": hook.REPOSITORY, "id": hook.REPOSITORY_ID}
        self.run = {
            "name": "CI", "id": 200, "run_attempt": 1, "event": "push",
            "updated_at": self.now.isoformat(), "status": "completed", "conclusion": "success",
            "head_branch": "main", "head_sha": "a" * 40, "head_repository": self.repo,
        }
        self.event = {"repository": self.repo, "action": "completed", "workflow_run": self.run}

    def request(self, event=None, *, body=None, kind="workflow_run", signature=None, extra="",
                path=hook.ROUTE):
        if body is None:
            body = json.dumps(self.event if event is None else event, ensure_ascii=False).encode()
        if signature is None:
            signature = "sha256=" + hmac.new(self.key, body, sha256).hexdigest()
        request = (f"POST {path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\n"
                   f"Content-Length: {len(body)}\r\nX-GitHub-Event: {kind}\r\n"
                   f"X-Hub-Signature-256: {signature}\r\n{extra}\r\n").encode() + body
        client, server = socket.socketpair()
        with client, server:
            client.settimeout(2)
            client.sendall(request)
            client.shutdown(socket.SHUT_WR)
            hook.handle(server, self.inbox, self.key, self.now)
            return int(client.recv(512).split()[1])

    def test_accept_once_per_signed_attempt_and_retry_after_write_failure(self):
        with patch.object(hook, "enqueue", side_effect=OSError):
            self.assertEqual(self.request(), 503)
        self.assertEqual(self.request(), 202)
        self.assertEqual(self.pending.read_bytes(), b"")
        self.pending.unlink()  # already consumed by the operator
        self.assertEqual(self.request(), 204)
        self.assertFalse(self.pending.exists())
        self.run["run_attempt"] += 1
        self.assertEqual(self.request(), 202)
        self.assertTrue(self.pending.is_file())

    def test_completed_pages_failure_wakes_host_to_check_required_site_job(self):
        # The optional publishing step can fail after the required site-check.
        self.run.update(name="Pages", conclusion="failure")
        self.assertEqual(self.request(), 202)
        self.assertTrue(self.pending.is_file())

    def test_concurrent_redelivery_queues_once(self):
        with ThreadPoolExecutor(max_workers=4) as workers:
            results = list(workers.map(lambda _: self.request(), range(6)))
        self.assertEqual(sorted(results), [202] + [204] * 5)
        self.assertTrue(self.pending.exists())

    def test_signed_ping_and_irrelevant_deliveries_do_not_queue(self):
        self.assertEqual(self.request({"repository": self.repo}, kind="ping"), 204)
        for field, value in (
            ("status", "requested"), ("name", "other"),
            ("head_branch", "topic"), ("event", "pull_request"), ("head_sha", "a"),
            ("head_repository", {**self.repo, "id": 1}), ("run_attempt", 0), ("id", True),
            ("head_repository", None), ("head_repository", {**self.repo, "full_name": "owner/fork"}),
            ("updated_at", (self.now - timedelta(minutes=11)).isoformat()),
            ("updated_at", (self.now + timedelta(minutes=5)).isoformat()),
            ("updated_at", "bad"), ("updated_at", self.now.replace(tzinfo=None).isoformat()),
        ):
            with self.subTest(field=field, value=value):
                self.assertNotEqual(self.request({**self.event, "workflow_run": {**self.run, field: value}}), 202)
        for field, value in (("repository", {"id": 5}), ("action", "requested"), ("workflow_run", [])):
            self.assertNotEqual(self.request({**self.event, field: value}), 202)
        self.assertFalse(self.pending.exists())

    def test_only_signed_unambiguous_bounded_json_can_queue(self):
        for kwargs in ({"signature": "sha256=" + "0" * 64}, {"extra": "Content-Length: 1\r\n"},
                       {"extra": "X-Hub-Signature-256: fake\r\n"}, {"extra": "Transfer-Encoding: chunked\r\n"},
                       {"body": b'{'}, {"body": b"[]"}, {"path": hook.ROUTE + "/next"}):
            self.assertGreaterEqual(self.request(**kwargs), 400)
        with patch.object(hook, "MAX_BODY", 32):
            self.assertGreaterEqual(self.request(), 400)
        self.assertFalse(self.pending.exists())


if __name__ == "__main__":
    unittest.main()
