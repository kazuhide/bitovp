import unittest
from subprocess import CompletedProcess
from unittest.mock import Mock, patch

import probes


class ProbesTest(unittest.TestCase):
    def test_requires_current_native_proof_from_public_tls_path(self):
        nonce = "f" * 32
        conn = Mock()
        conn.getresponse.return_value.status = 405
        conn.getresponse.return_value.getheader.return_value = f"current:{nonce}"
        settings = {"public_probe": {"path": "/api/webhooks/deployment-probe", "status": 405}}
        with (patch.object(probes, "HTTPSConnection", return_value=conn) as https,
              patch.object(probes.secrets, "token_hex", return_value=nonce)):
            self.assertTrue(probes.public_instance("bitovp.example.com", "current", settings))
            https.assert_called_with("bitovp.example.com", timeout=5)
            conn.request.assert_called_with("HEAD", "/api/webhooks/deployment-probe", headers={
                "Cache-Control": "no-cache", "x-bitovp-runtime-probe": nonce,
            })
            conn.getresponse.return_value.getheader.return_value = f"stale:{nonce}"
            self.assertFalse(probes.public_instance("bitovp.example.com", "current", settings))
            conn.getresponse.return_value.status = 302
            self.assertFalse(probes.public_instance("bitovp.example.com", "current", settings))

    def test_pong_from_redis_and_current_worker_owns_each_connection(self):
        cli = [
            '0 0 127.0.0.1:33341 127.0.0.1:6379 users:(("node",pid=312,fd=22))',
            '0 0 [::1]:33342 [::1]:6379 users:(("node",pid=312,fd=23))',
            '0 0 127.0.0.1:33343 127.0.0.1:6379 users:(("node",pid=3121,fd=23))',
            '0 0 127.0.0.1:33344 192.0.2.1:6379 users:(("node",pid=312,fd=24))',
            '0 0 127.0.0.1:33345 127.0.0.1:7000 users:(("node",pid=312,fd=25))',
        ]
        results = [CompletedProcess([], 0, "PONG\n"), CompletedProcess([], 0, "\n".join(cli))]
        url = "redis://probe-user:probe-pass@127.0.0.1:6379/0"
        with patch.object(probes.subprocess, "run", side_effect=results) as run:
            self.assertTrue(probes.live_worker_redis({111, 312}, url, 2))
            ping = run.call_args_list[0]
            self.assertNotIn("probe-pass", ping.args[0])
            self.assertEqual(ping.kwargs["env"]["REDISCLI_AUTH"], "probe-pass")
        with patch.object(probes.subprocess, "run", side_effect=results):
            self.assertFalse(probes.live_worker_redis({111, 312}, url, 3))
        with patch.object(probes.subprocess, "run", return_value=CompletedProcess([], 0, "LOADING")) as run:
            self.assertFalse(probes.live_worker_redis({111, 312}, url, 2))
            run.assert_called_once()


if __name__ == "__main__":
    unittest.main()
