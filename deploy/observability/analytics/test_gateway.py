"""Exercise plugin-shaped requests with an isolated mock Analytics upstream."""
import json
import tempfile
import threading
import unittest
from concurrent.futures import Future, ThreadPoolExecutor
from http.client import HTTPConnection
from pathlib import Path
from unittest.mock import Mock, patch

from gateway import Analytics, Handler, MINUTE, ThreadingHTTPServer, fetch_result, iso

START = 1_800_000_000_000  # 2027-01-15T08:00:00Z
SERVER_KEY = "local-test-only"
SCOPE = {"name": "VIDEO_ID", "operator": "EQ", "value": "run-123"}
QUERY = {"start": "2027-01-15T08:00:00Z", "end": "2027-01-15T08:03:14Z",
         "interval": "MINUTE", "dimension": "VIDEO_STARTUPTIME", "licenseKey": "bitovp",
         "filters": [SCOPE], "groupBy": [], "orderBy": []}


class GatewayTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        key = Path(tmp.name, "key")
        key.write_text(SERVER_KEY)
        self.env = {"BITMOVIN_ANALYTICS_ORG_ID": "tenant-a", "BITMOVIN_ANALYTICS_LICENSE_KEY": "prod-license",
                    "BITMOVIN_ANALYTICS_API_KEY_FILE": str(key), "BITMOVIN_ANALYTICS_AUDIENCE_LABEL": "Audience"}
        self.fetch = Mock(return_value={"rows": [[START, 0], [START + 2 * MINUTE, 350]]})
        self.clock = lambda: (START + 3 * MINUTE + 40_000) / 1000
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.analytics = Analytics(self.env, self.fetch, self.clock)
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01})
        self.thread.start()
        self.addCleanup(self.stop)

    def stop(self):
        self.server.shutdown()
        self.thread.join()
        self.server.server_close()

    def request(self, path, body=None, headers=None):
        conn = HTTPConnection(*self.server.server_address, timeout=3)
        try:
            conn.request("GET" if body is None else "POST", path,
                         body=None if body is None else json.dumps(body), headers=headers or {})
            res = conn.getresponse()
            return res.status, json.load(res)
        finally:
            conn.close()

    def configure_interval(self, seconds):
        self.elapsed = 0
        self.now = lambda: START / 1000 + 194 + self.elapsed
        self.env["BITMOVIN_ANALYTICS_QUERY_INTERVAL_SECONDS"] = str(seconds)
        self.server.analytics = Analytics(self.env, self.fetch, self.now, lambda: self.elapsed)

    def rolling(self, elapsed, minutes=3, **fields):
        self.elapsed = elapsed
        now = int(self.now() * 1000)
        # Grafana floors the start of relative minute queries.
        start = now - now % MINUTE - minutes * MINUTE
        return dict(QUERY, start=iso(start), end=iso(now),
                    bitovpRange={"from": f"now-{minutes}m", "to": "now"}, **fields)

    def test_two_minute_cadence_survives_dashboard_window_movement(self):
        self.configure_interval(120)
        path = "/analytics/queries/avg"
        for seconds in [0, 30, 60, 90]:
            status, data = self.request(path, self.rolling(seconds))
            self.assertEqual(status, 200)
            rows = data["data"]["result"]["rows"]
            if seconds >= 60:
                # The first observed zero rolled out; the new right edge has no evidence.
                self.assertEqual(rows, [[START + MINUTE, None], [START + 2 * MINUTE, 350],
                                        [START + 3 * MINUTE, None], [START + 4 * MINUTE, None]])
        self.assertEqual(self.fetch.call_count, 1)
        self.fetch.return_value = {"rows": [[START + 2 * MINUTE, 351], [START + 4 * MINUTE, 0]]}
        status, data = self.request(path, self.rolling(120))
        self.assertEqual(status, 200)
        self.assertEqual(data["data"]["result"]["rows"],
                         [[START + 2 * MINUTE, 351], [START + 3 * MINUTE, None],
                          [START + 4 * MINUTE, 0], [START + 5 * MINUTE, None]])
        self.assertEqual(self.fetch.call_count, 2)

    def test_fast_interval_picks_up_late_data_in_the_same_minute(self):
        self.configure_interval(10)
        path = "/analytics/queries/avg"
        self.fetch.return_value = {"rows": []}
        self.request(path, self.rolling(0))
        self.fetch.return_value = {"rows": [[START + MINUTE, 0]]}
        self.assertEqual(self.request(path, self.rolling(9))[1]["data"]["result"]["rows"], [])
        status, result = self.request(path, self.rolling(10))
        self.assertEqual(status, 200)
        self.assertIn([START + MINUTE, 0], result["data"]["result"]["rows"])
        self.assertEqual(self.fetch.call_count, 2)

    def test_changed_range_scope_or_credential_fetch_independently(self):
        self.configure_interval(120)
        self.fetch.return_value = {"rows": []}
        path = "/analytics/queries/avg"
        requests = [
            self.rolling(0),
            self.rolling(0, minutes=30),
            self.rolling(0, filters=[dict(SCOPE, value="other-run")]),
            self.rolling(0, dimension="REBUFFER_PERCENTAGE"),
            self.rolling(0, groupBy=["COUNTRY"]),
            self.rolling(0, filters=[SCOPE, {"name": "VIDEO_STARTUPTIME", "operator": "GT", "value": 0}]),
        ]
        for n, selection in enumerate(requests, start=1):
            self.assertEqual(self.request(path, selection)[0], 200)
            self.assertEqual(self.fetch.call_count, n)
        Path(self.env["BITMOVIN_ANALYTICS_API_KEY_FILE"]).write_text("rotated-test-key")
        self.assertEqual(self.request(path, requests[0])[0], 200)
        self.assertEqual(self.fetch.call_count, len(requests) + 1)

    def test_retrospective_pan_is_not_a_live_window(self):
        self.configure_interval(3600)
        self.fetch.return_value = {"rows": []}
        path = "/analytics/queries/avg"
        self.request(path, self.rolling(0))
        for index in [0, 1, 1]:
            start = START - (60 - index) * MINUTE
            selection = dict(QUERY, start=iso(start), end=iso(start + 3 * MINUTE))
            self.fetch.return_value = {"rows": [[start, index]]}
            status, data = self.request(path, selection)
            self.assertEqual(status, 200)
            self.assertEqual(data["data"]["result"]["rows"][0], [start, index])
        self.assertEqual(self.fetch.call_count, 3)

    def test_absolute_selection_at_now_keeps_its_deadline_as_it_ages(self):
        self.configure_interval(120)
        path = "/analytics/queries/avg"
        fixed = self.rolling(0)
        del fixed["bitovpRange"]
        first = self.request(path, fixed)
        self.elapsed = 30
        self.assertEqual(self.request(path, fixed), first)
        self.assertEqual(self.fetch.call_count, 1)
        # An adjacent retrospective window must still get its own observations.
        self.fetch.return_value = {"rows": []}
        prior = dict(fixed, start=iso(START - MINUTE), end=iso(START + 2 * MINUTE))
        self.assertEqual(self.request(path, prior)[1]["data"]["result"]["rows"], [])
        self.assertEqual(self.fetch.call_count, 2)

    def test_fixed_future_range_keeps_its_own_deadline_while_now_advances(self):
        path = "/analytics/queries/avg"
        fixed = dict(QUERY, end=iso(START + 15 * MINUTE))
        for failed in (False, True):
            with self.subTest(provider_failed=failed):
                self.configure_interval(3600)
                self.fetch.reset_mock(side_effect=True)
                self.fetch.side_effect = [OSError("private") if failed else {"rows": [[START, 0]]},
                                          {"rows": [[START, 123]]}, {"rows": [[START + 14 * MINUTE, 42]]}]
                first = self.request(path, fixed)
                self.assertEqual(first[0], 502 if failed else 200)
                self.assertEqual(self.fetch.call_args.args[1]["end"], iso(START + 3 * MINUTE))
                self.elapsed = 60
                self.assertEqual(self.request(path, fixed), first)
                # A sliding 15-minute dashboard is independent, even within
                # the fixed selection's last minute, and takes its own sample.
                live = self.request(path, self.rolling(12 * 60, minutes=15))
                self.assertEqual(live[0], 200)
                self.assertIn([START, 123], live[1]["data"]["result"]["rows"])
                # Both the fixed and rolling keys now exist. The exact fixed
                # selection still observes its original cooldown and result.
                self.assertEqual(self.request(path, fixed), first)
                self.elapsed = 3599
                self.assertEqual(self.request(path, fixed), first)
                self.assertEqual(self.fetch.call_count, 2)
                self.elapsed = 3600
                status, data = self.request(path, fixed)
                self.assertEqual(status, 200)
                self.assertIn([START + 14 * MINUTE, 42], data["data"]["result"]["rows"])
                self.assertEqual(self.fetch.call_args.args[1]["end"], iso(START + 15 * MINUTE))
                self.assertEqual(self.fetch.call_count, 3)

    def test_rolling_cadence_with_client_clock_skew_and_delayed_window(self):
        self.configure_interval(120)
        path = "/analytics/queries/avg"
        for elapsed in (0, 30, 60, 90):
            query = self.rolling(elapsed)
            # The Grafana browser's end timestamp is consistently 20s behind the gateway.
            client_now = int((self.now() - 20) * 1000)
            query.update(start=iso(client_now - client_now % MINUTE - 3 * MINUTE), end=iso(client_now))
            self.fetch.return_value = {"rows": [[START + MINUTE, 5]]}
            self.assertEqual(self.request(path, query)[0], 200)
        self.assertEqual(self.fetch.call_count, 1)
        self.assertNotIn("bitovpRange", self.fetch.call_args.args[1])
        # An equal-length rolling range anchored five minutes ago is a different series.
        self.fetch.return_value = {"rows": []}
        delayed = dict(query, start=iso(client_now - client_now % MINUTE - 8 * MINUTE),
                       end=iso(client_now - 5 * MINUTE), bitovpRange={"from": "now-8m", "to": "now-5m"})
        self.assertEqual(self.request(path, delayed)[0], 200)
        self.assertEqual(self.fetch.call_count, 2)
        for marker in ({"from": "yesterday", "to": "now"}, {"from": "now/2m", "to": "now"},
                       {"from": "now-123456m", "to": "now"},
                       {"from": "now-5m", "to": "2027-01-15T08:00:00.000Z"},
                       {"from": "now-3m", "to": "now", "licenseKey": "other"}):
            self.assertEqual(self.request(path, dict(query, bitovpRange=marker))[0], 400)
        self.assertEqual(self.fetch.call_count, 2)

    def test_rounded_and_chained_ranges_keep_the_same_deadline(self):
        for start_expr in ("now-30m/m", "now-1h+30m/1m"):
            with self.subTest(start_expr=start_expr):
                self.configure_interval(120)
                self.fetch.reset_mock()
                for elapsed in (0, 60, 120):
                    query = self.rolling(elapsed, minutes=30)
                    query["bitovpRange"] = {"from": start_expr, "to": "now"}
                    self.assertEqual(self.request("/analytics/queries/avg", query)[0], 200)
                    self.assertEqual(self.fetch.call_count, 1 if elapsed < 120 else 2)

    def test_mixed_range_uses_the_fixed_anchor_in_its_cache_key(self):
        self.configure_interval(120)
        path = "/analytics/queries/avg"
        self.fetch.return_value = {"rows": []}
        for elapsed in (0, 60):
            query = self.rolling(elapsed)
            anchor = "2027-01-15T08:00:00.000Z"
            fixed_start = dict(query, start=anchor, bitovpRange={"from": anchor, "to": "now"})
            self.assertEqual(self.request(path, fixed_start)[0], 200)
            end = "2027-01-15T08:08:00.000Z"
            fixed_end = dict(query, end=end, bitovpRange={"from": "now-3m/m", "to": end})
            self.assertEqual(self.request(path, fixed_end)[0], 200)
            self.assertEqual(self.fetch.call_count, 2)
        anchor = "2027-01-15T07:59:00.000Z"
        changed = dict(query, start=anchor, bitovpRange={"from": anchor, "to": "now"})
        self.assertEqual(self.request(path, changed)[0], 200)
        self.assertEqual(self.fetch.call_count, 3)

    def test_calendar_day_and_24_hours_across_dst_use_resolved_numeric_bounds(self):
        self.configure_interval(120)
        # At noon in New York on 2026-11-01, yesterday at local noon and
        # exactly 24 hours ago are an hour apart after the clocks moved back.
        start = "2026-10-31T16:00:00.000Z"
        end = "2026-10-31T17:00:00.000Z"
        query = dict(QUERY, start=start, end=end, bitovpRange={"from": "now-1d", "to": "now-24h"})
        self.fetch.return_value = {"rows": []}
        self.assertEqual(self.request("/analytics/queries/avg", query)[0], 200)
        upstream = self.fetch.call_args.args[1]
        self.assertEqual(upstream["start"], "2026-10-31T16:00:00+00:00")
        self.assertEqual(upstream["end"], "2026-10-31T17:00:00+00:00")
        self.elapsed = 60
        query.update(start="2026-10-31T16:01:00.000Z", end="2026-10-31T17:01:00.000Z")
        self.assertEqual(self.request("/analytics/queries/avg", query)[0], 200)
        self.assertEqual(self.fetch.call_count, 1)

    def test_failed_refresh_holds_panel_error_until_retry(self):
        self.configure_interval(120)
        self.fetch.side_effect = [{"rows": [[START, 1]]}, OSError("private diagnostic"),
                                  {"rows": [[START + 5 * MINUTE, 0]]}]
        path = "/analytics/queries/avg"
        self.assertEqual(self.request(path, self.rolling(0))[0], 200)
        for elapsed in [120, 150, 239]:
            status, data = self.request(path, self.rolling(elapsed))
            self.assertEqual((status, data), (502, {"message": "Analytics response unavailable"}))
            self.assertEqual(self.fetch.call_count, 2)
        status, data = self.request(path, self.rolling(240))
        self.assertEqual(status, 200)
        self.assertIn([START + 5 * MINUTE, 0], data["data"]["result"]["rows"])
        self.assertEqual(self.fetch.call_count, 3)

    def test_overlapping_refreshes_share_one_upstream_attempt(self):
        self.configure_interval(30)
        self.server.analytics.waiters = threading.BoundedSemaphore(1)
        started, joined, release = threading.Event(), threading.Event(), threading.Event()

        class WaitingFuture(Future):
            def result(self):
                joined.set()
                return super().result(timeout=3)

        def fetch(*_):
            started.set()
            self.assertTrue(release.wait(3))
            return {"rows": [[START, 0]]}

        self.fetch.side_effect = fetch
        with patch("gateway.Future", WaitingFuture), ThreadPoolExecutor(max_workers=2) as tasks:
            first = tasks.submit(self.request, "/analytics/queries/avg", self.rolling(0))
            try:
                self.assertTrue(started.wait(2))
                second = tasks.submit(self.request, "/analytics/queries/avg", self.rolling(1))
                self.assertTrue(joined.wait(2))
                status, data = self.request("/analytics/queries/avg", self.rolling(2))
                self.assertEqual((status, data), (503, {"message": "Analytics is busy"}))
            finally:
                release.set()
            self.assertEqual(first.result(), second.result())
            self.assertEqual(first.result()[0], 200)
            self.assertEqual(self.fetch.call_count, 1)
            # A completed cached read does not need a waiter slot. Acquiring
            # the only permit here also proves the coalesced reader released it.
            self.assertTrue(self.server.analytics.waiters.acquire(blocking=False))
            try:
                self.assertEqual(self.request("/analytics/queries/avg", self.rolling(3))[0], 200)
            finally:
                self.server.analytics.waiters.release()

    def test_interval_validation(self):
        self.assertEqual(Analytics({}).query_interval, 60)
        for valid in ("10", "60", "120", "3600"):
            self.assertEqual(Analytics({"BITMOVIN_ANALYTICS_QUERY_INTERVAL_SECONDS": valid}).query_interval, int(valid))
        for invalid in ("", "9", "3601", "30.5", "-10", "2m", " "):
            with self.subTest(value=invalid), self.assertRaisesRegex(ValueError, "10 to 3600"):
                Analytics({"BITMOVIN_ANALYTICS_QUERY_INTERVAL_SECONDS": invalid})

    def test_readouts_keep_real_zero_and_missing_minutes(self):
        status, data = self.request("/analytics/queries/avg", QUERY,
                                    {"X-Tenant-Org-Id": "ignored", "X-Api-Key": "ignored"})
        self.assertEqual(status, 200)
        self.assertEqual(data["data"]["result"]["rows"], [
            [START, 0], [START + MINUTE, None], [START + 2 * MINUTE, 350], [START + 3 * MINUTE, None]])
        self.assertNotIn(SERVER_KEY, str(data))
        path, spec, org, key = self.fetch.call_args.args
        self.assertEqual((path, org, key), ("/analytics/queries/avg", "tenant-a", SERVER_KEY))
        self.assertEqual(spec["licenseKey"], "prod-license")
        self.assertEqual(spec["filters"], [SCOPE])
        self.assertEqual(spec["end"], "2027-01-15T08:03:00+00:00")
        self.request("/analytics/queries/avg", {**QUERY, "end": "2027-01-15T08:03:18Z"})
        self.assertEqual(self.fetch.call_count, 1)

    def test_partial_and_future_minutes_do_not_become_observations(self):
        self.fetch.return_value = {"rows": [[START + MINUTE, 0], [START + 3 * MINUTE, 999]]}
        selection = dict(QUERY, start="2027-01-15T08:00:45Z", end="2027-01-15T08:05:30Z")
        status, data = self.request("/analytics/queries/avg", selection)
        self.assertEqual(status, 200)
        query = self.fetch.call_args.args[1]
        self.assertEqual(query["start"], "2027-01-15T08:01:00+00:00")
        self.assertEqual(query["end"], "2027-01-15T08:03:00+00:00")
        self.assertEqual([v for _, v in data["data"]["result"]["rows"]], [None, 0, None, None, None, None])
        self.fetch.reset_mock()
        status, data = self.request("/analytics/queries/avg", dict(selection, start="2027-01-15T08:04:00Z"))
        self.assertEqual((status, data["data"]["result"]["rows"]), (200, []))
        self.fetch.assert_not_called()

    def test_metric_path_and_custom_correlation(self):
        self.env["BITMOVIN_ANALYTICS_CORRELATION_FIELD"] = "CUSTOM_DATA_12"
        self.server.analytics = Analytics(self.env, self.fetch, self.clock)
        self.fetch.return_value = {"rows": []}
        query = dict(QUERY, metric="MAX_CONCURRENTVIEWERS")
        del query["dimension"]
        status, data = self.request("/analytics/metrics/MAX_CONCURRENTVIEWERS", query)
        self.assertEqual((status, data["data"]["result"]["rows"]), (200, []))
        target, spec, _, _ = self.fetch.call_args.args
        self.assertEqual(target, "/analytics/metrics/max-concurrentviewers")
        self.assertEqual(spec["filters"][0], {**SCOPE, "name": "CUSTOM_DATA_12"})
        self.assertNotIn("dimension", spec)

    def test_license_alias_and_unconfigured(self):
        status, data = self.request("/analytics/licenses")
        self.assertEqual(status, 200)
        self.assertEqual(data["data"]["result"]["items"], [{"licenseKey": "bitovp", "name": "Audience"}])
        self.server.analytics = Analytics({}, self.fetch)
        self.assertEqual(self.request("/analytics/licenses")[0], 503)
        self.assertEqual(self.request("/analytics/queries/avg", QUERY)[0], 503)
        self.fetch.assert_not_called()

    def test_filter_and_scope_validation(self):
        for updates in (
            {"licenseKey": "other-license"}, {"filters": []}, {"filters": [SCOPE, SCOPE]},
            {"filters": [{**SCOPE, "operator": "IN"}]}, {"groupBy": ["CUSTOM_USER_ID"]},
            {"end": "2027-01-20T08:00:00Z"}, {"dimension": "CUSTOM_USER_ID"},
            {"orderBy": [{"name": "CUSTOM_USER_ID", "order": "ASC"}]},
        ):
            with self.subTest(updates=updates):
                self.assertIn(self.request("/analytics/queries/avg", dict(QUERY, **updates))[0], [400, 403])
        self.assertEqual(self.request("/analytics/queries/avg", dict(QUERY, filters=[{**SCOPE, "value": None}]))[1]
                         ["data"]["result"]["rows"], [])
        self.assertEqual(self.request("/encoding/encodings", QUERY)[0], 404)
        self.fetch.assert_not_called()

    def test_grouped_series_preserve_gaps(self):
        self.fetch.return_value = {"rows": [[START, "JP", 3], [START + MINUTE, "US", 0]]}
        status, data = self.request("/analytics/queries/avg", dict(QUERY, groupBy=["COUNTRY"]))
        self.assertEqual(status, 200)
        rows = data["data"]["result"]["rows"]
        self.assertIn([START, "US", None], rows)
        self.assertIn([START + MINUTE, "US", 0], rows)
        self.assertIn([START + MINUTE, "JP", None], rows)

    def test_capped_breakdown_does_not_report_missing_buckets(self):
        self.fetch.return_value = {"rows": [[START, str(n), 0] for n in range(200)]}
        status, data = self.request("/analytics/queries/avg", dict(QUERY, groupBy=["COUNTRY"]))
        self.assertEqual(status, 422)
        self.assertNotIn("rows", data)

    def test_upstream_failure_is_not_no_data(self):
        self.fetch.side_effect = OSError("private diagnostic")
        status, data = self.request("/analytics/queries/avg", QUERY)
        self.assertEqual(status, 502)
        self.assertNotIn("private diagnostic", str(data))
        self.assertNotIn("rows", data)

    def test_provider_transport_uses_fixed_tls_host_and_private_headers(self):
        self.server.analytics = Analytics(self.env, fetch_result, self.clock)
        with patch("gateway.http.client.HTTPSConnection") as tls:
            upstream = tls.return_value
            response = upstream.getresponse.return_value
            response.status = 200
            response.read.return_value = b'{"data":{"result":{"rows":[]}}}'
            status, _ = self.request("/analytics/queries/count", dict(QUERY, dimension="IMPRESSION_ID"),
                                     {"Authorization": "untrusted", "X-Tenant-Org-Id": "untrusted"})
            self.assertEqual(status, 200)
            tls.assert_called_once_with("api.bitmovin.com", timeout=12)
            method, path, payload, headers = upstream.request.call_args.args
            self.assertEqual((method, path), ("POST", "/v1/analytics/queries/count"))
            self.assertEqual(json.loads(payload)["licenseKey"], "prod-license")
            self.assertEqual(headers["X-Api-Key"], SERVER_KEY)
            self.assertEqual(headers["X-Tenant-Org-Id"], "tenant-a")
            self.assertNotIn("Authorization", headers)
            response.status = 302
            status, _ = self.request("/analytics/queries/avg", QUERY)
            self.assertEqual(status, 502)
            self.assertEqual(tls.call_count, 2)


if __name__ == "__main__":
    unittest.main()
