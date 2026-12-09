"""Regression coverage for bounded native Web admission and drain."""

import unittest
from unittest.mock import Mock, patch

import web_admission


WEB = "/system.slice/bitovp-web.service"
LISTENERS = f"""LISTEN 0 511 127.0.0.1:3100 0.0.0.0:* cgroup:{WEB}
LISTEN 0 511 127.0.0.1:3105 0.0.0.0:* cgroup:{WEB}
"""
INGRESS_ONLY = LISTENERS.splitlines(keepends=True)[0]
FENCED = b"3100 timeout 3105 timeout 1-65535 timeout"


class Clock:
    """Advance only when the fence sleeps, so the drain windows take no real time."""

    def __init__(self):
        self.now = 0.0

    def monotonic(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds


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

    def test_rollback_accepts_missing_expected_listeners_but_no_other_listener(self):
        for rows in ("", INGRESS_ONLY, LISTENERS):
            with self.subTest(rows=rows):
                web_admission.verify_listeners(web_admission.parse_sockets(rows), partial=True)
        with self.assertRaisesRegex(web_admission.DeploymentDeferred, "two Web-only"):
            web_admission.verify_listeners(web_admission.parse_sockets(INGRESS_ONLY))
        for rows in (
            INGRESS_ONLY.replace(WEB, "/system.slice/other.service"),
            INGRESS_ONLY.replace("127.0.0.1:3100", "0.0.0.0:3100"),
            INGRESS_ONLY.replace(WEB, WEB + "/child"),
            INGRESS_ONLY + f"LISTEN 0 511 127.0.0.1:9000 0.0.0.0:* cgroup:{WEB}\n",
            INGRESS_ONLY + INGRESS_ONLY,
        ):
            with self.subTest(rows=rows), self.assertRaises(web_admission.DeploymentDeferred):
                web_admission.verify_listeners(web_admission.parse_sockets(rows), partial=True)

    def test_rollback_fences_and_drains_a_web_that_never_opened_its_second_listener(self):
        stalled = web_admission.parse_sockets(INGRESS_ONLY)
        with patch.object(web_admission, "sockets", return_value=stalled), \
                patch.object(web_admission, "nft", return_value=Mock(stdout=FENCED)) as nft, \
                patch.object(web_admission, "remove_expired_tables"), \
                patch.object(web_admission, "time", Clock()):
            with self.assertRaisesRegex(web_admission.DeploymentDeferred, "two Web-only"):
                with web_admission.hold(WEB):
                    self.fail("A production Web with one listener was fenced for cutover")
            nft.assert_not_called()
            with web_admission.hold(WEB, partial=True) as verify:
                verify()
        loads = [call.kwargs["data"] for call in nft.call_args_list if call.args[:1] == ("-f",)]
        self.assertIn(web_admission.OWNER.encode(), loads[0])
        self.assertIn(b"sealed_ports { 1-65535 timeout", loads[1])
        self.assertEqual(nft.call_args.args[:3], ("delete", "table", "inet"))

    def test_rollback_still_waits_for_connections_on_the_listener_that_is_up(self):
        busy = web_admission.parse_sockets(INGRESS_ONLY + "ESTAB 0 0 127.0.0.1:3100 127.0.0.1:50001\n")
        with patch.object(web_admission, "sockets", return_value=busy), \
                patch.object(web_admission, "nft", return_value=Mock(stdout=FENCED)) as nft, \
                patch.object(web_admission, "remove_expired_tables"), \
                patch.object(web_admission, "time", Clock()):
            with self.assertRaisesRegex(web_admission.DeploymentDeferred, "did not drain"):
                with web_admission.hold(WEB, partial=True):
                    self.fail("An unverified Web was stopped with a connection in flight")
        self.assertEqual(nft.call_args.args[:3], ("delete", "table", "inet"))

    def test_rollback_fences_the_ingress_ports_while_the_web_has_no_cgroup(self):
        loads = []

        def nft(*args, data=None, checked=True):
            if args[:1] == ("-f",):
                if web_admission.OWNER.encode() in data:
                    # nft resolves the cgroup path when it loads the rule.
                    raise web_admission.DeploymentDeferred("No such file or directory")
                loads.append(data)
            return Mock(stdout=FENCED)

        with patch.object(web_admission, "sockets", return_value=[]), \
                patch.object(web_admission, "nft", side_effect=nft), \
                patch.object(web_admission, "remove_expired_tables"), \
                patch.object(web_admission, "time", Clock()):
            with web_admission.hold("", partial=True) as verify:
                verify()
            self.assertIn(b"tcp dport @ingress_ports", loads[0])
            self.assertIn(b"3100 timeout", loads[0])
            self.assertIn(b"3105 timeout", loads[0])
            self.assertNotIn(b"cgroupv2", loads[0])
            del loads[:]
            for cgroup in ("", "/system.slice/other.service"):
                with self.subTest(cgroup=cgroup), \
                        self.assertRaisesRegex(web_admission.DeploymentDeferred, "cgroup"):
                    with web_admission.hold(cgroup):
                        self.fail("Cutover fenced a Web outside its expected cgroup")
            with self.assertRaisesRegex(web_admission.DeploymentDeferred, "cgroup"):
                with web_admission.hold("/system.slice/other.service", partial=True):
                    self.fail("Rollback fenced a Web outside its expected cgroup")
        self.assertEqual(loads, [])

    def test_cutover_never_continues_without_the_web_outbound_fence(self):
        loads = []

        def nft(*args, data=None, checked=True):
            if args[:1] == ("-f",):
                loads.append(data)
                raise web_admission.DeploymentDeferred("No such file or directory")
            return Mock(stdout=FENCED)

        with patch.object(web_admission, "sockets", return_value=web_admission.parse_sockets(LISTENERS)), \
                patch.object(web_admission, "nft", side_effect=nft), \
                patch.object(web_admission, "remove_expired_tables"), \
                patch.object(web_admission, "time", Clock()):
            with self.assertRaisesRegex(web_admission.DeploymentDeferred, "No such file"):
                with web_admission.hold(WEB):
                    self.fail("Cutover continued without the Web outbound fence")
        self.assertEqual(len(loads), 1)
        self.assertIn(web_admission.OWNER.encode(), loads[0])
