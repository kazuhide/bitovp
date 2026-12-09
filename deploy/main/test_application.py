from contextlib import ExitStack
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

import application
from application import DeploymentDeferred, digest, migration_plan


class MigrationPlanTest(unittest.TestCase):
    def test_existing_live_migrations_are_additive(self):
        migrations = Path(__file__).resolve().parents[2] / application.MIGRATIONS
        names = ("20261205232000_initial_live_provision_request", "20261208100000_live_origin_playback")
        target = {name: migrations / name / "migration.sql" for name in names}
        expected, pending = migration_plan({}, target, {})
        self.assertEqual(len(pending), 2)
        self.assertEqual(migration_plan({}, target, expected), (expected, []))

    def test_changed_or_destructive_migration_defers(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "migration.sql"
            path.write_text('ALTER TABLE "Example" DROP COLUMN "existing";\n')
            with self.assertRaisesRegex(DeploymentDeferred, "explicit upgrade"):
                migration_plan({}, {"new": path}, {})
            with self.assertRaisesRegex(DeploymentDeferred, "history differs"):
                migration_plan({"old": "a" * 64}, {"old": path}, {"old": "a" * 64})

    def test_partially_applied_compatible_history_is_a_prefix(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "migration.sql"
            path.write_text('ALTER TABLE "Example" ADD COLUMN "new" TIMESTAMP(3);\n')
            paths = {"old": path, "first": path, "second": path}
            value = digest(path)
            target, pending = migration_plan({"old": value}, paths, {"old": value, "first": value})
            self.assertEqual(len(target), 3)
            self.assertEqual(len(pending), 1)
            with self.assertRaisesRegex(DeploymentDeferred, "history differs"):
                migration_plan({"old": value}, paths, {"old": value, "second": value})


class ActivationTest(unittest.TestCase):
    def setUp(self):
        resources = ExitStack()
        self.addCleanup(resources.close)
        temp = Path(resources.enter_context(tempfile.TemporaryDirectory()))
        self.app = application.Application.__new__(application.Application)
        self.app.state = temp
        self.app.config = {"upgrade_db": True}
        self.app.journal = temp / "application-cutover.json"
        self.app.user = object()
        self.app.db = Mock()
        self.commit = "c" * 40
        self.before = Path("/opt/bitovp/maintenance-releases/v1.4.1-6203018192b6")
        self.target = self.before.parent / ("main-" + self.commit)
        self.views = {role: self.view(role, self.before, True) for role in application.ROLES}
        self.events = []
        self.overlays = dict.fromkeys(application.ROLES)
        self.sql = temp / "migration.sql"
        self.sql.write_text('ALTER TABLE "Example" ADD COLUMN "new" TIMESTAMP(3);\n')
        self.migrations = {"old": self.sql}
        self.app.db.ledger.return_value = {"old": digest(self.sql)}
        self.app.payload = Mock(return_value={"revision": self.commit})
        self.app.verify = Mock(return_value=True)
        self.app.process_proof = Mock(return_value=True)
        self.app.overlay = Mock(return_value=Path("/unused"))
        self.app.original_overlay = lambda role: self.overlays[role]
        self.app.choose_overlay = self.choose_overlay
        self.app.desired_overlay = lambda role, root, env: self.commit
        self.app.start = self.start
        self.app.stop = self.stop
        self.app.db.sql = Mock()
        self.monitor = Mock()
        for name, replacement in {
            "unit_view": self.get_view,
            "source_revision": lambda root: self.commit if root == self.target else application.LEGACY_RELEASE,
            "unit_root": lambda role, view: Path(view["WorkingDirectory"]).parent.parent,
            "process_environment": lambda *args: {
                "REDIS_URL": "redis://127.0.0.1:6379", "DATABASE_URL": "postgres://127.0.0.1/bitovp",
            },
            "migration_files": lambda root: self.migrations if root == self.target else {"old": self.sql},
            "read_root_file": Path.read_bytes,
            "prepare_runtime": Mock(),
            "candidate_engine": lambda root: root / "engine",
            "systemctl": self.systemctl,
            "worker_ready": Mock(return_value=True),
            "wait_for": self.wait,
        }.items():
            resources.enter_context(patch.object(application, name, replacement))
        resources.enter_context(patch.object(application.workload, "queue_vocabulary"))
        self.guard = resources.enter_context(patch.object(application.workload, "check"))
        resources.enter_context(patch.object(application, "migration_settings", return_value=b"private"))

    @staticmethod
    def view(role, root, active):
        return {
            "ActiveState": "active" if active else "inactive", "MainPID": "1000" if active else "0",
            "WorkingDirectory": str(root / "apps" / role), "DropInPaths": "",
        }

    def get_view(self, role):
        return self.views[role].copy()

    def stop(self, role):
        self.events.append(("stop", role))
        self.views[role]["ActiveState"] = "inactive"
        self.views[role]["MainPID"] = "0"

    def start(self, role):
        if self.views[role]["ActiveState"] != "active":
            self.events.append(("start", role))
            root = self.target if self.overlays[role] else self.before
            self.views[role] = self.view(role, root, True)

    def choose_overlay(self, role, permit, new):
        if self.overlays[role] not in permit:
            raise RuntimeError("unexpected overlay")
        self.overlays[role] = new

    def systemctl(self, *args):
        if args == ("daemon-reload",):
            for role in application.ROLES:
                root = self.target if self.overlays[role] else self.before
                self.views[role]["WorkingDirectory"] = str(root / "apps" / role)

    def wait(self, check, reason):
        if not check():
            raise RuntimeError(reason)

    def activate(self):
        self.app.activate(self.target, self.commit, self.monitor)

    def test_web_closes_admission_before_worker_stop_and_no_backup_without_migrations(self):
        self.activate()
        self.assertEqual(self.events, [("stop", "web"), ("stop", "worker"),
                                       ("start", "worker"), ("start", "web")])
        self.assertEqual(self.guard.call_count, 5)
        self.app.db.backup.assert_not_called()
        self.app.db.migrate.assert_not_called()
        self.monitor.assert_called_once_with()
        self.assertFalse(self.app.journal.exists())

    def test_work_after_admission_closes_resumes_web_without_stopping_worker(self):
        self.guard.side_effect = [None, None, DeploymentDeferred("work appeared"), None]
        with self.assertRaisesRegex(DeploymentDeferred, "work appeared"):
            self.activate()
        self.assertEqual(self.events, [("stop", "web"), ("start", "web")])
        self.assertEqual(self.overlays, dict.fromkeys(application.ROLES))
        self.monitor.assert_not_called()
        self.assertFalse(self.app.journal.exists())

    def test_failed_candidate_health_restores_original_unit_overlay(self):
        self.app.verify.side_effect = lambda root, *args: root == self.before
        with self.assertRaisesRegex(RuntimeError, "failed health verification"):
            self.activate()
        self.assertEqual(self.overlays, dict.fromkeys(application.ROLES))
        self.assertEqual(self.events[-4:], [("stop", "web"), ("stop", "worker"),
                                            ("start", "worker"), ("start", "web")])
        self.monitor.assert_not_called()
        self.assertFalse(self.app.journal.exists())

    def test_migration_backup_precedes_migration_and_schema_is_retained_on_app_rollback(self):
        self.migrations["new"] = self.sql
        applied = {"old": digest(self.sql)}

        def backup(path, *_args):
            self.events.append("backup-restored")
            path.write_bytes(b"backup")
            return digest(path)

        def migrate(*_args):
            self.events.append("migrate")
            self.app.db.ledger.return_value = applied | {"new": digest(self.sql)}

        self.app.db.backup.side_effect = backup
        self.app.db.migrate.side_effect = migrate
        self.app.verify.side_effect = lambda root, *args: root == self.before
        with self.assertRaisesRegex(RuntimeError, "failed health verification"):
            self.activate()
        self.assertLess(self.events.index("backup-restored"), self.events.index("migrate"))
        self.assertEqual(self.app.db.ledger.return_value, applied | {"new": digest(self.sql)})
        self.assertEqual(self.overlays, dict.fromkeys(application.ROLES))
        self.assertTrue(list(self.app.state.glob("database-*.json")))
        self.monitor.assert_not_called()

    def test_monitor_failure_preserves_verified_application_and_retries_without_stopping(self):
        self.monitor.side_effect = [RuntimeError("Grafana unavailable"), None]
        with self.assertRaisesRegex(RuntimeError, "Grafana unavailable"):
            self.activate()
        self.assertEqual(self.overlays, dict.fromkeys(application.ROLES, self.commit))
        self.assertFalse(self.app.journal.exists())
        self.events.clear()
        self.activate()
        self.assertEqual(self.events, [])
        self.assertEqual(self.monitor.call_count, 2)

    def test_recover_resumes_original_from_a_journaled_mixed_overlay(self):
        old = {"old": digest(self.sql)}
        self.app.save({
            "candidate": str(self.target), "before": str(self.before), "beforeLedger": old, "targetLedger": old,
            "settings": {}, "original": dict.fromkeys(application.ROLES),
            "desired": dict.fromkeys(application.ROLES, self.commit),
        })
        self.stop("web")
        self.stop("worker")
        self.overlays["worker"] = self.commit
        self.systemctl("daemon-reload")
        self.app.recover()
        self.assertEqual(self.overlays, dict.fromkeys(application.ROLES))
        self.assertEqual(self.events[-2:], [("start", "worker"), ("start", "web")])
        self.assertFalse(self.app.journal.exists())
