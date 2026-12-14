from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

import application
from application import DeploymentDeferred, digest, migration_plan


class DeploymentMetadataTest(unittest.TestCase):
    def test_public_activation_metadata_is_journalled_only_for_web(self):
        from base64 import b64decode
        previous = "a" * 40
        with patch.object(application.time, "time", return_value=1797231030):
            def overlay(role):
                return b64decode(application.Application.desired_overlay(
                    None, role, Path("/opt/release"), "/release.env", previous
                )).decode()
            self.assertIn("BITOVP_DEPLOYED_AT=1797231030 BITOVP_PREVIOUS_COMMIT=" + previous, overlay("web"))
            self.assertNotIn("BITOVP_DEPLOYED_AT", overlay("worker"))
        self.assertEqual(application.settings_digest({"BITOVP_PREVIOUS_COMMIT": previous,
                                                     "BITOVP_DEPLOYED_AT": "1797231030"}),
                         application.settings_digest({}))


class MigrationPlanTest(unittest.TestCase):
    def test_existing_live_migrations_are_additive(self):
        migrations = Path(__file__).resolve().parents[2] / application.MIGRATIONS
        names = ("20261205232000_initial_live_provision_request", "20261208100000_live_origin_playback")
        target = {name: migrations / name / "migration.sql" for name in names}
        expected, pending = migration_plan({}, target, {})
        self.assertEqual(len(pending), 2)
        self.assertEqual(migration_plan({}, target, expected), (expected, {}))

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


class MigrationTransactionTest(unittest.TestCase):
    def setUp(self):
        self.before = {"20260101000000_initial": "a" * 64}
        self.pending = {
            "20261205232000_initial_live_provision_request":
                b'-- Tracked comment\nALTER TABLE "LiveChannel" ADD COLUMN "initialProvisionQueuedAt" TIMESTAMP(3);\n',
            "20261208100000_live_origin_playback":
                b'ALTER TABLE "LiveChannel" ADD COLUMN "originPlayback" JSONB NOT NULL DEFAULT \'{}\';\n',
        }
        self.target = self.before | {
            name: hashlib.sha256(raw).hexdigest() for name, raw in self.pending.items()
        }

    def test_changelog_and_ddl_share_one_ordered_locked_psql_transaction(self):
        db = application.Database()
        with patch.object(db, "sql") as sql:
            db.migrate(self.before, self.target, self.pending)
        sql.assert_called_once()
        self.assertEqual(sql.call_args.kwargs["write"], True)
        query = sql.call_args.args[0]
        self.assertEqual(query.count("BEGIN ISOLATION LEVEL READ COMMITTED;"), 1)
        self.assertEqual(query.count("COMMIT;"), 1)
        self.assertIn("pg_advisory_xact_lock(72707369)", query)
        self.assertIn('LOCK TABLE public."_prisma_migrations" IN EXCLUSIVE MODE', query)
        self.assertIn('LOCK TABLE ONLY public."LiveChannel" IN ACCESS EXCLUSIVE MODE', query)
        first_ddl = query.index('ALTER TABLE public."LiveChannel" ADD COLUMN "initialProvisionQueuedAt"')
        second_ddl = query.index('ALTER TABLE public."LiveChannel" ADD COLUMN "originPlayback"')
        self.assertLess(first_ddl, query.index("INSERT INTO", first_ddl))
        self.assertLess(query.index("INSERT INTO", first_ddl), second_ddl)
        self.assertLess(query.index("INSERT INTO", second_ddl), query.index("COMMIT;"))
        self.assertIn(self.target[next(iter(self.pending))], query)
        self.assertEqual(query.count('INSERT INTO public."_prisma_migrations"'), 2)

    def test_exact_tracked_bytes_and_order_are_required(self):
        name = next(iter(self.pending))
        changed = self.pending | {name: self.pending[name] + b"-- different tracked bytes\n"}
        with self.assertRaisesRegex(RuntimeError, "checksum"):
            application.migration_transaction(self.before, self.target, changed)
        with self.assertRaisesRegex(RuntimeError, "order"):
            application.migration_transaction(self.before, self.target, dict(reversed(list(self.pending.items()))))

    def test_dangerous_or_unbounded_sql_is_rejected_before_psql(self):
        for text in (
            b'ALTER TABLE "_prisma_migrations" ADD COLUMN "extra" TEXT;',
            b'ALTER TABLE "example" ADD COLUMN "name" TEXT DEFAULT current_user;',
            b'ALTER TABLE "example" ADD COLUMN "name" TEXT; \\! id',
            b'ALTER TABLE "' + b'a' * 64 + b'" ADD COLUMN "name" TEXT;',
            b'-- different line rules\rDROP TABLE "example";\nALTER TABLE "example" ADD COLUMN "name" TEXT;',
        ):
            with self.subTest(text=text):
                name = "20261208100000_test"
                pending = {name: text}
                target = self.before | {name: hashlib.sha256(text).hexdigest()}
                with self.assertRaises(DeploymentDeferred):
                    application.migration_transaction(self.before, target, pending)


class RuntimeSettingTest(unittest.TestCase):
    def setUp(self):
        resources = ExitStack()
        self.addCleanup(resources.close)
        temp = Path(resources.enter_context(tempfile.TemporaryDirectory()))
        self.release = temp / "release"
        self.release.mkdir()
        self.config = temp / "runtime.env"
        resources.enter_context(patch.object(application, "RUNTIME_CONFIG", self.config))

    def install(self, text):
        self.config.write_text(text)
        (self.release / ".env").symlink_to(self.config)

    def setting(self, environment=None):
        return application.runtime_setting(environment or {}, self.release, "REDIS_URL")

    def test_value_the_service_loaded_from_its_release_is_resolved(self):
        self.install("NODE_ENV=production\nREDIS_URL=redis://:secret@127.0.0.1:6379\n")
        self.assertEqual(self.setting({"NODE_ENV": "production"}), "redis://:secret@127.0.0.1:6379")

    def test_value_from_systemd_wins_as_it_does_in_the_service(self):
        self.install("REDIS_URL=redis://127.0.0.1:6379/1\n")
        for value in ("redis://127.0.0.1:6379/2", ""):
            with self.subTest(value=value):
                self.assertEqual(self.setting({"REDIS_URL": value}), value)

    def test_release_without_the_setting_has_only_its_environment(self):
        self.assertIsNone(self.setting())
        self.install("NODE_ENV=production\n# REDIS_URL=redis://127.0.0.1:6379\n")
        self.assertIsNone(self.setting())

    def test_url_forms_and_matching_quotes_are_accepted(self):
        (self.release / ".env").symlink_to(self.config)
        for line, value in (
            ("REDIS_URL=redis://user:p%40ss%23w%24rd@[::1]:6379/2", "redis://user:p%40ss%23w%24rd@[::1]:6379/2"),
            ("REDIS_URL=redis://127.0.0.1:6379?family=4&db=1", "redis://127.0.0.1:6379?family=4&db=1"),
            ("REDIS_URL='redis://127.0.0.1:6379'", "redis://127.0.0.1:6379"),
            ('  REDIS_URL = "redis://127.0.0.1:6379"  ', "redis://127.0.0.1:6379"),
        ):
            with self.subTest(line=line):
                self.config.write_text(f"NODE_ENV=production\n{line}\n")
                self.assertEqual(self.setting(), value)

    def test_value_that_readers_of_the_file_could_take_differently_is_refused(self):
        for text in (
            "REDIS_URL=redis://127.0.0.1:6379\nREDIS_URL=redis://127.0.0.1:6380\n",
            "REDIS_URL=redis://127.0.0.1:6379 # local\n",
            "REDIS_URL=redis://127.0.0.1:6379#local\n",
            'REDIS_URL="redis://127.0.0.1:6379\n',
            """REDIS_URL="redis://127.0.0.1:6379'\n""",
            "REDIS_URL=redis://127.0.0.1:6379\\n\n",
            "REDIS_URL=$QUEUE\n",
            "REDIS_URL=\n",
            "REDIS_URL=redis://127.0.0.1:6379/\xff\n",
        ):
            with self.subTest(text=text):
                self.config.write_bytes(text.encode())
                if not (self.release / ".env").is_symlink():
                    (self.release / ".env").symlink_to(self.config)
                with self.assertRaisesRegex(RuntimeError, "REDIS_URL is not a single plain value"):
                    self.setting()

    def test_export_line_is_not_taken_because_the_rollback_reader_does_not_know_it(self):
        self.install("export REDIS_URL=redis://127.0.0.1:6379\n")
        self.assertIsNone(self.setting())
        self.config.write_text("REDIS_URL=redis://127.0.0.1:6379\nexport REDIS_URL=redis://127.0.0.1:6380\n")
        self.assertEqual(self.setting(), "redis://127.0.0.1:6379")

    def test_release_file_other_than_the_host_runtime_configuration_is_refused(self):
        (self.release / ".env").write_text("REDIS_URL=redis://127.0.0.1:6379\n")
        with self.assertRaisesRegex(RuntimeError, "environment link"):
            self.setting()
        (self.release / ".env").unlink()
        self.config.write_text("REDIS_URL=redis://127.0.0.1:6379\n")
        (self.release / ".env").symlink_to(self.config.with_name("other.env"))
        with self.assertRaisesRegex(RuntimeError, "environment link"):
            self.setting()

    def test_host_runtime_configuration_that_is_not_a_plain_file_is_refused(self):
        (self.release / ".env").symlink_to(self.config)
        elsewhere = self.config.with_name("elsewhere.env")
        elsewhere.write_text("REDIS_URL=redis://127.0.0.1:6379\n")

        def waited(*_):
            raise AssertionError("Reading the runtime file waited")

        # A FIFO opened without O_NONBLOCK waits for a writer. Fail instead of waiting.
        self.addCleanup(signal.signal, signal.SIGALRM, signal.signal(signal.SIGALRM, waited))
        self.addCleanup(signal.alarm, 0)
        signal.alarm(5)
        for name, place in (
            ("missing", lambda: None),
            ("link", lambda: self.config.symlink_to(elsewhere)),
            ("fifo", lambda: os.mkfifo(self.config)),
            ("directory", self.config.mkdir),
        ):
            with self.subTest(name=name):
                place()
                descriptors = len(os.listdir("/dev/fd"))
                with self.assertRaisesRegex(RuntimeError, "environment file"):
                    self.setting()
                self.assertEqual(len(os.listdir("/dev/fd")), descriptors)
                if name == "directory":
                    self.config.rmdir()
                else:
                    self.config.unlink(missing_ok=True)

    def test_host_runtime_configuration_that_the_rollback_reader_cannot_decode_is_refused(self):
        (self.release / ".env").symlink_to(self.config)
        self.config.write_bytes(b"# caf\xe9\nREDIS_URL=redis://127.0.0.1:6379\n")
        with self.assertRaisesRegex(RuntimeError, "environment file"):
            self.setting()
        self.config.write_bytes("# café\nREDIS_URL=redis://127.0.0.1:6379\n".encode())
        self.assertEqual(self.setting(), "redis://127.0.0.1:6379")

    def test_host_runtime_configuration_over_the_size_limit_is_refused(self):
        self.install("REDIS_URL=redis://127.0.0.1:6379\n" + "#" * 64)
        with patch.object(application, "RUNTIME_LIMIT", 64), \
                self.assertRaisesRegex(RuntimeError, "environment file"):
            self.setting()


