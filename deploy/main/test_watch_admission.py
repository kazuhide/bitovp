"""Regression coverage for the native watch-folder admission fence."""

from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest

import watch_admission


CLIENT = """
from pathlib import Path
import sys

mode, log = sys.argv[1:3]
def record(message):
    with Path(log).open("a") as output:
        output.write(message + "\\n")

held = False
checks = 0
for line in sys.stdin:
    if line.startswith("LOCK TABLE"):
        record(line.strip())
        if mode == "busy":
            sys.exit(3)
        held = True
    if line.startswith("SELECT"):
        checks += 1
        if not held or mode == "lost" and checks > 1:
            print("watch-admission-lost", flush=True)
        else:
            print("watch-admission-held", flush=True)
record("session closed")
"""


class WatchAdmissionTests(unittest.TestCase):
    def setUp(self):
        root = TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.log = Path(root.name) / "client.log"

    def command(self, mode):
        return [sys.executable, "-I", "-c", CLIENT, mode, str(self.log)]

    def test_holds_exclusive_lock_until_context_exit(self):
        with watch_admission.hold(self.command("held")) as verify:
            verify()
            statements = self.log.read_text().splitlines()
            self.assertEqual(len(statements), 1)
            self.assertTrue(statements[0].endswith("IN EXCLUSIVE MODE NOWAIT;"))
            for table in (
                "DnsMappingWriteFence", "EncodingJob", "EncodingResourceRemoval",
                "LiveChannel", "LiveEffectClaim", "NativeCodecConfiguration",
                "NativeEncodingOperation", "StorageInspection", "VodClipOperation", "WatchRule",
            ):
                self.assertIn(f'ONLY public."{table}"', statements[0])
        self.assertTrue(self.log.read_text().endswith("session closed\n"))

    def test_busy_lock_never_admits_worker_stop(self):
        with self.assertRaises(watch_admission.DeploymentDeferred):
            with watch_admission.hold(self.command("busy")):
                self.fail("Entered worker stop while a watch claim held the table")

    def test_failed_verification_prevents_worker_stop_and_closes_session(self):
        with self.assertRaises(watch_admission.DeploymentDeferred):
            with watch_admission.hold(self.command("lost")) as verify:
                verify()
                self.fail("Worker stop continued after the lock disappeared")
        self.assertTrue(self.log.read_text().endswith("session closed\n"))


if __name__ == "__main__":
    unittest.main()
