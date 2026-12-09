import io
import sys
import tarfile
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import update

COMMIT = "a" * 40
NEXT = "b" * 40
REPO = "example/bitovp"
ACTIONS = update.ACTIONS


def check(name, *, commit=COMMIT, app=ACTIONS, identifier=1, status="completed", conclusion="success"):
    return {
        "name": name, "head_sha": commit, "app": {"id": app}, "id": identifier,
        "status": status, "conclusion": conclusion,
    }


class ChecksTest(unittest.TestCase):
    def test_checks_follow_active_rules_plus_upgrade_rehearsal(self):
        rules = [
            {"type": "pull_request"},
            {"type": "non_fast_forward"},
            {"type": "required_status_checks", "parameters": {"required_status_checks": [
                {"context": "build", "integration_id": ACTIONS},
                {"context": "content", "integration_id": 12},
            ]}},
        ]
        self.assertEqual(update.required_checks(rules), {
            ("build", ACTIONS), ("content", 12),
            ("upgrade-and-rollback", ACTIONS), ("upgrade-vod-drafts", ACTIONS),
        })
        with self.assertRaisesRegex(RuntimeError, "must enforce"):
            update.required_checks(rules[2:])

    def test_old_runs_and_other_apps_cannot_satisfy_a_check(self):
        required = {("build", ACTIONS), ("quality", ACTIONS), ("site-check", ACTIONS)}
        runs = [
            check("build"),
            check("build", identifier=2, status="in_progress", conclusion=None),
            check("quality", commit=NEXT),
            check("quality", app=43),
            check("site-check"),
            check("optional", conclusion="failure"),
        ]
        self.assertEqual(update.pending_checks(COMMIT, required, runs), ["build", "quality"])
        runs.extend([check("build", identifier=3), check("quality")])
        self.assertEqual(update.pending_checks(COMMIT, required, runs), [])

    def test_source_verification_rejects_modified_bytes_and_forged_symlinks(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            archive = root / "source.tar"
            with tarfile.open(archive, "w") as stream:
                member = tarfile.TarInfo("SOURCE_REVISION")
                member.size = len(COMMIT)
                stream.addfile(member, io.BytesIO(COMMIT.encode()))
            tree = root / "tree"
            tree.mkdir()
            source = tree / "SOURCE_REVISION"
            source.write_text(COMMIT)
            update.source_matches(archive, tree)
            source.write_text(NEXT)
            with self.assertRaisesRegex(RuntimeError, "changed tracked source"):
                update.source_matches(archive, tree)
            source.unlink()
            external = root / "elsewhere"
            external.write_text(COMMIT)
            source.symlink_to(external)
            with self.assertRaisesRegex(RuntimeError, "changed tracked source"):
                update.source_matches(archive, tree)


class SynchronizeTest(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.state = Path(directory)
        self.candidate = self.state / "candidate"
        self.config = {"repository": REPO}

        class Deferred(Exception):
            pass

        self.app = SimpleNamespace(DeploymentDeferred=Deferred)
        self.app.recover = Mock()
        self.monitor = Mock()
        self.recover_monitor = Mock()

        def activate(*args):
            args[-1]()

        self.app.activate = Mock(side_effect=activate)
        self.enterContext(patch.dict(sys.modules, {
            "application": self.app,
            "grafana": SimpleNamespace(promote=self.monitor, recover=self.recover_monitor),
        }))
        self.enterContext(patch.object(update, "STATE", self.state))
        self.upstream = self.enterContext(patch.object(update, "upstream_commit", return_value=COMMIT))
        self.eligibility = self.enterContext(patch.object(update, "eligibility", return_value=[]))
        self.build = self.enterContext(patch.object(update, "build", return_value=(self.candidate, False)))
        self.active = self.enterContext(patch.object(update, "active_releases", return_value=set()))
        self.cleanup = self.enterContext(patch.object(update, "cleanup_releases"))
        self.log = self.enterContext(patch.object(update, "say"))

    def test_unqualified_and_check_only_never_build(self):
        self.eligibility.return_value = ["build"]
        update.synchronize(self.config)
        self.log.assert_called_with(f"WAIT_CI {COMMIT}: build")
        self.build.assert_not_called()
        self.app.activate.assert_not_called()
        self.recover_monitor.assert_called_once_with(self.config)
        self.app.recover.reset_mock()
        self.recover_monitor.reset_mock()
        self.eligibility.return_value = []
        update.synchronize(self.config, check_only=True)
        self.log.assert_called_with(f"ELIGIBLE {COMMIT}")
        self.app.recover.assert_not_called()
        self.recover_monitor.assert_not_called()
        self.build.assert_not_called()

    def test_main_moving_during_build_does_not_activate_old_bytes(self):
        self.upstream.side_effect = [COMMIT, NEXT]
        update.synchronize(self.config)
        self.build.assert_called_once_with(REPO, COMMIT, self.config)
        self.app.activate.assert_not_called()
        self.log.assert_called_with(f"SUPERSEDED {COMMIT}")

    def test_rechecks_required_checks_after_build(self):
        self.build.return_value = self.candidate, True
        self.eligibility.side_effect = [[], ["build"]]
        update.synchronize(self.config)
        self.assertEqual(self.eligibility.call_count, 2)
        self.log.assert_called_with(f"WAIT_CI {COMMIT}: build")
        self.app.activate.assert_not_called()

    def test_retained_predecessor_is_the_app_record_even_if_grafana_never_confirmed_it(self):
        prior, current = update.release_path(COMMIT), update.release_path(NEXT)
        self.active.return_value = {current}
        update.write_json(self.state / "app-release.json", {
            "schema": 1, "current": {"path": str(current), "commit": NEXT},
            "predecessor": {"path": str(prior), "commit": COMMIT},
        })
        self.assertEqual(update.protected_releases(), {current, prior})

    def test_receipt_means_both_targets_verified_by_same_revision(self):
        update.synchronize(self.config)
        self.monitor.assert_called_once_with(self.candidate, COMMIT, self.config)
        self.assertEqual(update.read_json(self.state / "deployed.json")["commit"], COMMIT)
        update.synchronize(self.config)
        self.eligibility.assert_called_once_with(REPO, COMMIT)
        self.build.assert_called_once()

    def test_opt_out_recovers_pending_grafana_before_ci(self):
        target = {"user": "monitor", "dashboard": "/srv/monitor/live.json"}
        update.write_json(self.state / "grafana-target.json", target)
        self.eligibility.return_value = ["build"]
        update.synchronize(self.config)
        self.assertEqual(self.recover_monitor.call_args_list[0].args, ({"grafana": target},))
        self.assertIsNone(update.read_json(self.state / "grafana-target.json"))
        self.app.activate.assert_not_called()

    def test_config_change_reconciles_same_main(self):
        update.synchronize(self.config)
        self.config = {**self.config, "grafana": {"observability": False}}
        update.synchronize(self.config)
        self.monitor.assert_called_with(self.candidate, COMMIT, self.config)
        self.assertEqual(self.monitor.call_count, 2)

    def test_monitor_failure_has_no_success_receipt_and_does_not_pin_new_main(self):
        self.monitor.side_effect = ValueError("Grafana readback failed")
        with self.assertRaisesRegex(ValueError, "readback"):
            update.synchronize(self.config)
        self.assertIsNone(update.read_json(self.state / "deployed.json"))
        failure = update.read_json(self.state / "failed.json")
        self.assertEqual(failure["commit"], COMMIT)
        self.assertGreater(failure["retryAfter"], time.time())
        update.synchronize(self.config)
        self.build.assert_called_once()
        self.upstream.return_value = NEXT
        self.monitor.side_effect = None
        update.synchronize(self.config)
        self.assertEqual(update.read_json(self.state / "deployed.json")["commit"], NEXT)

    def test_candidate_whose_rollback_is_pending_is_a_failure_with_the_one_hour_retry(self):
        self.app.activate.side_effect = RuntimeError("Unverified candidate is still installed: active work")
        with self.assertRaisesRegex(RuntimeError, "still installed"):
            update.synchronize(self.config)
        self.assertEqual(update.read_json(self.state / "failed.json")["commit"], COMMIT)
        self.assertIsNone(update.read_json(self.state / "deployed.json"))
        update.synchronize(self.config)
        self.log.assert_called_with(f"WAIT_RETRY {COMMIT}")
        self.app.activate.assert_called_once()

    def test_in_flight_work_defers_without_failure_backoff(self):
        self.app.activate.side_effect = self.app.DeploymentDeferred("active work")
        update.synchronize(self.config)
        self.log.assert_called_with(f"WAIT_DEPLOY {COMMIT}: active work")
        self.assertIsNone(update.read_json(self.state / "failed.json"))
        self.assertIsNone(update.read_json(self.state / "deployed.json"))


if __name__ == "__main__":
    unittest.main()