class LoadedSettingsTest(unittest.TestCase):
    names = ("REDIS_URL", "DATABASE_URL")

    def test_loader_runs_as_the_service_account_without_the_settings_in_its_environment(self):
        root = Path("/opt/bitovp/maintenance-releases/main-" + "c" * 40)
        account = object()
        with patch.object(application, "checked", return_value=b'["redis://127.0.0.1:6379",null]') as checked:
            loaded = application.loaded_settings(root, account, self.names)
        self.assertEqual(loaded, {"REDIS_URL": "redis://127.0.0.1:6379", "DATABASE_URL": None})
        checked.assert_called_once()
        self.assertEqual(checked.call_args.args[0], [
            application.NODE, "-e", application.RUNTIME_PROBE, str(root / ".env"), *self.names])
        self.assertIs(checked.call_args.kwargs["user"], account)
        # Nothing of the updater's own environment may answer for the file.
        self.assertEqual(checked.call_args.kwargs["env"], {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"})
        self.assertEqual(checked.call_args.kwargs["cwd"], root)

    def test_unexpected_loader_output_is_refused(self):
        for output in (b"", b"{}", b'["redis://127.0.0.1:6379"]', b'[1,null]', b'[["a"],null]', b"\xff"):
            with self.subTest(output=output), patch.object(application, "checked", return_value=output), \
                    self.assertRaisesRegex(RuntimeError, "runtime settings"):
                application.loaded_settings(Path("/unused"), None, self.names)

    @unittest.skipUnless(shutil.which("node"), "Node is not installed")
    def test_real_loader_agrees_on_a_plain_runtime_file(self):
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(application, "NODE", shutil.which("node")), \
                patch.object(application, "RUNTIME_CONFIG", Path(directory) / "runtime.env"):
            release = Path(directory) / "release"
            release.mkdir()
            self.assertEqual(application.loaded_settings(release, None, self.names),
                             dict.fromkeys(self.names))
            application.RUNTIME_CONFIG.write_text(
                "NODE_ENV=production\nREDIS_URL=redis://:p%40ss@127.0.0.1:6379\n"
                "DATABASE_URL='postgresql://bitovp_runtime:secret@127.0.0.1:5432/bitovp'\n")
            (release / ".env").symlink_to(application.RUNTIME_CONFIG)
            loaded = application.loaded_settings(release, None, self.names)
            self.assertEqual(loaded, {name: application.runtime_setting({}, release, name) for name in self.names})
            self.assertEqual(loaded["REDIS_URL"], "redis://:p%40ss@127.0.0.1:6379")
            # The service takes the later line. The cutover check exists for files like this one.
            application.RUNTIME_CONFIG.write_text(
                "REDIS_URL=redis://127.0.0.1:6379\nexport REDIS_URL=redis://127.0.0.1:6380\n")
            self.assertEqual(application.runtime_setting({}, release, "REDIS_URL"), "redis://127.0.0.1:6379")
            self.assertEqual(application.loaded_settings(release, None, self.names)["REDIS_URL"],
                             "redis://127.0.0.1:6380")


class ReadinessTimeoutTest(unittest.TestCase):
    def test_reports_the_last_failed_readiness_check(self):
        failure = RuntimeError("Native Worker queues are not connected to Redis")
        check = Mock(side_effect=failure)
        with patch.object(application.time, "monotonic", side_effect=[0, 0, 1]), \
                patch.object(application.time, "sleep"):
            with self.assertRaisesRegex(RuntimeError, "Original native release failed to recover") as caught:
                application.wait_for(check, "Original native release failed to recover", seconds=1)
        self.assertIs(caught.exception.__cause__, failure)


class WorkerQueueTest(unittest.TestCase):
    def test_probe_uses_the_queue_that_the_worker_loaded_at_start(self):
        root = Path("/opt/bitovp/maintenance-releases/main-" + "c" * 40)
        view = {"MainPID": "1000", "ControlGroup": "/system.slice/bitovp-worker.service"}
        queue = "redis://:secret@127.0.0.1:6379"
        queues = application.workload.CURRENT_QUEUES
        with patch.object(application.workload, "queue_vocabulary", return_value=queues), \
                patch.object(application, "worker_ready", return_value=True) as ready, \
                patch.object(application, "process_environment", return_value={"NODE_ENV": "production"}), \
                patch.object(application, "runtime_definitions", return_value=[queue]) as definitions, \
                patch.object(application.probes, "worker_unit_pids", return_value={1000}), \
                patch.object(application.probes, "live_worker_redis", return_value=True) as live:
            self.assertTrue(application.worker_queue_connections(root, "c" * 40, view))
        definitions.assert_called_once_with(root, "REDIS_URL")
        ready.assert_called_once_with(view, queues)
        live.assert_called_once_with({1000}, queue, frozenset(queues.values()))

    def test_invocation_requires_exact_release_bindings(self):
        legacy = application.workload.LEGACY_QUEUES
        current = application.workload.CURRENT_QUEUES
        for expected in (legacy, current):
            for observed in (legacy, current, current | {"another": "another-queue-2"},
                             current | {"verifiedWebhook": "usage-statistics", "usageStatistics": "verified-webhook-inbox"}):
                lines = [f'[worker:{key}] listening on "{name}" (concurrency 1)' for key, name in observed.items()]
                with self.subTest(expected=len(expected), observed=observed), \
                        patch.object(application, "checked", return_value="\n".join(lines).encode()):
                    self.assertEqual(application.worker_ready({"InvocationID": "a" * 32}, expected),
                                     expected == observed)


class NativeStopTimeoutTest(unittest.TestCase):
    def test_blocking_stop_has_time_to_finish_at_the_unit_deadline(self):
        for role, seconds, expected in (("web", 10, 65), ("web", 90, 365), ("worker", 180, 725)):
            with self.subTest(role=role, timeout=seconds):
                unit = application.unit_name(role)
                bus_path = f"/org/freedesktop/systemd1/unit/bitovp_2d{role}_2eservice"
                replies = [
                    json.dumps({"type": "o", "data": [bus_path]}).encode(),
                    json.dumps({"type": "t", "data": seconds * 1_000_000}).encode(),
                    b"",
                ]
                former = {"ControlGroup": f"/system.slice/{unit}"}
                with patch.object(application, "checked", side_effect=replies) as command, \
                        patch.object(application, "require_inactive") as inactive:
                    timeout = application.unit_stop_timeout(role)
                    application.Application.__new__(application.Application).stop(role, former, timeout, Mock())
                self.assertEqual(command.call_args_list[0].args[0][-3:], ["GetUnit", "s", unit])
                self.assertEqual(command.call_args_list[1].args[0][-3:], [
                    bus_path, "org.freedesktop.systemd1.Service", "TimeoutStopUSec",
                ])
                self.assertEqual(command.call_args.args[0], ["/usr/bin/systemctl", "stop", unit])
                self.assertEqual(command.call_args.kwargs["timeout"], expected)
                inactive.assert_called_once_with(role, former)

    def test_unbounded_or_oversized_timeout_is_refused_before_shutdown(self):
        for role, usec in (("web", 223_750_001), ("worker", 225_000_000), ("worker", 2**64 - 1)):
            with self.subTest(role=role, usec=usec):
                replies = [
                    json.dumps({"type": "o", "data": ["/org/freedesktop/systemd1/unit/test"]}).encode(),
                    json.dumps({"type": "t", "data": usec}).encode(),
                ]
                with patch.object(application, "checked", side_effect=replies) as command:
                    with self.assertRaisesRegex(DeploymentDeferred, "900s deployment stop limit"):
                        application.unit_stop_timeout(role)
                self.assertEqual(command.call_count, 2)


    def simulate_stop(self, finish, timeout, role, watch, web=None, inactive_error=None):
        self.elapsed = 0
        self.verified_stopped = []
        unit = application.unit_name(role)
        former = {"ControlGroup": f"/system.slice/{unit}"}
        process = Mock(args=["systemctl", "stop", unit], pid=1234, returncode=0)

        def communicate(*, timeout, input=None):
            self.elapsed += min(timeout, finish - self.elapsed)
            if self.elapsed < finish:
                raise subprocess.TimeoutExpired(process.args, timeout)
            return b"", None

        def inactive(*_):
            self.verified_stopped.append(self.elapsed)
            if inactive_error:
                raise inactive_error

        process.communicate.side_effect = communicate
        app = application.Application.__new__(application.Application)
        with patch.object(application.subprocess, "Popen") as popen, \
                patch.object(application.time, "monotonic", side_effect=lambda: self.elapsed), \
                patch.object(application.os, "killpg") as kill, \
                patch.object(application, "require_inactive", side_effect=inactive) as check:
            self.stop_client_kill = kill
            popen.return_value.__enter__.return_value = process
            try:
                return app.stop(role, former, timeout, watch, web)
            finally:
                check.assert_called_once_with(role, former)

    def test_worker_stop_renews_watch_lease_beyond_previous_185s_deadline(self):
        renewals = []
        self.simulate_stop(190, 725, "worker", lambda: renewals.append(self.elapsed))
        self.assertEqual(renewals, list(range(15, 190, 15)))
        self.assertEqual(self.verified_stopped, [190])
        self.stop_client_kill.assert_not_called()

    def test_stop_preserves_first_admission_failure_and_renews_both_leases(self):
        failure = DeploymentDeferred("watch lease lost")
        watch = Mock(side_effect=[failure, None, None])
        web = Mock(side_effect=[None, DeploymentDeferred("web lease lost"), None])
        self.assertIs(self.simulate_stop(48, 365, "web", watch, web), failure)
        self.assertEqual(watch.call_count, 3)
        self.assertEqual(web.call_count, 3)
        self.assertEqual(self.verified_stopped, [48])
        self.stop_client_kill.assert_not_called()

    def test_overall_wait_limit_terminates_only_the_client_and_requires_inactive_proof(self):
        renewals = []
        with self.assertRaisesRegex(RuntimeError, "Native worker did not stop"):
            self.simulate_stop(900, 725, "worker", lambda: renewals.append(self.elapsed),
                               inactive_error=RuntimeError("Native worker did not stop"))
        self.assertGreater(renewals[-1], 185)
        self.assertEqual(self.verified_stopped, [725])
        self.stop_client_kill.assert_called_once_with(1234, signal.SIGKILL)


class StartupSourcesTest(unittest.TestCase):
    def setUp(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.fragment = directory / "bitovp-web.service"
        self.drop_in = directory / "90-runtime.conf"
        self.env_file = directory / "native.env"
        self.missing = directory / "optional.env"
        self.files = (self.fragment, self.drop_in, self.env_file)
        for path in self.files:
            path.touch()
        self.start_usec = max(path.stat().st_ctime_ns for path in self.files) // 1000 + 1

    def replies(self, *, optional=True, optional_path=None):
        def line(kind, value):
            return json.dumps({"type": kind, "data": value}).encode() + b"\n"

        return [
            line("o", ["/org/freedesktop/systemd1/unit/bitovp_2dweb_2eservice"]),
            line("s", str(self.fragment)) + line("as", [str(self.drop_in)]),
            line("t", self.start_usec)
            + line("a(sb)", [[str(self.env_file), False], [str(optional_path or self.missing), optional]]),
        ]

    def test_loaded_files_may_include_an_absent_optional_environment_file(self):
        with patch.object(application, "checked", side_effect=self.replies()) as cmd:
            application.require_fresh_unit_sources("web")
        self.assertEqual(cmd.call_args_list[1].args[0][-2:], ["FragmentPath", "DropInPaths"])
        self.assertEqual(cmd.call_args_list[2].args[0][-2:], ["ExecMainStartTimestamp", "EnvironmentFiles"])

    def test_required_environment_file_must_be_present(self):
        with patch.object(application, "checked", side_effect=self.replies(optional=False)):
            with self.assertRaisesRegex(DeploymentDeferred, "Cannot inspect native web startup source.*optional.env"):
                application.require_fresh_unit_sources("web")

    def test_removed_optional_environment_file_defers_if_its_directory_changed(self):
        actual_stat = Path.stat
        parent = self.missing.parent.resolve(strict=True)

        def directory_stat(path, *args, **kwargs):
            if path == parent:
                return Mock(st_ctime_ns=(self.start_usec + 1) * 1000)
            return actual_stat(path, *args, **kwargs)

        with patch.object(application, "checked", side_effect=self.replies()), \
                patch.object(Path, "stat", autospec=True, side_effect=directory_stat):
            with self.assertRaisesRegex(DeploymentDeferred, "Native web startup source.*optional.env.*changed"):
                application.require_fresh_unit_sources("web")

    def test_remaining_glob_match_does_not_hide_a_removed_environment_file(self):
        wildcard_directory = self.missing.parent / "inputs"
        wildcard_directory.mkdir()
        remaining = wildcard_directory / "remaining.env"
        remaining.touch()
        self.start_usec = max(self.start_usec, remaining.stat().st_ctime_ns // 1000 + 1)
        actual_stat = Path.stat
        resolved = wildcard_directory.resolve(strict=True)

        def directory_stat(path, *args, **kwargs):
            if path == wildcard_directory or path == resolved:
                return Mock(st_ctime_ns=(self.start_usec + 1) * 1000, st_mode=0o40700)
            return actual_stat(path, *args, **kwargs)

        with patch.object(application, "checked", side_effect=self.replies(optional_path=wildcard_directory / "*.env")), \
                patch.object(Path, "lstat", autospec=True, side_effect=directory_stat):
            with self.assertRaisesRegex(DeploymentDeferred, "Native web startup source.*inputs.*changed"):
                application.require_fresh_unit_sources("web")

    def test_all_configured_sources_use_change_time_even_if_modify_time_is_older(self):
        for path in self.files:
            with self.subTest(source=path.name):
                actual_lstat = Path.lstat

                def source_stat(source):
                    if source == path:
                        return Mock(st_mode=0o100600, st_ctime_ns=(self.start_usec + 1) * 1000, st_mtime_ns=0)
                    return actual_lstat(source)

                with patch.object(application, "checked", side_effect=self.replies()), \
                        patch.object(Path, "lstat", autospec=True, side_effect=source_stat):
                    with self.assertRaisesRegex(DeploymentDeferred, f"Native web startup source.*{path.name}.*changed"):
                        application.require_fresh_unit_sources("web")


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
        self.environment = dict.fromkeys(application.ROLES, {
            "REDIS_URL": "redis://127.0.0.1:6379", "DATABASE_URL": "postgres://127.0.0.1/bitovp",
        })
        self.runtime = {}
        self.loaded = None
        self.loader_calls = []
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
        self.app.desired_overlay = lambda role, root, env, previous: self.commit
        self.app.start = self.start
        self.app.stop = self.stop
        self.app.db.sql = Mock()
        self.monitor = Mock()
        self.startup_sources = Mock()
        self.file_change = Mock(return_value=4000)
        for name, replacement in {
            "require_fresh_unit_sources": self.startup_sources,
            "unit_properties": Mock(return_value=(5,)),
            "unit_bus_path": Mock(return_value="/test"),
            "startup_source_change": self.file_change,
            "unit_view": self.get_view,
            "unit_stop_timeout": lambda role: 365 if role == "web" else 725,
            "source_revision": lambda root: self.commit if root == self.target else application.LEGACY_RELEASE,
            "unit_root": lambda role, view: Path(view["WorkingDirectory"]).parent.parent,
            "process_environment": lambda role, *args: dict(self.environment[role]),
            "runtime_definitions": lambda root, name: self.runtime.get(name, []),
            "loaded_settings": self.load,
            "migration_files": lambda root: self.migrations if root == self.target else {"old": self.sql},
            "read_root_file": Path.read_bytes,
            "prepare_runtime": Mock(),
            "candidate_engine": lambda root: root / "engine",
            "systemctl": self.systemctl,
            "worker_queue_connections": Mock(return_value=True),
            "wait_for": self.wait,
        }.items():
            resources.enter_context(patch.object(application, name, replacement))
        resources.enter_context(patch.object(application.workload, "queue_vocabulary"))
        self.guard = resources.enter_context(patch.object(application.workload, "check"))
        self.web_fence = resources.enter_context(patch.object(application.web_admission, "hold"))
        self.verify_web_fence, self.renew_web_fence = Mock(), Mock()
        self.web_fence.return_value.__enter__.return_value = (self.verify_web_fence, self.renew_web_fence)
        self.web_retire = resources.enter_context(patch.object(application.web_admission, "retire"))
        self.web_retire.return_value.__enter__.return_value = (Mock(), Mock())
        self.watch_fence = resources.enter_context(patch.object(application.watch_admission, "hold"))
        self.verify_watch_fence = self.watch_fence.return_value.__enter__.return_value

    @staticmethod
    def view(role, root, active):
        return {
            "ActiveState": "active" if active else "inactive", "MainPID": "1000" if active else "0",
            "WorkingDirectory": str(root / "apps" / role), "DropInPaths": "",
            "ControlGroup": f"/system.slice/bitovp-{role}.service",
        }

    def get_view(self, role):
        return self.views[role].copy()

    def load(self, root, user, names):
        self.loader_calls.append((root, user, tuple(names)))
        values = {name: (self.runtime.get(name) or [None])[0] for name in names} | (self.loaded or {})
        return {name: values[name] for name in names}

    def stop(self, role, former=None, timeout=None, renew_watch=None, renew_web=None):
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

    def release_record(self, root, commit, predecessor=None):
        return {"schema": 1, "current": {"path": str(root), "commit": commit}, "predecessor": predecessor}

    def read_app_release(self):
        return json.loads((self.app.state / "app-release.json").read_text())

    def record_prior_cutover(self):
        previous = self.release_record(self.before, application.LEGACY_RELEASE, {
            "path": str(self.before.parent / "v1.4.0-101e5f62b8bd"), "commit": "a" * 40,
        })
        application.atomic_json(self.app.state / "app-release.json", previous)
        return previous

    def test_prior_cutover_does_not_waive_running_worker_readiness(self):
        previous = self.record_prior_cutover()
        worker = self.get_view("worker")
        application.worker_queue_connections.return_value = False
        with self.assertRaisesRegex(RuntimeError, "Worker queues are not connected"):
            self.activate()
        application.worker_queue_connections.assert_called_once_with(self.before, application.LEGACY_RELEASE, worker)
        self.assertEqual(self.events, [])
        self.guard.assert_not_called()
        self.assertFalse(self.app.journal.exists())
        self.assertEqual(self.read_app_release(), previous)

    def test_only_live_workers_are_checked_across_a_repeat_cutover(self):
        self.record_prior_cutover()

        def connected(root, commit, view):
            self.assertEqual(view["ActiveState"], "active")
            self.assertEqual(view["WorkingDirectory"], str(root / "apps/worker"))
            return True

        application.worker_queue_connections.side_effect = connected
        self.activate()
        self.assertEqual([call.args[0] for call in application.worker_queue_connections.call_args_list],
                         [self.before, self.target])

    def test_web_closes_admission_before_worker_stop_and_no_backup_without_migrations(self):
        self.activate()
        self.assertEqual(self.events, [("stop", "web"), ("stop", "worker"),
                                       ("start", "worker"), ("start", "web")])
        self.assertEqual(self.guard.call_count, 6)
        for call in self.guard.call_args_list:
            self.assertEqual((call.args[0], call.kwargs["paired_release"]), (self.before, self.target))
        self.assertEqual(self.verify_watch_fence.call_count, 4)
        self.verify_web_fence.assert_called_once_with()
        self.app.db.backup.assert_not_called()
        self.app.db.migrate.assert_not_called()
        self.monitor.assert_called_once_with()
        self.assertFalse(self.app.journal.exists())

    def test_unloaded_unit_edit_defers_before_the_journal_and_admission(self):
        failure = DeploymentDeferred("Native worker startup source changed since the service started")
        self.startup_sources.side_effect = [None, failure]
        with patch.object(self.app, "save", wraps=self.app.save) as save:
            with self.assertRaisesRegex(DeploymentDeferred, "worker startup source changed"):
                self.activate()
        self.assertEqual([call.args for call in self.startup_sources.call_args_list], [("web",), ("worker",)])
        self.assertEqual(self.events, [])
        self.guard.assert_not_called()
        self.web_fence.assert_not_called()
        self.watch_fence.assert_not_called()
        save.assert_not_called()

    def test_stop_receives_the_current_watch_and_web_lease_callbacks(self):
        with patch.object(self.app, "stop", side_effect=self.stop) as stop:
            self.activate()
        self.assertEqual(stop.call_args_list[0].args[2:], (365, self.verify_watch_fence, self.renew_web_fence))
        self.assertEqual(stop.call_args_list[1].args[2:], (725, self.verify_watch_fence, None))

    def test_stop_deadlines_are_checked_before_either_admission_fence(self):
        failure = DeploymentDeferred("Native worker stop timeout exceeds the 900s deployment stop limit")
        with patch.object(application, "unit_stop_timeout", side_effect=[365, failure]) as timeout:
            with self.assertRaisesRegex(DeploymentDeferred, "worker stop timeout exceeds"):
                self.activate()
        self.assertEqual([call.args for call in timeout.call_args_list], [("web",), ("worker",)])
        self.assertEqual(self.events, [])
        self.web_fence.assert_not_called()
        self.watch_fence.assert_not_called()
        self.assertFalse(self.app.journal.exists())

    def test_queue_and_database_come_from_the_file_each_service_loads_at_start(self):
        queue = "redis://:secret@127.0.0.1:6379"
        self.environment = dict.fromkeys(application.ROLES, {"NODE_ENV": "production"})
        self.runtime = {"REDIS_URL": [queue],
                        "DATABASE_URL": ["postgresql://bitovp_runtime:secret@127.0.0.1:5432/bitovp"]}
        self.activate()
        self.assertEqual(self.events, [("stop", "web"), ("stop", "worker"),
                                       ("start", "worker"), ("start", "web")])
        self.assertEqual({call.args[4] for call in self.guard.call_args_list}, {queue})
        # Read the candidate file before Worker start, verify the running
        # Worker and intended Web settings, then recheck the live pair.
        self.assertEqual(self.loader_calls, [(self.before, self.app.user, ("REDIS_URL", "DATABASE_URL"))]
                         + [(self.target, self.app.user, ("REDIS_URL",))] * 4)
        self.assertFalse(self.app.journal.exists())

    def test_runtime_file_that_the_service_loader_reads_differently_is_refused_before_anything_stops(self):
        queue = "redis://127.0.0.1:6379"
        database = "postgresql://bitovp_runtime@127.0.0.1:5432/bitovp"
        self.environment = dict.fromkeys(application.ROLES, {"NODE_ENV": "production"})
        self.runtime = {"REDIS_URL": [queue], "DATABASE_URL": [database]}
        for loaded, reason in (
            # A padded empty value or an open quote on an earlier line swallows the setting.
            ({"REDIS_URL": None}, "would load another REDIS_URL"),
            ({"REDIS_URL": queue + "/1"}, "would load another REDIS_URL"),
            ({"DATABASE_URL": "postgresql://bitovp_runtime@127.0.0.1:5432/other"}, "would load another DATABASE_URL"),
            ({"REDIS_URL": None, "DATABASE_URL": None}, "would load another REDIS_URL and DATABASE_URL"),
        ):
            with self.subTest(loaded=loaded):
                self.loaded = loaded
                with self.assertRaisesRegex(RuntimeError, reason):
                    self.activate()
                self.assertEqual(self.events, [])
                self.web_fence.assert_not_called()
                self.guard.assert_not_called()
                self.assertFalse(self.app.journal.exists())

    def test_service_loader_is_asked_only_about_settings_that_come_from_the_file(self):
        self.activate()
        self.assertEqual(self.loader_calls, [])
        self.setUp()
        self.environment = {
            "web": {"REDIS_URL": "redis://127.0.0.1:6379"},
            "worker": {"REDIS_URL": "redis://127.0.0.1:6379", "DATABASE_URL": "postgres://127.0.0.1/bitovp"},
        }
        self.runtime = {"DATABASE_URL": ["postgresql://bitovp_runtime@127.0.0.1:5432/bitovp"]}
        self.activate()
        self.assertEqual(self.loader_calls, [(self.before, self.app.user, ("DATABASE_URL",))])

    def test_unknown_or_different_queue_or_database_is_refused_before_anything_stops(self):
        queue = "redis://127.0.0.1:6379"
        database = "postgresql://bitovp_runtime@127.0.0.1:5432/bitovp"
        plain = {"NODE_ENV": "production"}
        for name, web, runtime, reason in (
            ("no queue", plain, {"DATABASE_URL": [database]}, "Worker has no REDIS_URL"),
            ("web has its own queue", plain | {"REDIS_URL": "redis://127.0.0.1:6380"},
             {"REDIS_URL": [queue], "DATABASE_URL": [database]}, "disagree on the production queue"),
            ("no database", plain, {"REDIS_URL": [queue]}, "Unknown runtime database destination"),
            ("remote database", plain,
             {"REDIS_URL": [queue], "DATABASE_URL": ["postgresql://db.example.com:5432/bitovp"]},
             "Unknown runtime database destination"),
            ("web has its own database", plain | {"DATABASE_URL": "postgresql://db.example.com/bitovp"},
             {"REDIS_URL": [queue], "DATABASE_URL": [database]}, "Unknown runtime database destination"),
        ):
            with self.subTest(name=name):
                self.environment = {"web": web, "worker": plain}
                self.runtime = runtime
                with self.assertRaisesRegex(RuntimeError, reason):
                    self.activate()
                self.assertEqual(self.events, [])
                self.web_fence.assert_not_called()
                self.assertFalse(self.app.journal.exists())

    def test_busy_web_leaves_admission_work_running_and_skips_database_fence(self):
        self.web_fence.side_effect = DeploymentDeferred("Web connections did not drain")
        with self.assertRaisesRegex(DeploymentDeferred, "Web connections did not drain"):
            self.activate()
        self.web_fence.assert_called_once_with("/system.slice/bitovp-web.service")
        self.watch_fence.assert_not_called()
        self.assertEqual(self.events, [])
        self.app.db.backup.assert_not_called()
        self.assertFalse(self.app.journal.exists())

    def test_unavailable_admission_fence_keeps_web_and_worker_running(self):
        self.watch_fence.side_effect = DeploymentDeferred("watch admission not fenced")
        with self.assertRaisesRegex(DeploymentDeferred, "watch admission not fenced"):
            self.activate()
        self.assertEqual(self.events, [])
        self.verify_watch_fence.assert_not_called()
        self.app.db.backup.assert_not_called()
        self.assertFalse(self.app.journal.exists())

    def test_claim_seen_after_fence_acquisition_defers_before_web_stops(self):
        self.guard.side_effect = [None, None, DeploymentDeferred("provider operation still active")]
        with self.assertRaisesRegex(DeploymentDeferred, "provider operation still active"):
            self.activate()
        self.watch_fence.assert_called_once()
        self.assertEqual(self.events, [])
        self.assertFalse(self.app.journal.exists())

    def test_work_after_admission_closes_resumes_web_without_stopping_worker(self):
        self.guard.side_effect = [None, None, None, DeploymentDeferred("work appeared"), None]
        with self.assertRaisesRegex(DeploymentDeferred, "work appeared"):
            self.activate()
        self.assertEqual(self.events, [("stop", "web"), ("start", "web")])
        self.assertEqual(self.overlays, dict.fromkeys(application.ROLES))
        self.monitor.assert_not_called()
        self.assertFalse(self.app.journal.exists())

    def test_failed_candidate_health_restores_original_unit_overlay(self):
        self.app.verify.side_effect = lambda root, settings=None, payload=None: root == self.before
        with self.assertRaisesRegex(RuntimeError, "failed health verification"):
            self.activate()
        self.assertEqual(self.overlays, dict.fromkeys(application.ROLES))
        self.assertEqual(self.events[-4:], [("stop", "web"), ("stop", "worker"),
                                            ("start", "worker"), ("start", "web")])
        self.monitor.assert_not_called()
        self.assertFalse(self.app.journal.exists())

    def test_rollback_stops_the_failed_candidate_behind_the_fence_that_never_defers(self):
        self.app.verify.side_effect = lambda root, settings=None, payload=None: root == self.before
        with self.assertRaisesRegex(RuntimeError, "failed health verification"):
            self.activate()
        web = "/system.slice/bitovp-web.service"
        self.web_fence.assert_called_once_with(web)
        self.web_retire.assert_called_once_with(web)
        self.assertEqual(self.guard.call_args.args[0], self.target)
        self.assertEqual(self.guard.call_args.kwargs["paired_release"], self.before)
        # Both services inherit Redis from systemd, with no file value.
        self.assertEqual({call.args[4] for call in self.guard.call_args_list}, {self.environment["worker"]["REDIS_URL"]})

    def test_rollback_and_recovery_keep_the_unit_queue_when_the_file_points_elsewhere(self):
        queue = "redis://:secret@127.0.0.1:6379/4"
        self.environment = {role: env | {"REDIS_URL": queue} for role, env in self.environment.items()}
        self.runtime = {"REDIS_URL": ["redis://127.0.0.1:6379/1"]}
        self.defer_rollback_between_the_stops("active")
        self.assertNotIn(queue, self.app.journal.read_text())
        self.assertEqual({call.args[4] for call in self.guard.call_args_list}, {queue})
        self.guard.reset_mock(side_effect=True)
        self.app.recover()
        self.assertEqual({call.args[4] for call in self.guard.call_args_list}, {queue})
        self.assertFalse(self.app.journal.exists())

    def test_old_journal_uses_the_surviving_workers_bound_unit_queue(self):
        self.runtime = {"REDIS_URL": ["redis://127.0.0.1:6379/1"]}
        self.defer_rollback_between_the_stops("active")
        journal = json.loads(self.app.journal.read_text())
        del journal["redisDigest"]
        journal.pop("redisFileRoles", None)
        self.app.save(journal)
        self.guard.reset_mock(side_effect=True)
        self.stop("web")
        self.app.recover()
        self.assertEqual({call.args[4] for call in self.guard.call_args_list}, {self.environment["worker"]["REDIS_URL"]})
        self.assertFalse(self.app.journal.exists())

    def test_recovery_between_restarts_requires_the_original_queue(self):
        self.runtime = {"REDIS_URL": ["redis://127.0.0.1:6379/1"]}
        self.defer_rollback_between_the_stops("activating")
        self.guard.reset_mock(side_effect=True)
        with self.assertRaisesRegex(application.RollbackPending, "production queue"):
            self.app.recover()
        self.guard.assert_not_called()
        queue = self.environment["worker"]["REDIS_URL"]
        self.runtime["REDIS_URL"] = [queue]
        self.app.recover()
        self.assertEqual({call.args[4] for call in self.guard.call_args_list}, {queue})
        self.assertFalse(self.app.journal.exists())

    def test_interrupted_rollback_refuses_a_changed_queue_before_stopping(self):
        self.environment = dict.fromkeys(application.ROLES, {"DATABASE_URL": "postgres://127.0.0.1/bitovp"})
        self.runtime = {"REDIS_URL": ["redis://127.0.0.1:6379/4"]}
        self.defer_rollback_between_the_stops("active")
        events = list(self.events)
        self.guard.reset_mock(side_effect=True)
        self.runtime["REDIS_URL"] = ["redis://127.0.0.1:6379/5"]
        with self.assertRaisesRegex(application.RollbackPending, "production queue"):
            self.app.recover()
        self.guard.assert_not_called()
        self.assertEqual(self.events, events)
        self.assertTrue(self.app.journal.exists())

    def use_file_queue(self, *roles):
        self.environment = {role: dict(env) for role, env in self.environment.items()}
        self.runtime["REDIS_URL"] = [self.environment["worker"]["REDIS_URL"]]
        for role in roles:
            del self.environment[role]["REDIS_URL"]

    def make_legacy_rollback(self, file_role):
        self.use_file_queue(file_role)
        self.defer_rollback_between_the_stops("active")
        self.make_journal_legacy()

    def make_journal_legacy(self):
        journal = json.loads(self.app.journal.read_text())
        del journal["redisDigest"]
        journal.pop("redisFileRoles", None)
        self.app.save(journal)
        self.guard.reset_mock(side_effect=True)

    def test_old_journal_never_starts_stopped_worker_on_changed_file_even_on_retry(self):
        self.make_legacy_rollback("worker")
        self.stop("worker")
        self.runtime["REDIS_URL"] = ["redis://127.0.0.1:6379/5"]
        events = list(self.events)
        for _ in range(2):
            with self.assertRaisesRegex(application.RollbackPending, "production queue"):
                self.app.recover()
            self.assertEqual(self.events, events)
            self.assertTrue(self.app.journal.exists())
        self.runtime["REDIS_URL"] = [self.environment["web"]["REDIS_URL"]]
        self.app.recover()
        self.assertFalse(self.app.journal.exists())

    def test_old_worker_file_source_survives_losing_the_last_unit_before_retry(self):
        self.make_legacy_rollback("worker")
        self.stop("worker")
        with patch.object(self.app, "choose_overlay", side_effect=OSError("interrupted")):
            with self.assertRaisesRegex(OSError, "interrupted"):
                self.app.recover()
        self.assertEqual(json.loads(self.app.journal.read_text())["redisFileRoles"], ["worker"])
        self.runtime["REDIS_URL"] = ["redis://127.0.0.1:6379/5"]
        events = list(self.events)
        with self.assertRaisesRegex(application.RollbackPending, "production queue"):
            self.app.recover()
        self.assertEqual(self.events, events)

    def test_old_journal_proves_inherited_web_port_without_using_an_unrelated_file(self):
        self.environment["web"] = self.environment["web"] | {"PORT": "3100"}
        self.runtime["REDIS_URL"] = ["redis://127.0.0.1:6379/5"]
        self.defer_rollback_between_the_stops("active")
        self.make_journal_legacy()
        self.stop("web")
        self.app.recover()
        self.assertEqual({call.args[4] for call in self.guard.call_args_list}, {self.environment["worker"]["REDIS_URL"]})
        self.assertFalse(self.app.journal.exists())

    def test_old_journal_proves_stopped_inherited_web_from_live_worker_file(self):
        self.make_legacy_rollback("worker")
        self.stop("web")
        self.app.recover()
        self.assertFalse(self.app.journal.exists())

    def test_old_journal_proves_stopped_worker_from_web_on_the_configured_port(self):
        self.app.config["web_port"] = 4100
        self.environment["web"] = self.environment["web"] | {"PORT": "4100"}
        self.make_legacy_rollback("web")
        self.stop("worker")
        self.app.recover()
        self.assertFalse(self.app.journal.exists())

    def test_old_journal_cannot_infer_an_unrelated_stopped_unit_environment(self):
        self.environment["web"] = self.environment["web"] | {"UNRELATED": "unknown"}
        self.make_legacy_rollback("web")
        self.stop("web")
        with self.assertRaisesRegex(application.RollbackPending, "production queue"):
            self.app.recover()
        self.guard.assert_not_called()
        self.assertTrue(self.app.journal.exists())

    def test_old_journal_with_neither_unit_running_requires_manual_recovery(self):
        self.make_legacy_rollback("worker")
        for role in application.ROLES:
            self.stop(role)
        events = list(self.events)
        with self.assertRaisesRegex(application.RollbackPending, "production queue"):
            self.app.recover()
        self.assertEqual(self.events, events)
        self.assertTrue(self.app.journal.exists())

    def reboot_during_legacy_overlay_change(self):
        self.make_legacy_rollback("web")
        self.overlays["worker"] = None
        self.systemctl("daemon-reload")
        self.events.clear()
        self.loader_calls.clear()

    def test_legacy_recovery_qualifies_each_live_unit_against_its_installed_release(self):
        self.reboot_during_legacy_overlay_change()

        def environment(role, view, root, commit):
            self.assertEqual(view["WorkingDirectory"], str(root / "apps" / role))
            self.assertEqual(commit, self.commit if root == self.target else application.LEGACY_RELEASE)
            return dict(self.environment[role])

        with patch.object(application, "process_environment", side_effect=environment) as observed:
            self.app.recover()
        self.assertEqual([(call.args[0], call.args[2]) for call in observed.call_args_list[:2]],
                         [("web", self.target), ("worker", self.before)])
        self.assertEqual(self.loader_calls[0][0], self.target)
        self.assertEqual(self.events, [("stop", "web"), ("start", "web")])
        self.assertTrue(self.guard.called)
        for call in self.guard.call_args_list:
            self.assertEqual((call.args[0], call.kwargs["paired_release"]), (self.target, self.before))
        self.assertFalse(self.app.journal.exists())

    def reboot_with_original_web(self):
        self.make_legacy_rollback("worker")
        self.overlays["web"] = None
        self.systemctl("daemon-reload")
        self.events.clear()
        self.web_fence.reset_mock()
        self.web_retire.reset_mock()
        application.worker_queue_connections.reset_mock()

    def test_mixed_recovery_closes_original_web_until_original_worker_is_ready(self):
        self.reboot_with_original_web()

        def connected(root, commit, view):
            self.assertEqual((root, commit), (self.before, application.LEGACY_RELEASE))
            self.assertEqual(self.get_view("web")["ActiveState"], "inactive")
            self.events.append(("verified", "worker"))
            return True

        application.worker_queue_connections.side_effect = connected
        self.app.recover()
        self.web_fence.assert_called_once_with("/system.slice/bitovp-web.service")
        self.web_retire.assert_not_called()
        self.assertEqual(self.events, [("stop", "web"), ("stop", "worker"), ("start", "worker"),
                                       ("verified", "worker"), ("start", "web")])
        self.assertFalse(self.app.journal.exists())

    def test_mixed_recovery_keeps_original_web_down_if_restored_worker_is_unready(self):
        self.reboot_with_original_web()
        application.worker_queue_connections.return_value = False
        with self.assertRaisesRegex(RuntimeError, "queue connections did not start"):
            self.app.recover()
        self.assertEqual(self.get_view("web")["ActiveState"], "inactive")
        self.assertNotIn(("start", "web"), self.events)
        self.assertTrue(self.app.journal.exists())

    def test_mixed_recovery_deferral_does_not_reopen_original_web_on_candidate_worker(self):
        self.reboot_with_original_web()
        self.guard.side_effect = [None, None, DeploymentDeferred("work appeared")]
        with self.assertRaisesRegex(application.RollbackPending, "work appeared"):
            self.app.recover()
        self.assertEqual(self.events, [("stop", "web")])
        self.assertTrue(self.app.journal.exists())
        self.guard.reset_mock(side_effect=True)
        self.app.recover()
        self.assertEqual(self.events[-3:], [("stop", "worker"), ("start", "worker"), ("start", "web")])
        self.assertFalse(self.app.journal.exists())

    def test_mixed_retry_rechecks_non_candidate_worker_before_drain(self):
        self.reboot_during_legacy_overlay_change()
        self.guard.side_effect = DeploymentDeferred("work appeared")
        with self.assertRaisesRegex(application.RollbackPending, "work appeared"):
            self.app.recover()
        self.assertIn("redisDigest", json.loads(self.app.journal.read_text()))
        self.guard.reset_mock(side_effect=True)
        self.environment["worker"]["REDIS_URL"] = "redis://127.0.0.1:6379/5"
        with self.assertRaisesRegex(application.RollbackPending, "production queue"):
            self.app.recover()
        self.guard.assert_not_called()
        self.assertEqual(self.events, [])
        self.assertTrue(self.app.journal.exists())

    def test_mixed_retry_rechecks_non_candidate_web_before_drain(self):
        self.reboot_with_original_web()
        self.guard.side_effect = DeploymentDeferred("work appeared")
        with self.assertRaisesRegex(application.RollbackPending, "work appeared"):
            self.app.recover()
        self.guard.reset_mock(side_effect=True)
        self.environment["web"]["REDIS_URL"] = "redis://127.0.0.1:6379/5"
        with self.assertRaisesRegex(application.RollbackPending, "production queue"):
            self.app.recover()
        self.guard.assert_not_called()
        self.assertEqual(self.events, [])

    def test_mixed_deferral_never_reopens_candidate_web_on_the_original_worker(self):
        self.reboot_during_legacy_overlay_change()

        def unavailable(*args, **kwargs):
            self.stop("web")
            raise DeploymentDeferred("work appeared")

        self.guard.side_effect = unavailable
        with self.assertRaisesRegex(application.RollbackPending, "work appeared"):
            self.app.recover()
        self.assertEqual(self.events, [("stop", "web")])
        self.assertEqual(self.get_view("worker")["ActiveState"], "active")

    def test_recovery_rechecks_both_bindings_between_admission_scans(self):
        self.reboot_during_legacy_overlay_change()

        def change_queue(*args, **kwargs):
            self.environment["worker"]["REDIS_URL"] = "redis://127.0.0.1:6379/5"

        self.guard.side_effect = change_queue
        with self.assertRaisesRegex(application.RollbackPending, "production queue"):
            self.app.recover()
        self.guard.assert_called_once()
        self.assertEqual(self.events, [])

    def test_original_web_already_down_must_stay_inactive_through_worker_stop(self):
        self.reboot_with_original_web()
        self.stop("web")
        self.events.clear()
        self.verify_watch_fence.side_effect = lambda: self.views["web"].update(ActiveState="active", MainPID="2000")
        with self.assertRaisesRegex(RuntimeError, "web"):
            self.app.recover()
        self.assertNotIn(("stop", "worker"), self.events)
        self.assertTrue(self.app.journal.exists())

    def test_transient_restart_of_an_inactive_web_during_worker_stop_is_detected(self):
        self.reboot_with_original_web()
        self.stop("web")
        self.views["web"]["InvocationID"] = "a" * 32

        def stop(role, *args):
            self.stop(role)
            self.views["web"]["InvocationID"] = "b" * 32

        self.app.stop = stop
        with self.assertRaisesRegex(application.RollbackPending, "web changed"):
            self.app.recover()
        self.assertTrue(self.app.journal.exists())
        self.assertNotIn(("start", "web"), self.events)

    def test_restarted_web_during_worker_stop_cannot_skip_admission_verification(self):
        self.reboot_with_original_web()

        def stop(role, *args):
            self.stop(role)
            if role == "worker":
                self.views["web"].update(ActiveState="active", MainPID="2000")

        self.app.stop = stop
        with self.assertRaisesRegex(RuntimeError, "web"):
            self.app.recover()
        self.assertTrue(self.app.journal.exists())
        self.assertFalse((self.app.state / "app-release.json").exists())

    def test_mixed_legacy_recovery_rejects_an_unrecorded_release(self):
        self.reboot_during_legacy_overlay_change()
        self.views["worker"] = self.view("worker", self.before.parent / "unrecorded", True)
        with self.assertRaisesRegex(RuntimeError, "outside the updater"):
            self.app.recover()
        self.guard.assert_not_called()
        self.assertEqual(self.events, [])

    def test_mixed_legacy_recovery_refuses_disagreement_before_any_candidate_stop(self):
        self.reboot_during_legacy_overlay_change()
        self.runtime["REDIS_URL"] = ["redis://127.0.0.1:6379/1"]
        with self.assertRaisesRegex(application.RollbackPending, "production queue"):
            self.app.recover()
        self.guard.assert_not_called()
        self.assertEqual(self.events, [])
        self.assertTrue(self.app.journal.exists())

    def test_old_journal_can_recover_a_file_backed_web_with_a_bound_worker(self):
        self.make_legacy_rollback("web")
        self.stop("web")
        self.app.recover()
        self.assertFalse(self.app.journal.exists())
        self.assertEqual(self.events[-2:], [("start", "worker"), ("start", "web")])

    def test_old_journal_can_bind_the_worker_file_to_an_inherited_web_queue(self):
        self.make_legacy_rollback("worker")
        self.app.recover()
        self.assertFalse(self.app.journal.exists())

    def test_legacy_binding_survives_an_interruption_after_the_inherited_unit_stops(self):
        self.make_legacy_rollback("worker")
        self.guard.side_effect = [None, None, OSError("interrupted")]
        with self.assertRaisesRegex(OSError, "interrupted"):
            self.app.recover()
        self.assertEqual(self.get_view("web")["ActiveState"], "inactive")
        self.assertNotIn(self.environment["web"]["REDIS_URL"], self.app.journal.read_text())
        self.guard.reset_mock(side_effect=True)
        self.app.recover()
        self.assertFalse(self.app.journal.exists())

    def test_old_journal_requires_agreement_before_stopping_mixed_units(self):
        self.make_legacy_rollback("web")
        self.runtime["REDIS_URL"] = ["redis://127.0.0.1:6379/5"]
        with self.assertRaisesRegex(application.RollbackPending, "production queue"):
            self.app.recover()
        self.guard.assert_not_called()

    def test_old_journal_cannot_start_a_web_with_a_changed_file_queue(self):
        self.make_legacy_rollback("web")
        self.stop("web")
        self.runtime["REDIS_URL"] = ["redis://127.0.0.1:6379/5"]
        with self.assertRaisesRegex(application.RollbackPending, "production queue"):
            self.app.recover()
        self.assertEqual(self.get_view("web")["ActiveState"], "inactive")
        self.assertTrue(self.app.journal.exists())

    def test_old_journal_cannot_bind_a_file_only_worker_during_recovery(self):
        self.use_file_queue("worker", "web")
        self.defer_rollback_between_the_stops("active")
        journal = json.loads(self.app.journal.read_text())
        del journal["redisDigest"]
        journal.pop("redisFileRoles", None)
        self.app.save(journal)
        self.guard.reset_mock(side_effect=True)
        self.stop("web")
        self.runtime["REDIS_URL"] = ["redis://127.0.0.1:6379/5"]
        with self.assertRaisesRegex(application.RollbackPending, "production queue"):
            self.app.recover()
        self.guard.assert_not_called()
        self.assertEqual(self.get_view("worker")["ActiveState"], "active")
        self.assertTrue(self.app.journal.exists())

    def test_immediate_rollback_checks_the_live_candidate_before_draining(self):
        def failed_start(*args):
            self.environment["worker"]["REDIS_URL"] = "redis://127.0.0.1:6379/5"
            self.guard.reset_mock()
            raise RuntimeError("Worker settings changed")

        self.app.process_proof.side_effect = failed_start
        with self.assertRaisesRegex(application.RollbackPending, "production queue"):
            self.activate()
        self.assertEqual(self.events[-1], ("start", "worker"))
        self.guard.assert_not_called()
        self.assertTrue(self.app.journal.exists())

    def test_immediate_rollback_checks_that_file_did_not_change_back_after_start(self):
        self.use_file_queue("worker")

        def verify(root, settings=None, payload=None):
            if root == self.target:
                # The Worker started on another queue. Even restoring the
                # preflight file contents cannot restore the running process.
                self.file_change.return_value = 6000
                self.guard.reset_mock()
                return False
            return True

        self.app.verify.side_effect = verify
        with self.assertRaisesRegex(application.RollbackPending, "production queue"):
            self.activate()
        self.assertEqual(self.events[-1], ("start", "web"))
        self.guard.assert_not_called()
        self.assertTrue(self.app.journal.exists())

    def test_rollback_cannot_stop_a_replacement_worker_with_an_unverified_binding(self):
        def replaced(*args, **kwargs):
            self.views["worker"]["MainPID"] = "2000"

        def verify(root, settings=None, payload=None):
            if root == self.target:
                self.guard.side_effect = replaced
                return False
            return True

        self.app.verify.side_effect = verify
        with self.assertRaisesRegex(application.RollbackPending, "changed"):
            self.activate()
        self.assertEqual(self.get_view("worker")["ActiveState"], "active")
        self.assertTrue(self.app.journal.exists())

    def test_fallback_cannot_substitute_for_a_live_pid_during_restart(self):
        def failed_start(*args):
            self.views["worker"]["ActiveState"] = "activating"
            self.guard.reset_mock()
            raise RuntimeError("unexpected worker state")

        self.app.process_proof.side_effect = failed_start
        with self.assertRaisesRegex(application.RollbackPending, "production queue"):
            self.activate()
        self.guard.assert_not_called()
        self.assertTrue(self.app.journal.exists())

    def test_immediate_rollback_keeps_the_bound_url_between_restarts(self):
        def verify(root, settings=None, payload=None):
            if root == self.target:
                for view in self.views.values():
                    view.update(ActiveState="activating", MainPID="0")
                self.guard.reset_mock()
                return False
            return True

        self.app.verify.side_effect = verify
        with self.assertRaisesRegex(RuntimeError, "failed health verification"):
            self.activate()
        self.assertEqual({call.args[4] for call in self.guard.call_args_list}, {self.environment["worker"]["REDIS_URL"]})
        self.assertFalse(self.app.journal.exists())

    def test_candidate_cannot_be_published_after_its_file_queue_changes(self):
        self.use_file_queue("web", "worker")

        def start(role):
            self.runtime["REDIS_URL"] = ["redis://127.0.0.1:6379/5"]
            self.start(role)

        self.app.start = start
        with self.assertRaisesRegex(application.RollbackPending, "production queue"):
            self.activate()
        self.assertFalse((self.app.state / "app-release.json").exists())
        self.assertTrue(self.app.journal.exists())
        self.monitor.assert_not_called()

    def test_verified_candidate_recovery_rechecks_both_effective_queues(self):
        self.use_file_queue("web")
        with patch.object(self.app, "publish_release_state", side_effect=OSError("interrupted")):
            with self.assertRaisesRegex(OSError, "interrupted"):
                self.activate()
        self.runtime["REDIS_URL"] = ["redis://127.0.0.1:6379/5"]
        self.guard.reset_mock()
        with self.assertRaisesRegex(application.RollbackPending, "production queue"):
            self.app.recover()
        self.guard.assert_not_called()
        self.assertTrue(self.app.journal.exists())
        self.assertFalse((self.app.state / "app-release.json").exists())

    def test_recovery_after_both_candidates_stopped_rechecks_the_restored_queue(self):
        self.use_file_queue("worker")
        self.defer_rollback_between_the_stops("active")
        self.guard.reset_mock(side_effect=True)
        for role in application.ROLES:
            self.stop(role)
        self.runtime["REDIS_URL"] = ["redis://127.0.0.1:6379/5"]
        with self.assertRaisesRegex(application.RollbackPending, "production queue"):
            self.app.recover()
        self.guard.assert_not_called()
        self.assertTrue(self.app.journal.exists())
        self.assertFalse((self.app.state / "app-release.json").exists())
        for role in application.ROLES:
            self.assertEqual(self.get_view(role)["ActiveState"], "inactive")

    def test_rollback_does_not_reopen_web_if_its_file_changed_during_deferred_stop(self):
        self.use_file_queue("web")

        def defer(*args, **kwargs):
            if self.views["web"]["ActiveState"] != "active":
                self.runtime["REDIS_URL"] = ["redis://127.0.0.1:6379/5"]
                raise DeploymentDeferred("work appeared")

        def verify(root, settings=None, payload=None):
            if root == self.target:
                self.guard.side_effect = defer
                return False
            return True

        self.app.verify.side_effect = verify
        with self.assertRaises(application.RollbackPending):
            self.activate()
        self.assertEqual(self.get_view("web")["ActiveState"], "inactive")
        self.assertTrue(self.app.journal.exists())

    def test_restore_checks_worker_binding_before_starting_web(self):
        self.defer_rollback_between_the_stops("active")
        self.guard.reset_mock(side_effect=True)
        for role in application.ROLES:
            self.stop(role)

        def start(role):
            self.start(role)
            if role == "worker":
                self.environment["worker"] = self.environment[role] | {"REDIS_URL": "redis://127.0.0.1:6379/5"}

        self.app.start = start
        with self.assertRaisesRegex(application.RollbackPending, "production queue"):
            self.app.recover()
        self.assertEqual(self.get_view("web")["ActiveState"], "inactive")
        self.assertTrue(self.app.journal.exists())

    def test_candidate_web_must_still_match_its_planned_file_before_admission(self):
        self.use_file_queue("web")

        def changed(*args):
            self.runtime["REDIS_URL"] = ["redis://127.0.0.1:6379/5"]
            return True

        application.worker_queue_connections.side_effect = changed
        with self.assertRaisesRegex(application.RollbackPending, "production queue"):
            self.activate()
        self.assertNotIn(("start", "web"), self.events)
        self.assertTrue(self.app.journal.exists())

    def test_worker_replaced_during_final_watch_check_is_not_stopped(self):
        def replace_worker():
            if self.get_view("web")["ActiveState"] != "active" and self.verify_watch_fence.call_count == 3:
                self.views["worker"]["MainPID"] = "2000"

        self.verify_watch_fence.side_effect = replace_worker
        with self.assertRaisesRegex(DeploymentDeferred, "changed"):
            self.activate()
        self.assertNotIn(("stop", "worker"), self.events)

    def test_web_replaced_during_final_web_check_is_not_stopped(self):
        self.verify_web_fence.side_effect = lambda: self.views["web"].update(MainPID="2000")
        with self.assertRaisesRegex(DeploymentDeferred, "changed"):
            self.activate()
        self.assertEqual(self.events, [])

    def test_rollback_stops_a_candidate_web_that_is_between_restarts(self):
        def verify(root, settings=None, payload=None):
            if root == self.target:
                # systemd reports a crash-looping unit as activating, with no process or cgroup.
                self.views["web"].update(ActiveState="activating", MainPID="0", ControlGroup="")
                return False
            return True

        self.app.verify.side_effect = verify
        with self.assertRaisesRegex(RuntimeError, "failed health verification"):
            self.activate()
        self.web_retire.assert_called_once_with("")
        self.assertEqual(self.events[-4:], [("stop", "web"), ("stop", "worker"),
                                            ("start", "worker"), ("start", "web")])
        self.assertEqual(self.overlays, dict.fromkeys(application.ROLES))
        self.assertFalse(self.app.journal.exists())

    def test_rollback_waits_for_the_cgroup_of_a_failed_candidate(self):
        def verify(root, settings=None, payload=None):
            if root == self.target:
                self.views["worker"].update(ActiveState="failed", MainPID="0")
                return False
            return True

        self.app.verify.side_effect = verify
        cgroups = self.app.state / "cgroups"
        events = cgroups / "system.slice/bitovp-worker.service/cgroup.events"
        events.parent.mkdir(parents=True)
        events.write_text("populated 1\n")
        with patch.object(application, "CGROUP_ROOT", cgroups):
            with self.assertRaisesRegex(RuntimeError, "Native worker cgroup remains populated"):
                self.activate()
            self.assertEqual(self.overlays, dict.fromkeys(application.ROLES, self.commit))
            self.assertTrue(self.app.journal.exists())
            self.assertEqual(self.events, [("stop", "web"), ("stop", "worker"), ("start", "worker"), ("start", "web")])

            events.write_text("populated 0\n")
            self.app.recover()
        self.assertEqual(self.overlays, dict.fromkeys(application.ROLES))
        self.assertEqual(self.events[-3:], [("stop", "web"), ("start", "worker"), ("start", "web")])
        self.assertFalse(self.app.journal.exists())

    def test_rollback_starts_the_previous_release_whatever_is_reported_after_the_candidate_stopped(self):
        def lost_or_busy(*_args, **_kwargs):
            if self.views["worker"]["ActiveState"] != "active":
                raise DeploymentDeferred("reported after the candidate stopped")

        def verify(root, settings=None, payload=None):
            if root == self.target:
                self.verify_watch_fence.side_effect = lost_or_busy
                self.guard.side_effect = lost_or_busy
                self.app.db.quiet.side_effect = lost_or_busy
                return False
            return True

        self.app.verify.side_effect = verify
        with self.assertRaisesRegex(RuntimeError, "failed health verification"):
            self.activate()
        self.assertEqual(self.events[-4:], [("stop", "web"), ("stop", "worker"),
                                            ("start", "worker"), ("start", "web")])
        self.assertEqual(self.overlays, dict.fromkeys(application.ROLES))
        self.assertFalse(self.app.journal.exists())

    def assert_rollback_after_final_stop_failure(self, command_failure=None):
        failure = DeploymentDeferred("watch lease lost during the final candidate stop")

        def stop(role, former, timeout, renew_watch, renew_web):
            final_candidate = role == "worker" and self.overlays[role] == self.commit

            def watch():
                if final_candidate:
                    raise failure
                renew_watch()

            def complete_stop(*_args, renew, **_kwargs):
                renew()
                self.stop(role)
                if final_candidate and command_failure is not None:
                    raise command_failure

            with patch.object(application, "systemctl", side_effect=complete_stop):
                return application.Application.stop(self.app, role, former, timeout, watch, renew_web)

        self.app.stop = stop
        self.app.verify.side_effect = lambda root, settings=None, payload=None: root == self.before
        with patch("builtins.print") as printed:
            with self.assertRaisesRegex(RuntimeError, "failed health verification"):
                self.activate()
        messages = [entry.args[0] for entry in printed.call_args_list]
        self.assertTrue(any(str(failure) in message for message in messages))
        if command_failure is not None:
            self.assertTrue(any(str(command_failure) in message for message in messages))
        self.assertEqual(self.events[-4:], [("stop", "web"), ("stop", "worker"),
                                            ("start", "worker"), ("start", "web")])
        self.assertEqual(self.overlays, dict.fromkeys(application.ROLES))
        self.assertFalse(self.app.journal.exists())

    def test_rollback_restores_previous_release_after_watch_renewal_fails_during_final_stop(self):
        self.assert_rollback_after_final_stop_failure()

    def test_rollback_restores_previous_release_when_final_stop_client_times_out_after_exit(self):
        self.assert_rollback_after_final_stop_failure(RuntimeError("systemd stop did not complete"))

    def test_rollback_that_cannot_stop_the_candidate_is_a_failure_and_not_a_deferral(self):
        def verify(root, settings=None, payload=None):
            if root == self.target:
                self.guard.side_effect = DeploymentDeferred("provider operation still active")
                return False
            return True

        self.app.verify.side_effect = verify
        with self.assertRaises(application.RollbackPending) as raised:
            self.activate()
        self.assertNotIsInstance(raised.exception, DeploymentDeferred)
        self.assertEqual(str(raised.exception), f"Unverified candidate main-{self.commit} is still installed: "
                                                "provider operation still active")
        self.assertRegex(str(raised.exception.__cause__.__context__), "failed health verification")
        self.assertEqual(self.events, [("stop", "web"), ("stop", "worker"), ("start", "worker"), ("start", "web")])
        self.assertEqual(self.overlays, dict.fromkeys(application.ROLES, self.commit))
        self.assertTrue(self.app.journal.exists())
        self.guard.side_effect = None
        self.app.recover()
        self.assertEqual(self.events[-4:], [("stop", "web"), ("stop", "worker"),
                                            ("start", "worker"), ("start", "web")])
        self.assertEqual(self.overlays, dict.fromkeys(application.ROLES))
        self.assertFalse(self.app.journal.exists())

    def defer_rollback_between_the_stops(self, worker_state):
        def verify(root, settings=None, payload=None):
            if root == self.target:
                self.views["worker"]["ActiveState"] = worker_state
                if worker_state == "activating":
                    self.views["worker"]["MainPID"] = "0"
                self.guard.side_effect = [None, None, DeploymentDeferred("work appeared")]
                return False
            return True

        self.app.verify.side_effect = verify
        with self.assertRaisesRegex(application.RollbackPending, "work appeared"):
            self.activate()
        self.assertEqual(self.overlays, dict.fromkeys(application.ROLES, self.commit))
        self.assertTrue(self.app.journal.exists())
        return self.events[4:]

    def test_rollback_deferred_between_the_stops_resumes_the_candidate_web(self):
        self.assertEqual(self.defer_rollback_between_the_stops("active"), [("stop", "web"), ("start", "web")])

    def test_rollback_deferred_between_the_stops_keeps_the_web_stopped_without_its_worker(self):
        # systemd reports a crash-looping Worker as activating.
        self.assertEqual(self.defer_rollback_between_the_stops("activating"), [("stop", "web")])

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
        self.app.verify.side_effect = lambda root, settings=None, payload=None: root == self.before
        with self.assertRaisesRegex(RuntimeError, "failed health verification"):
            self.activate()
        self.assertLess(self.events.index("backup-restored"), self.events.index("migrate"))
        self.assertEqual(self.app.db.ledger.return_value, applied | {"new": digest(self.sql)})
        self.assertEqual(self.overlays, dict.fromkeys(application.ROLES))
        self.assertTrue(list(self.app.state.glob("database-*.json")))
        self.monitor.assert_not_called()

    def test_same_commit_needs_matching_and_fresh_web_and_worker_queues(self):
        self.overlays = dict.fromkeys(application.ROLES, self.commit)
        self.systemctl("daemon-reload")
        self.use_file_queue("web")
        for url, changed in (("redis://127.0.0.1:6379/1", 4000), (self.environment["worker"]["REDIS_URL"], 6000)):
            with self.subTest(changed=changed):
                self.runtime["REDIS_URL"] = [url]
                self.file_change.return_value = changed
                with self.assertRaisesRegex(RuntimeError, "production queue"):
                    self.activate()
                self.monitor.assert_not_called()
                self.assertFalse((self.app.state / "app-release.json").exists())
                self.assertEqual(self.events, [])

    def test_same_commit_rejects_a_replacement_during_queue_verification(self):
        self.overlays = dict.fromkeys(application.ROLES, self.commit)
        self.systemctl("daemon-reload")
        self.use_file_queue("web")

        def replaced(*args):
            self.views["web"]["MainPID"] = "2000"
            return self.load(*args)

        with patch.object(application, "loaded_settings", side_effect=replaced):
            with self.assertRaisesRegex(RuntimeError, "processes changed"):
                self.activate()
        self.monitor.assert_not_called()
        self.assertFalse((self.app.state / "app-release.json").exists())

    def test_same_commit_accepts_consistent_file_queues_without_a_cutover_journal(self):
        self.overlays = dict.fromkeys(application.ROLES, self.commit)
        self.systemctl("daemon-reload")
        self.use_file_queue("web", "worker")
        self.activate()
        self.app.verify.assert_called_once()
        self.assertEqual(self.loader_calls, [(self.target, self.app.user, ("REDIS_URL",))])
        self.monitor.assert_called_once_with()
        self.assertEqual(self.events, [])

    def test_monitor_failure_preserves_verified_application_and_retries_without_stopping(self):
        committed = self.release_record(self.target, self.commit, {
            "path": str(self.before), "commit": application.LEGACY_RELEASE,
        })

        def grafana_unavailable():
            self.assertEqual(self.read_app_release(), committed)
            raise RuntimeError("Grafana unavailable")

        self.monitor.side_effect = grafana_unavailable
        with self.assertRaisesRegex(RuntimeError, "Grafana unavailable"):
            self.activate()
        self.assertEqual(self.overlays, dict.fromkeys(application.ROLES, self.commit))
        self.assertFalse(self.app.journal.exists())
        self.events.clear()
        self.monitor.side_effect = None
        self.activate()
        self.assertEqual(self.events, [])
        self.assertEqual(self.monitor.call_count, 2)
        self.assertEqual(self.read_app_release(), committed)

    def test_recover_publishes_verified_pair_after_interrupted_receipt_write(self):
        history = self.app.state / "app-release.json"
        write_json = application.atomic_json

        def missed_receipt(path, value):
            if path == history:
                raise OSError("interrupted receipt write")
            write_json(path, value)

        with patch.object(application, "atomic_json", side_effect=missed_receipt):
            with self.assertRaisesRegex(OSError, "interrupted receipt write"):
                self.activate()
        self.assertTrue(self.app.journal.exists())
        self.assertFalse(history.exists())
        self.monitor.assert_not_called()
        self.events.clear()
        self.app.recover()
        self.assertEqual(self.events, [])
        self.assertFalse(self.app.journal.exists())
        self.assertEqual(self.read_app_release(), self.release_record(self.target, self.commit, {
            "path": str(self.before), "commit": application.LEGACY_RELEASE,
        }))

    def test_rollback_restores_previous_pair_after_interrupted_journal_clear(self):
        previous = self.record_prior_cutover()
        with patch.object(self.app, "clear", side_effect=OSError("interrupted journal clear")):
            with self.assertRaisesRegex(OSError, "interrupted journal clear"):
                self.activate()
        self.assertTrue(self.app.journal.exists())
        self.assertEqual(self.read_app_release()["current"]["path"], str(self.target))
        self.app.verify.side_effect = lambda root, settings=None, payload=None: root == self.before
        self.app.recover()
        self.assertEqual(self.read_app_release(), previous)
        self.assertFalse(self.app.journal.exists())

    def test_recover_resumes_original_from_a_journaled_mixed_overlay(self):
        old = {"old": digest(self.sql)}
        self.app.save({
            "candidate": str(self.target), "before": str(self.before), "beforeLedger": old, "targetLedger": old,
            "settings": {role: application.settings_digest(env) for role, env in self.environment.items()},
            "redisDigest": hashlib.sha256(self.environment["worker"]["REDIS_URL"].encode()).hexdigest(),
            "redisFileRoles": [],
            "original": dict.fromkeys(application.ROLES),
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
