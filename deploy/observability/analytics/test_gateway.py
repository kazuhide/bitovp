"""Exercise plugin-shaped requests with an isolated mock Analytics upstream."""
import json
import tempfile
import threading
import unittest
from http.client import HTTPConnection
from pathlib import Path
from unittest.mock import Mock, patch

from gateway import Analytics, Handler, MINUTE, ThreadingHTTPServer, fetch_result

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
