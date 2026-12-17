import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

import workload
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

    def check(self, extensions=None, extra=()):
        output = "\n".join(map(json.dumps, (self.rows, self.later, {"VodClipOperation": 0}, 0, self.direct, *extra)))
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

    def test_live_run_witness_is_stable_only_for_empty_new_columns(self):
        sql = ("WITH audited_error_pairs AS (SELECT " + workload.CHANNEL_WITNESS_FIELDS
               + ",to_jsonb(r) - ARRAY['legacyProvisionAdmissionAt'] AND proof.at<CURRENT_TIMESTAMP)\n"
               + workload.LEGACY_VOD_QUERY + "COMMIT;")
        self.assertNotIn("lastHeartbeatPushAt", workload.database_query(sql, self.ledger))
        ledger = self.ledger | {"20261211141000_heartbeat_observation_source": "b" * 64}
        projection = workload.database_query(sql, ledger)
        self.assertIn('r."lastHeartbeatPushAt" IS NULL AND r."lastHeartbeatPushWebhookId" IS NULL', projection)
        self.assertIn("ELSE to_jsonb(r)", projection)
        self.assertIn('r."archivedRtmpAttempt"=0', projection)
        self.assertIn('cardinality(r."previousProviderEncodingIds")=0', projection)
        self.assertIn('a.at>=proof.at AND a.id<>proof.id', projection)
        with self.assertRaisesRegex(DeploymentDeferred, "WORKLOAD_SQL_REVISION"):
            workload.database_query(sql.replace("to_jsonb(r)", "unrecognized"), ledger)

    def test_prior_error_evidence_requires_exact_supplement_and_current_audit(self):
        packet = (workload.LEGACY_VOD_QUERY + workload.CHANNEL_WITNESS_FIELDS
                  + " AND proof.at<CURRENT_TIMESTAMP\nUNION ALL SELECT witness FROM audited_error_pairs\n"
                  + "UNION ALL SELECT witness FROM audited_error_pairs\nCOMMIT;")
        self.assertNotIn("prior-error", workload.database_query(packet, self.ledger))
        query = workload.database_query(packet, self.ledger, historical_runs=True)
        self.assertEqual(query.count("prior-error"), 1)
        self.assertEqual(query.count('a.at>=proof.at AND a.id<>proof.id'), 2)
        self.assertEqual(query.count('other.id<>c.id'), 2)
        self.assertEqual(query.count('creator.at BETWEEN r."createdAt" AND least('), 2)
        self.assertEqual(query.count('ANY(other."previousProviderEncodingIds")'), 2)
        self.assertEqual(query.count("OR a.path='/encoding/encodings/'"), 2)
        self.assertIn("JOIN audited_error_pairs", query)
        self.assertIn('proof.response->>\'runId\'=r.id::text', query)
        self.assertIn('r."providerStatus"::text', query)
        with self.assertRaisesRegex(DeploymentDeferred, "WORKLOAD_SQL_REVISION"):
            workload.database_query(packet.replace("UNION ALL", "UNION", 1), self.ledger, historical_runs=True)

        self.counts["LiveChannelRun"] = 1
        self.rows["qualifiedTerminalStops"]["LiveChannelRun"] = ["a" * 64]
        for extensions in (None, {"LiveChannel": {"a" * 64}}, {"LiveChannelRun": {"b" * 64}}):
            with self.assertRaisesRegex(DeploymentDeferred, "DATABASE_ACTIVE_WORK"):
                self.check(extensions)
        self.check({"LiveChannelRun": {"a" * 64}})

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

    def test_qc_uses_the_applied_schema_and_requires_idle_evidence(self):
        self.assertEqual(workload.file_qc_query(self.ledger), "")
        self.ledger[workload.FILE_QC] = "b" * 64
        self.rows.update(migrationCount=len(self.ledger), migrationChecksums=self.ledger.copy())
        query = workload.file_qc_query(self.ledger)
        for table in ('"FileQcJob"', '"RemediationJob"'):
            self.assertIn(table, query)
        self.assertNotIn('"fileQcPublicationPhase"', query)
        self.assertIn('"fileQcPublicationPhase"', workload.file_qc_query(self.ledger | {workload.PUBLICATION: "c" * 64}))
        self.check(extra=(False,))
        for missing_or_busy in ((), (0,), (None,), (True,), (False, False)):
            with self.subTest(value=missing_or_busy), self.assertRaisesRegex(
                DeploymentDeferred, "FILE_QC_WORKLOAD|DATABASE_WORKLOAD_INCOMPLETE",
            ):
                self.check(extra=missing_or_busy)


