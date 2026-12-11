import copy
import unittest
from unittest.mock import patch

import qualify_event

REPOSITORY = "kazuhide/bitovp"
COMMIT = "a" * 40
NEXT = "b" * 40
DEFAULT_REF = "refs/heads/main"
TAILSCALE_IP = "100.64.1.2"
EVENT = {
    "action": "completed",
    "repository": {"full_name": REPOSITORY},
    "workflow_run": {
        "name": "CI",
        "status": "completed",
        "head_repository": {"full_name": REPOSITORY},
        "head_branch": "main",
        "head_sha": COMMIT,
        "event": "push",
        "conclusion": "success",
    },
}


class QualifyEventTest(unittest.TestCase):
    def setUp(self):
        self.event = copy.deepcopy(EVENT)
        self.upstream_commit = self.enterContext(patch.object(
            qualify_event.update, "upstream_commit", return_value=COMMIT,
        ))
        self.eligibility = self.enterContext(patch.object(
            qualify_event.update, "eligibility", return_value=[],
        ))

    def qualify(self, *, event_name="workflow_run", ref=DEFAULT_REF, address=TAILSCALE_IP):
        return qualify_event.qualify(event_name, self.event, ref, COMMIT, address)

    def test_each_required_workflow_can_wake_the_canonical_gate(self):
        for name in ("CI", "Installed GUI", "Offline media", "Pages", "Upgrade rehearsal"):
            with self.subTest(name=name):
                self.event["workflow_run"]["name"] = name
                # The aggregate Pages run may fail after site-check succeeds.
                self.event["workflow_run"]["conclusion"] = "failure" if name == "Pages" else "success"
                self.assertEqual(self.qualify(), COMMIT)
                self.eligibility.assert_called_with(REPOSITORY, COMMIT)

    def test_rejects_ineligible_event_sources_before_network_access(self):
        for field, value in (
            ("event", "pull_request"),
            ("head_branch", "feature"),
            ("head_repository", {"full_name": "other/bitovp"}),
            ("head_repository", None),
            ("name", "Unrelated workflow"),
            ("status", "in_progress"),
            ("head_sha", "refs/heads/main"),
        ):
            with self.subTest(field=field, value=value):
                self.event["workflow_run"] = {**EVENT["workflow_run"], field: value}
                self.assertIsNone(self.qualify())
        self.event = {**EVENT, "action": "requested"}
        self.assertIsNone(self.qualify())
        self.event = {**EVENT, "repository": {"full_name": "other/bitovp"}}
        self.assertIsNone(self.qualify())
        self.assertIsNone(self.qualify(event_name="workflow_dispatch"))
        self.upstream_commit.assert_not_called()

    def test_dashboard_recovery_dispatch_is_restricted_to_main(self):
        self.event = {"repository": EVENT["repository"]}
        self.assertIsNone(self.qualify(event_name="workflow_dispatch", ref="refs/heads/feature"))
        self.upstream_commit.assert_not_called()
        self.assertEqual(self.qualify(event_name="workflow_dispatch"), COMMIT)

    def test_old_completion_cannot_wake_new_main(self):
        self.upstream_commit.return_value = NEXT
        self.assertIsNone(self.qualify())
        self.eligibility.assert_not_called()

    def test_incomplete_required_check_leaves_the_host_idle(self):
        self.eligibility.return_value = ["site-check"]
        self.assertIsNone(self.qualify())
        self.eligibility.assert_called_once_with(REPOSITORY, COMMIT)

    def test_main_change_during_qualification_prevents_notification(self):
        self.upstream_commit.side_effect = [COMMIT, NEXT]
        self.assertIsNone(self.qualify())
        self.eligibility.assert_called_once_with(REPOSITORY, COMMIT)

    def test_rejects_non_tailnet_destinations_before_network_access(self):
        for address in ("", "127.0.0.1", "100.63.255.255", "100.128.0.0", "::1", "example.com"):
            with self.subTest(address=address), self.assertRaisesRegex(ValueError, "Tailscale IPv4"):
                self.qualify(address=address)
        self.upstream_commit.assert_not_called()
