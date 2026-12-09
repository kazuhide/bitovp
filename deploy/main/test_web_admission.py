"""Regression coverage for bounded native Web admission and drain."""

import unittest
from unittest.mock import patch

import web_admission


WEB = "/system.slice/bitovp-web.service"
LISTENERS = f"""LISTEN 0 511 127.0.0.1:3100 0.0.0.0:* cgroup:{WEB}
LISTEN 0 511 127.0.0.1:3105 0.0.0.0:* cgroup:{WEB}
"""


class WebAdmissionTest(unittest.TestCase):
    def test_both_origin_ports_and_web_outbound_have_expiring_fences(self):
        rules = web_admission.rules("bitovp_web_fence_" + "a" * 24)
        self.assertIn('tcp flags & (syn | ack) == syn', rules)
        self.assertIn('socket cgroupv2 level 2 "system.slice/bitovp-web.service"', rules)
        self.assertIn('3100 timeout ', rules)
        self.assertIn('3105 timeout ', rules)
        self.assertIn('tcp dport { 5432, 6379 }', rules)
        self.assertIn('flags interval, timeout', rules)

    def test_ongoing_legacy_connection_or_outbound_blocks_cutover(self):
        for row in (
            "ESTAB 0 0 127.0.0.1:3100 127.0.0.1:50001",
            f"ESTAB 0 0 127.0.0.1:3105 127.0.0.1:50002 cgroup:{WEB}",
            f"SYN-SENT 0 0 192.0.2.9:55555 203.0.113.1:443 cgroup:{WEB}",
            f"CLOSE-WAIT 1 0 192.0.2.9:55556 203.0.113.1:443 cgroup:{WEB}/child",
        ):
            with self.subTest(row=row):
                self.assertTrue(web_admission.active(web_admission.parse_sockets(LISTENERS + row)))

    def test_unrelated_outbound_database_and_time_wait_do_not_block(self):
        rows = LISTENERS + f"""ESTAB 0 0 127.0.0.1:55000 127.0.0.1:5432 cgroup:{WEB}
ESTAB 0 0 127.0.0.1:55001 127.0.0.1:6379 cgroup:{WEB}
ESTAB 0 0 192.0.2.9:55002 203.0.113.1:443 cgroup:/system.slice/other.service
TIME-WAIT 0 0 127.0.0.1:3100 127.0.0.1:55003
"""
        sockets = web_admission.parse_sockets(rows)
        web_admission.verify_listeners(sockets)
        self.assertFalse(web_admission.active(sockets))

    def test_unowned_or_unexpected_listener_defers_before_firewall(self):
        with self.assertRaises(web_admission.DeploymentDeferred):
            web_admission.verify_listeners(web_admission.parse_sockets(LISTENERS.replace(WEB, "/other")))

    def test_installed_fence_is_deleted_on_deferral(self):
        with patch.object(web_admission, "sockets", return_value=web_admission.parse_sockets(LISTENERS)), \
                patch.object(web_admission, "nft") as nft, \
                patch.object(web_admission, "remove_expired_tables"), \
                patch.object(web_admission, "wait_until_quiet",
                             side_effect=web_admission.DeploymentDeferred("busy")):
            with self.assertRaisesRegex(web_admission.DeploymentDeferred, "busy"):
                with web_admission.hold(WEB):
                    self.fail("Web stop was admitted with pending connections")
        self.assertEqual(nft.call_args.args[:3], ("delete", "table", "inet"))