class QueueVocabularyTest(unittest.TestCase):
    def test_checked_in_release_and_predecessor_are_recognized_exactly(self):
        root = Path(__file__).resolve().parents[2]
        self.assertEqual(workload.queue_vocabulary(root), workload.CURRENT_QUEUES)
        with tempfile.TemporaryDirectory() as directory:
            release = Path(directory)
            path = release / "packages/core/src/queues.ts"
            path.parent.mkdir(parents=True)
            declaration = (root / "packages/core/src/queues.ts").read_text()
            inbox = 'verifiedWebhook: "verified-webhook-inbox",'
            path.write_text(declaration.replace(inbox, ""))
            self.assertEqual(workload.queue_vocabulary(release), workload.LEGACY_QUEUES)
            for invalid in (inbox + "\n" + inbox, inbox + '\nadded: "queue-v2",', "more: 'extra',",
                            "other: \"verified-webhook-inbox\",", "...otherQueues,"):
                path.write_text(declaration.replace(inbox, invalid))
                with self.subTest(invalid=invalid), self.assertRaisesRegex(DeploymentDeferred, "QUEUE_VOCABULARY"):
                    workload.queue_vocabulary(release)

    def test_scanner_must_be_provisioned_and_pinned_before_either_release_needs_it(self):
        legacy, current = workload.LEGACY_QUEUES, workload.CURRENT_QUEUES
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            scanner = root / "queue-drain-inbox.mjs"
            data = {"queue-drain.mjs": b"legacy", scanner.name: b"inbox"}
            guard = {"pinned": lambda name, digest: data[name]}
            with patch.object(workload, "LEGACY_SCANNER", hashlib.sha256(b"legacy").hexdigest()), \
                    patch.object(workload, "INBOX_SCANNER", hashlib.sha256(b"inbox").hexdigest()), \
                    patch.object(workload, "protected_file") as protected:
                self.assertEqual(workload.queue_scanner(root, guard, legacy), (b"legacy", set(legacy.values())))
                with self.assertRaisesRegex(DeploymentDeferred, "QUEUE_INBOX_SCANNER_REQUIRED"):
                    workload.queue_scanner(root, guard, current)
                scanner.touch()
                for bindings in (legacy, current):
                    self.assertEqual(workload.queue_scanner(root, guard, bindings), (b"inbox", set(current.values())))
                    protected.assert_called_with(scanner)
                data[scanner.name] += b"!"
                with self.assertRaisesRegex(DeploymentDeferred, "QUEUE_SCANNER_REVISION"):
                    workload.queue_scanner(root, guard, current)

    def test_sweeps_scanner_requires_the_full_protected_chain_even_on_rollback(self):
        legacy, current = workload.LEGACY_QUEUES, workload.CURRENT_QUEUES
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            first = root / "queue-drain.mjs"
            inbox = root / "queue-drain-inbox.mjs"
            sweeps = root / "queue-drain-sweeps.mjs"
            counters = root / "queue-drain-counters.mjs"
            guard = {"pinned": lambda name, digest: (root / name).read_bytes()}

            def protected(path):
                workload.require(not path.is_symlink(), "WORKLOAD_PACKET_PATH")

            first.write_bytes(b"legacy")
            sweeps.write_bytes(b"sweeps")
            with patch.object(workload, "LEGACY_SCANNER", hashlib.sha256(b"legacy").hexdigest()), \
                    patch.object(workload, "INBOX_SCANNER", hashlib.sha256(b"inbox").hexdigest()), \
                    patch.object(workload, "SWEEP_SCANNER", hashlib.sha256(b"sweeps").hexdigest()), \
                    patch.object(workload, "COUNTER_SCANNER", hashlib.sha256(b"counters").hexdigest()), \
                    patch.object(workload, "protected_file", side_effect=protected):
                for bindings in (legacy, current):
                    with self.assertRaisesRegex(DeploymentDeferred, "QUEUE_INBOX_SCANNER_REQUIRED"):
                        workload.queue_scanner(root, guard, bindings)
                inbox.write_bytes(b"inbox")
                for bindings in (legacy, current):
                    self.assertEqual(workload.queue_scanner(root, guard, bindings), (b"sweeps", set(current.values())))
                counters.write_bytes(b"counters")
                for bindings in (legacy, current):
                    self.assertEqual(workload.queue_scanner(root, guard, bindings), (b"counters", set(current.values())))
                sweeps.unlink()
                with self.assertRaisesRegex(DeploymentDeferred, "QUEUE_SWEEP_SCANNER_REQUIRED"):
                    workload.queue_scanner(root, guard, legacy)
                inbox.unlink()
                with self.assertRaisesRegex(DeploymentDeferred, "QUEUE_INBOX_SCANNER_REQUIRED"):
                    workload.queue_scanner(root, guard, legacy)
                inbox.write_bytes(b"inbox")
                sweeps.write_bytes(b"sweeps")
                for path in (first, inbox, sweeps, counters):
                    original = path.read_bytes()
                    path.write_bytes(b"drift")
                    with self.subTest(drift=path.name), self.assertRaisesRegex(DeploymentDeferred, "QUEUE_SCANNER_REVISION"):
                        workload.queue_scanner(root, guard, legacy)
                    path.unlink()
                    path.symlink_to(root / "missing")
                    with self.subTest(link=path.name), self.assertRaisesRegex(DeploymentDeferred, "WORKLOAD_PACKET_PATH"):
                        workload.queue_scanner(root, guard, current)
                    path.unlink()
                    path.write_bytes(original)

    def test_both_directions_scan_the_union_and_refuse_incomplete_results(self):
        legacy, current = workload.LEGACY_QUEUES, workload.CURRENT_QUEUES
        root = Path("/fixture")
        for before, target in ((legacy, current), (current, legacy)):
            with self.subTest(before=len(before)), \
                    patch.object(workload, "queue_vocabulary", side_effect=[before.copy(), target.copy()]), \
                    patch.object(workload, "protected_file", side_effect=lambda path: path), \
                    patch.object(workload.runpy, "run_path", return_value={"pinned": Mock(return_value=b"sql")}), \
                    patch.object(workload, "database_query"), patch.object(workload, "qualified_database"), \
                    patch.object(workload.pwd, "getpwnam", return_value=Mock(pw_uid=123, pw_gid=456)), \
                    patch.object(workload, "queue_scanner", return_value=(b"packet", set(current.values()))) as scan, \
                    patch.object(workload.subprocess, "run", return_value=Mock(
                        returncode=0, stdout=json.dumps({"queues": list(legacy.values())}))), \
                    self.assertRaisesRegex(DeploymentDeferred, "QUEUE_WORKLOAD_UNKNOWN"):
                workload.check(root, {}, {"workload_guard": root / "guard.py"}, Mock(),
                               "redis://127.0.0.1", paired_release=Path("/candidate"))
            self.assertEqual(scan.call_args.args[-1], current)
