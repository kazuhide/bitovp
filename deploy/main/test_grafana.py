import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, call, patch
from uuid import UUID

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
        summary = panels[0]
        self.assertEqual(summary["title"], "Broadcast summary")
        self.assertEqual(summary["type"], "table")
        self.assertEqual(summary["gridPos"], {"x": 0, "y": 0, "w": 24, "h": 4})
        self.assertFalse(any(panel["type"] == "stat" for panel in panels))
        bitrate = next(panel for panel in panels if panel["title"] == "Input bitrate")
        self.assertEqual(bitrate["gridPos"]["w"], 12)
        self.assertEqual(bitrate["gridPos"]["y"], 4)
        self.assertEqual(
            bitrate["fieldConfig"]["defaults"]["custom"]["drawStyle"], "line"
        )
        self.assertNotIn("bitovp-analytics", json.dumps(dashboard))
        self.assertEqual(dashboard["time"], {"from": "now-30m", "to": "now"})

    def test_opt_in_preserves_the_combined_dashboard(self):
        source = SOURCE.read_text()
        combined = grafana.render(source, True)
        self.assertEqual(combined, json.loads(source))
        playback = next(
            panel for panel in combined["panels"] if panel["title"] == "Playback breakdowns"
        )
        self.assertIn(
            "Latest playback minute", [panel["title"] for panel in playback["panels"]]
        )
        self.assertNotIn(
            "Latest playback minute", [panel["title"] for panel in combined["panels"]]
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
            grafana.recover({})
            grafana.recover({"grafana": False})

    def test_wrong_datasource_uid_does_not_silently_fall_back_to_default(self):
        dashboard = json.loads(SOURCE.read_text())
        target = next(
            panel
            for panel in dashboard["panels"]
            if grafana.datasource(panel) == grafana.ANALYTICS
        )
        for invalid_uid in ("", None, "other-analytics"):
            with self.subTest(uid=invalid_uid):
                target["datasource"]["uid"] = invalid_uid
                with self.assertRaisesRegex(
                    grafana.PromotionError, "datasource binding"
                ):
                    grafana.render(json.dumps(dashboard), False)


class GrafanaObservabilityTests(unittest.TestCase):
    def setUp(self):
        self.dashboard = grafana.render(SOURCE.read_text(), True)
        self.client = object.__new__(grafana.Grafana)
        self.meta = {
            "uid": grafana.ANALYTICS,
            "type": grafana.ANALYTICS_TYPE,
            "access": "proxy",
            "jsonData": {"apiKey": "proxy", "isAdAnalytics": False},
        }
        self.result = {
            "data": {
                "result": {
                    "rows": [],
                    "rowCount": 0,
                    "columnLabels": [
                        {"key": key, "label": key}
                        for key in ("TIMESTAMP", "IMPRESSION_ID")
                    ],
                }
            }
        }

    @patch("grafana.time.time", return_value=1796813401)
    def test_opt_in_proves_the_frontend_plugins_read_query(self, _clock):
        self.client.api = Mock(side_effect=[self.meta, self.result])
        self.client.verify_observability(self.dashboard)
        _, query = self.client.api.call_args_list[1].args
        encoding = query["filters"][0]["value"]
        self.assertEqual(UUID(encoding).version, 4)
        self.assertEqual(
            self.client.api.call_args_list,
            [
                call("/api/datasources/uid/bitovp-analytics"),
                call(
                    "/api/datasources/proxy/uid/bitovp-analytics/analytics/queries/count",
                    {
                        "licenseKey": "bitovp",
                        "dimension": "IMPRESSION_ID",
                        "groupBy": [],
                        "orderBy": [],
                        "interval": "MINUTE",
                        "start": "2026-12-09T10:48:00.000Z",
                        "end": "2026-12-09T10:49:00.000Z",
                        "filters": [
                            {
                                "name": "VIDEO_ID",
                                "operator": "EQ",
                                "value": encoding,
                            }
                        ],
                    },
                    extra_headers={
                        "X-Api-Key": "proxy",
                        "X-Api-Client": "analytics-grafana-datasource",
                    },
                ),
            ],
        )

    def test_post_restart_probe_changes_gateway_cache_key_in_the_same_minute(self):
        self.client.api = Mock(
            side_effect=[self.meta, self.result, self.meta, self.result]
        )
        with patch("grafana.time.time", return_value=1796813401):
            self.client.verify_observability(self.dashboard)
            self.client.verify_observability(self.dashboard)
        for index in (1, 3):
            self.assertEqual(
                self.client.api.call_args_list[index].args[0],
                "/api/datasources/proxy/uid/bitovp-analytics/analytics/queries/count",
            )
        before, after = [
            self.client.api.call_args_list[index].args[1] for index in (1, 3)
        ]
        self.assertEqual(before["start"], after["start"])
        self.assertEqual(before["end"], after["end"])
        self.assertNotEqual(before["filters"][0]["value"], after["filters"][0]["value"])

    def test_a_present_datasource_is_not_playback_evidence(self):
        self.client.api = Mock(side_effect=[self.meta, self.meta])
        with self.assertRaisesRegex(grafana.PromotionError, "playback query result"):
            self.client.verify_observability(self.dashboard)

    def test_wrong_plugin_type_fails_before_querying(self):
        self.client.api = Mock(return_value={**self.meta, "type": "prometheus"})
        with self.assertRaisesRegex(grafana.PromotionError, "datasource binding"):
            self.client.verify_observability(self.dashboard)
        self.client.api.assert_called_once_with("/api/datasources/uid/bitovp-analytics")


class GrafanaPublicationTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.client = Mock(spec=["preflight", "restart", "wait"])
        self.client.file = Path(directory.name) / "bitovp-live.json"
        self.backup = self.client.file.with_name(".bitovp-live.rollback")
        self.old = {"uid": "bitovp-live", "title": "Past", "editable": False}
        self.new = {"uid": "bitovp-live", "title": "Current", "editable": False}
        self.client.file.write_text(json.dumps(self.old))

    def test_promotion_reads_back_new_payload_and_removes_restore_point(self):
        def verify(expected):
            self.assertEqual(expected, self.new)
            self.assertEqual(json.loads(self.client.file.read_bytes()), self.new)
            self.assertEqual(json.loads(self.backup.read_bytes()), self.old)

        self.client.wait.side_effect = verify
        grafana.publish(self.client, self.new)
        self.assertEqual(
            self.client.preflight.call_args_list, [call(self.new), call(self.new)]
        )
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

    def test_pending_restore_is_recovered_without_a_candidate(self):
        self.backup.write_bytes(self.client.file.read_bytes())
        self.client.file.write_text(json.dumps(self.new))
        settings = {"dashboard": str(self.client.file), "user": "monitor"}
        with patch("grafana.run_as_monitor") as run:
            grafana.recover({"grafana": settings})
        run.assert_called_once_with(settings, operation="recover")

        with patch("grafana.Grafana", return_value=self.client):
            grafana.recover_dashboard(settings)
        self.assertEqual(json.loads(self.client.file.read_bytes()), self.old)
        self.assertFalse(self.backup.exists())
        self.client.preflight.assert_not_called()
        self.client.restart.assert_called_once_with()
        self.client.wait.assert_called_once_with(self.old)

    def test_recovery_without_a_journal_does_not_connect_to_grafana(self):
        with patch("grafana.Grafana", side_effect=AssertionError):
            grafana.recover_dashboard({"dashboard": str(self.client.file)})

    def test_absent_exact_journal_skips_old_os_account_resolution(self):
        unrelated = self.backup.with_name(".another-dashboard.rollback")
        unrelated.write_bytes(self.client.file.read_bytes())
        settings = {"dashboard": str(self.client.file), "user": "retired"}
        with patch("grafana.pwd.getpwnam", side_effect=KeyError) as resolve:
            grafana.recover({"grafana": settings})
        resolve.assert_not_called()
        self.assertTrue(unrelated.exists())

    def test_removed_os_account_leaves_pending_rollback_evidence(self):
        self.backup.write_bytes(self.client.file.read_bytes())
        self.client.file.write_text(json.dumps(self.new))
        settings = {"dashboard": str(self.client.file), "user": "retired"}
        with patch("grafana.pwd.getpwnam", side_effect=KeyError):
            with self.assertRaisesRegex(
                grafana.PromotionError, "rollback is pending.*account"
            ):
                grafana.recover({"grafana": settings})
        self.assertEqual(json.loads(self.backup.read_bytes()), self.old)
        self.assertEqual(json.loads(self.client.file.read_bytes()), self.new)

    def test_invalid_candidate_queries_leave_the_running_deployment_untouched(self):
        self.client.preflight.side_effect = grafana.PromotionError("SQL smoke failed")
        before = self.client.file.read_bytes()
        with self.assertRaisesRegex(grafana.PromotionError, "SQL smoke failed"):
            grafana.publish(self.client, self.new)
        self.assertEqual(self.client.file.read_bytes(), before)
        self.client.restart.assert_not_called()
        self.assertFalse(self.backup.exists())

    def test_datasource_error_after_restart_rolls_back(self):
        self.client.preflight.side_effect = [
            None,
            grafana.PromotionError("Datasource failed after restart"),
        ]
        with self.assertRaisesRegex(
            grafana.PromotionError, "Datasource failed after restart"
        ):
            grafana.publish(self.client, self.new)
        self.assertEqual(self.client.restart.call_count, 2)
        self.assertEqual(json.loads(self.client.file.read_bytes()), self.old)
        self.assertEqual(
            self.client.wait.call_args_list, [call(self.new), call(self.old)]
        )
        self.assertFalse(self.backup.exists())

    def test_unchanged_dashboard_is_verified_without_a_restart(self):
        grafana.publish(self.client, {**self.old, "version": 2})
        self.client.wait.assert_called_once()
        self.client.restart.assert_not_called()


if __name__ == "__main__":
    unittest.main()
