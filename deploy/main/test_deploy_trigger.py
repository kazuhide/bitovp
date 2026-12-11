import fcntl
import io
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import deploy_trigger
import update


class DeployTriggerTest(unittest.TestCase):
    def setUp(self):
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.inbox = self.directory / "inbox"
        self.inbox.mkdir()
        self.pending = self.inbox / "pending"

    def receive(self, request, allowed=True):
        output = io.BytesIO()
        deploy_trigger.receive(
            io.BytesIO(request), output, self.inbox, authorize=lambda: allowed,
        )
        return output.getvalue()

    def test_only_the_fixed_request_can_queue_a_deployment(self):
        for request in (b"", b"bitovp-main-deploy", b"run main\n", b"x" * 4096):
            with self.subTest(request=request[:50]):
                self.assertEqual(self.receive(request), b"")
                self.assertFalse(self.pending.exists())

    def test_valid_request_from_a_different_tailnet_peer_does_not_queue(self):
        self.assertEqual(self.receive(b"bitovp-main-deploy\n", allowed=False), b"")
        self.assertFalse(self.pending.exists())

    def test_authorization_requires_the_exact_tag_from_the_peer_lookup(self):
        for identity, allowed in (
            (b'{"Node":{"Tags":["tag:bitovp-ci-deploy"]}}', True),
            (b'{"Node":{"Tags":["tag:bitovp-ci-deploy","tag:other"]}}', False),
            (b'{"Node":{"Tags":["tag:other"]}}', False),
            (b'{"Node":{}}', False),
            (b'invalid JSON', False),
        ):
            with (
                self.subTest(identity=identity),
                patch.object(deploy_trigger.subprocess, "check_output", return_value=identity) as query,
            ):
                self.assertIs(deploy_trigger.is_deployment_peer(("100.64.1.2", 44971)), allowed)
                self.assertEqual(query.call_args.args[0][-1], "100.64.1.2:44971")
        with patch.object(deploy_trigger.subprocess, "check_output", side_effect=OSError("lookup failed")):
            self.assertFalse(deploy_trigger.is_deployment_peer(("100.64.1.2", 44971)))

    def test_two_requests_share_one_pending_marker(self):
        self.assertEqual(self.receive(b"bitovp-main-deploy\n"), b"QUEUED\n")
        marker = self.pending.stat()
        self.assertEqual(self.receive(b"bitovp-main-deploy\n"), b"QUEUED\n")
        self.assertEqual(self.pending.stat().st_ino, marker.st_ino)
        self.assertEqual(list(self.inbox.iterdir()), [self.pending])

    def test_failed_persistence_is_not_acknowledged(self):
        output = io.BytesIO()
        with patch.object(deploy_trigger.os, "fsync", side_effect=OSError("storage error")):
            with self.assertRaisesRegex(OSError, "storage error"):
                deploy_trigger.receive(
                    io.BytesIO(b"bitovp-main-deploy\n"), output, self.inbox, authorize=lambda: True,
                )
        self.assertEqual(output.getvalue(), b"")

    def test_updater_claims_under_lock_and_leaves_an_arrival_during_deploy(self):
        self.receive(b"bitovp-main-deploy\n")
        state = self.directory

        def deploy(config, *, check_only):
            self.assertFalse(check_only)
            self.assertFalse(self.pending.exists())
            self.assertTrue((state / "trigger-inflight.json").is_file())
            with (state / "lock").open("a") as contender:
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(contender, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(self.receive(b"bitovp-main-deploy\n"), b"QUEUED\n")

        with (
            patch.object(update, "STATE", state),
            patch.object(update, "PENDING_TRIGGER", self.pending),
            patch.object(update.os, "geteuid", return_value=0),
            patch.object(update.os, "umask"),
            patch.object(update, "config_read", return_value={}),
            patch.object(update, "synchronize", side_effect=deploy),
            patch("sys.argv", ["update.py"]),
        ):
            update.main()
        self.assertTrue(self.pending.exists())
        self.assertFalse((state / "trigger-inflight.json").exists())

    def test_interrupted_check_keeps_the_claim_for_a_later_run(self):
        self.receive(b"bitovp-main-deploy\n")
        marker = self.directory / "trigger-inflight.json"
        with (
            patch.object(update, "STATE", self.directory),
            patch.object(update, "PENDING_TRIGGER", self.pending),
            patch.object(update.os, "geteuid", return_value=0),
            patch.object(update.os, "umask"),
            patch.object(update, "config_read", return_value={}),
            patch.object(update, "synchronize", side_effect=[OSError("GitHub unavailable"), None]),
            patch("sys.argv", ["update.py"]),
        ):
            with self.assertRaisesRegex(OSError, "GitHub unavailable"):
                update.main()
            self.assertFalse(self.pending.exists())
            self.assertTrue(marker.exists())
            update.main()
        self.assertFalse(marker.exists())

    def test_read_only_eligibility_check_leaves_the_pending_request(self):
        self.receive(b"bitovp-main-deploy\n")
        with (
            patch.object(update, "STATE", self.directory),
            patch.object(update, "PENDING_TRIGGER", self.pending),
            patch.object(update.os, "geteuid", return_value=0),
            patch.object(update.os, "umask"),
            patch.object(update, "config_read", return_value={}),
            patch.object(update, "synchronize") as synchronize,
            patch("sys.argv", ["update.py", "--check"]),
        ):
            update.main()
        synchronize.assert_called_once_with({}, check_only=True)
        self.assertTrue(self.pending.exists())
