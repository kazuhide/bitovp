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

    def test_requires_each_named_queue_consumer_in_worker_cgroup(self):
        sockets = [
            '0 0 127.0.0.1:33341 127.0.0.1:6379 users:(("node",pid=312,fd=22))',
            '0 0 [::1]:33342 [::1]:6379 users:(("node",pid=312,fd=23))',
            '0 0 127.0.0.1:33343 127.0.0.1:6379 users:(("node",pid=3121,fd=23))',
            '0 0 127.0.0.1:33344 127.0.0.1:6379 users:(("node",pid=312,fd=24))',
        ]
        input_clients = [
            "db=0 addr=127.0.0.1:33341 name=bull:dm1hZi1ydW5uZXI= flags=b cmd=bzpopmin",
            "db=0 addr=[::1]:33342 name=bull:c2xhdGUtbm9ybWFsaXpl flags=b cmd=bzpopmin",
            "db=0 addr=127.0.0.1:33343 name=bull:c2xhdGUtbm9ybWFsaXpl flags=b cmd=bzpopmin",
            "db=0 addr=127.0.0.1:33344 name= flags=N cmd=get",
        ]
        first = CompletedProcess([], 0, "\n".join(sockets))
        results = [first, CompletedProcess([], 0, "\n".join(input_clients))]
        queues = frozenset({"vmaf-runner", "slate-normalize"})
        url = "redis://probe-user:probe-pass@127.0.0.1:6379/0"
        with patch.object(probes.subprocess, "run", side_effect=results) as run:
            self.assertTrue(probes.live_worker_redis({111, 312}, url, queues))
            client_list = run.call_args_list[1]
            self.assertNotIn("probe-pass", client_list.args[0])
            self.assertEqual(client_list.kwargs["env"]["REDISCLI_AUTH"], "probe-pass")
        for extra in ("name=bull:dW5rbm93bg== db=0", "name=bull:dm1hZi1ydW5uZXI= db=1"):
            clients = input_clients + [f"addr=127.0.0.1:33344 {extra} flags=b cmd=bzpopmin"]
            with self.subTest(extra=extra), patch.object(
                probes.subprocess, "run", side_effect=[first, CompletedProcess([], 0, "\n".join(clients))],
            ):
                self.assertFalse(probes.live_worker_redis({111, 312}, url, queues))
        without_slate = [first, CompletedProcess([], 0, "\n".join(input_clients[:1] + input_clients[2:]))]
        with patch.object(probes.subprocess, "run", side_effect=without_slate):
            self.assertFalse(probes.live_worker_redis({111, 312}, url, queues))
        with patch.object(probes.subprocess, "run", return_value=CompletedProcess([], 1, "")) as run:
            self.assertFalse(probes.live_worker_redis({111, 312}, url, queues))
            run.assert_called_once()


if __name__ == "__main__":
    unittest.main()
