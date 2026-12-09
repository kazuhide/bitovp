import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

import grafana


SOURCE = Path(__file__).resolve().parents[2] / grafana.DASHBOARD_SOURCE


class GrafanaDashboardTests(unittest.TestCase):
    def test_heartbeat_projection_uses_current_dashboard_and_fills_playback_gaps(self):
        dashboard = grafana.render(SOURCE.read_text(), False)
        panels = dashboard["panels"]
        self.assertTrue(panels)
        self.assertTrue(
            all(grafana.datasource(panel) == grafana.HEARTBEAT for panel in panels)
        )
        self.assertEqual(
            [var["name"] for var in dashboard["templating"]["list"]], ["channel", "run"]
        )
        self.assertNotIn("Bitmovin playback measurements", dashboard["description"])
        latest = next(
            panel for panel in panels if panel["title"] == "Last input observation"
        )
        self.assertEqual(latest["gridPos"]["w"], 6)
        bitrate = next(panel for panel in panels if panel["title"] == "Input bitrate")
        self.assertEqual(bitrate["gridPos"]["w"], 12)
        self.assertEqual(
            bitrate["fieldConfig"]["defaults"]["custom"]["drawStyle"], "line"
        )
        self.assertNotIn("bitovp-analytics", json.dumps(dashboard))
        self.assertEqual(dashboard["time"], {"from": "now-30m", "to": "now"})

    def test_opt_in_preserves_the_combined_dashboard(self):
        source = SOURCE.read_text()
        combined = grafana.render(source, True)
        self.assertEqual(combined, json.loads(source))
        self.assertIn(
            "Playback breakdowns", [panel["title"] for panel in combined["panels"]]
        )

    def test_postgres_smoke_gets_only_provisioned_heartbeat_targets_and_selectors(self):
        combined = grafana.render(SOURCE.read_text(), True)
        queries = grafana.postgres_queries(combined)
        self.assertTrue(
            all(grafana.datasource(query) == grafana.HEARTBEAT for query in queries)
        )
        self.assertEqual(len(set(query["refId"] for query in queries)), len(queries))
        self.assertTrue(all("${" not in query["rawSql"] for query in queries))
        self.assertTrue(any("$__timeFilter" in query["rawSql"] for query in queries))
        self.assertTrue(
            any(
                "00000000-0000-0000-0000-000000000000" in query["rawSql"]
                for query in queries
            )
        )

    def test_sql_smoke_respects_the_heartbeat_roles_connection_limit(self):
        dashboard = grafana.render(SOURCE.read_text(), False)
        client = object.__new__(grafana.Grafana)
        client.observability = False
        checked = []

        def request(endpoint, payload=None):
            if endpoint.endswith("/health"):
                return {"status": "OK"}
            self.assertEqual(endpoint, "/api/ds/query")
            (query,) = payload["queries"]
            checked.append(query["refId"])
            return {"results": {query["refId"]: {"frames": []}}}

        client.api = request
        client.preflight(dashboard)
        self.assertEqual(
            checked, [query["refId"] for query in grafana.postgres_queries(dashboard)]
        )

    def test_opt_out_never_resolves_a_grafana_account_or_a_payload(self):
        with patch("grafana.pwd.getpwnam", side_effect=AssertionError):
            grafana.promote(Path("/nonexistent"), "SHA", {})
            grafana.promote(Path("/nonexistent"), "SHA", {"grafana": False})


class GrafanaPublicationTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.client = Mock(spec=["preflight", "restart", "wait"])
        self.client.file = Path(directory.name) / "bitovp-live.json"
        self.backup = self.client.file.with_name(".bitovp-live.rollback")
        self.old = {"uid": "bitovp-live", "title": "Past"}
        self.new = {"uid": "bitovp-live", "title": "Current"}
        self.client.file.write_text(json.dumps(self.old))

    def test_promotion_reads_back_new_payload_and_removes_restore_point(self):
        def verify(expected):
            self.assertEqual(expected, self.new)
            self.assertEqual(json.loads(self.client.file.read_bytes()), self.new)
            self.assertEqual(json.loads(self.backup.read_bytes()), self.old)

        self.client.wait.side_effect = verify
        grafana.publish(self.client, self.new)
        self.client.preflight.assert_called_once_with(self.new)
        self.client.restart.assert_called_once_with()
        self.client.wait.assert_called_once_with(self.new)
        self.assertFalse(self.backup.exists())

    def test_mismatched_readback_restores_the_previous_provisioned_dashboard(self):
        def verify(expected):
            self.assertEqual(json.loads(self.client.file.read_bytes()), expected)
            if expected == self.new:
                raise grafana.PromotionError("Rejected content")

        original = self.client.file.read_bytes()
        self.client.wait.side_effect = verify
        with self.assertRaisesRegex(grafana.PromotionError, "Rejected content"):
            grafana.publish(self.client, self.new)
        self.assertEqual(self.client.restart.call_count, 2)
        self.assertEqual(self.client.wait.call_args_list[-1].args, (self.old,))
        self.assertEqual(self.client.file.read_bytes(), original)
        self.assertFalse(self.backup.exists())

    def test_interrupted_publication_is_recovered_before_next_preflight(self):
        self.backup.write_bytes(self.client.file.read_bytes())
        self.client.file.write_text(json.dumps(self.new))

        def verify(expected):
            self.assertEqual(json.loads(self.client.file.read_bytes()), expected)

        self.client.wait.side_effect = verify
        grafana.publish(self.client, self.new)
        self.assertEqual(
            [call.args for call in self.client.wait.call_args_list],
            [(self.old,), (self.new,)],
        )
        self.assertEqual(self.client.restart.call_count, 2)
        self.assertFalse(self.backup.exists())

    def test_invalid_candidate_queries_leave_the_running_deployment_untouched(self):
        self.client.preflight.side_effect = grafana.PromotionError("SQL smoke failed")
        before = self.client.file.read_bytes()
        with self.assertRaisesRegex(grafana.PromotionError, "SQL smoke failed"):
            grafana.publish(self.client, self.new)
        self.assertEqual(self.client.file.read_bytes(), before)
        self.client.restart.assert_not_called()
        self.assertFalse(self.backup.exists())

    def test_unchanged_dashboard_is_verified_without_a_restart(self):
        grafana.publish(self.client, {**self.old, "version": 2})
        self.client.wait.assert_called_once()
        self.client.restart.assert_not_called()


if __name__ == "__main__":
    unittest.main()
