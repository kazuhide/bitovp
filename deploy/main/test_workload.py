import json
import unittest

from workload import DeploymentDeferred, qualified_database


class WorkloadTest(unittest.TestCase):
    def setUp(self):
        self.ledger = {"20261208100000_live_origin_playback": "a" * 64}
        self.counts = {"LiveChannel": 1, "LiveChannelRun": 0, "LiveEffectClaim": 2}
        self.counts.update({f"TestResource{index}": 0 for index in range(17)})
        self.rows = {
            "schema": "bitovp-worker-resource-drain-v1",
            "database": "bitovp",
            "migrationCount": 1,
            "migrationChecksums": self.ledger.copy(),
            "failedMigration": 0,
            "counts": self.counts,
            "qualifiedTerminalStops": {"LiveChannel": ["terminal"], "LiveChannelRun": []},
            "historicalStops": {"rawOpenClaimCount": 2, "rawAmbiguousCount": 2},
        }
        self.later = dict.fromkeys(
            (
                "LiveStopNotification", "LiveRunStopNotification",
                "EncodingResourceRemoval", "NativeCodecConfiguration",
                "NativeEncodingOperation", "DnsMappingWriteFence",
            ),
            0,
        )
        self.guard = {
            "qualify_terminal_stops": lambda witness, counts: {"LiveChannel": 1},
            "qualify_historical": lambda rows: self.history.append(rows),
        }
        self.direct = {"LiveChannel": [], "LiveChannelRun": []}
        self.history = []

    def check(self, extensions=None):
        output = "\n".join(map(json.dumps, (self.rows, self.later, {"VodClipOperation": 0}, 0, self.direct)))
        qualified_database(output, self.ledger, self.guard, extensions)

    def test_historical_witnesses_are_revalidated_with_dynamic_ledger(self):
        self.check()
        self.assertEqual(self.history, [self.rows["historicalStops"]])

    def test_new_active_live_channel_defers(self):
        self.counts["LiveChannel"] += 1
        with self.assertRaisesRegex(DeploymentDeferred, "DATABASE_ACTIVE_WORK"):
            self.check()

    def test_failed_migration_or_ledger_drift_defers(self):
        self.rows["failedMigration"] = 1
        with self.assertRaisesRegex(DeploymentDeferred, "DATABASE_MIGRATIONS_MISMATCH"):
            self.check()
        self.rows["failedMigration"] = 0
        self.rows["migrationChecksums"].clear()
        with self.assertRaisesRegex(DeploymentDeferred, "DATABASE_MIGRATIONS_MISMATCH"):
            self.check()

    def test_new_native_work_defers(self):
        self.later["NativeEncodingOperation"] = 1
        with self.assertRaisesRegex(DeploymentDeferred, "DATABASE_ACTIVE_WORK"):
            self.check()

    def test_supplemental_witness_only_qualifies_exact_returned_row(self):
        self.counts["LiveChannel"] += 1
        self.rows["qualifiedTerminalStops"]["LiveChannel"].append("later-terminal")
        self.check({"LiveChannel": {"later-terminal"}})
        with self.assertRaisesRegex(DeploymentDeferred, "DATABASE_ACTIVE_WORK"):
            self.check({"LiveChannel": {"different-terminal"}})

    def test_direct_finished_proof_must_match_terminal_row_witness(self):
        self.counts["LiveChannel"] += 1
        self.rows["qualifiedTerminalStops"]["LiveChannel"].append("b" * 64)
        self.direct["LiveChannel"] = ["c" * 64]
        with self.assertRaisesRegex(DeploymentDeferred, "DATABASE_ACTIVE_WORK"):
            self.check()
        self.direct["LiveChannel"] = ["b" * 64]
        self.check()

    def test_unexpected_historical_witnesses_are_not_accepted(self):
        def reject(_rows):
            raise RuntimeError("HISTORICAL_IDENTITY_OR_FENCE_DRIFT")

        self.guard["qualify_historical"] = reject
        with self.assertRaisesRegex(DeploymentDeferred, "HISTORICAL_IDENTITY_OR_FENCE_DRIFT"):
            self.check()
