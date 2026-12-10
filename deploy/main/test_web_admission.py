"""Regression coverage for bounded native Web admission and drain."""

from contextlib import redirect_stdout
import io
import json
import subprocess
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

    def test_listener_that_cannot_take_web_traffic_does_not_defer_cutover(self):
        other = "cgroup:/user.slice/user-1000.slice/session-1.scope"
        for address in ("127.0.0.2:3100", "[::1]:3105", "192.0.2.9:3100", "[fe80::1%lo]:3105"):
            with self.subTest(address=address):
                rows = LISTENERS + f"LISTEN 0 128 {address} 0.0.0.0:* {other}\n"
                web_admission.verify_listeners(web_admission.parse_sockets(rows))
        for address in ("0.0.0.0:3100", "*:3105", "[::]:3100", "[::ffff:127.0.0.1]:3105", "127.0.0.1%lo:3100"):
            with self.subTest(address=address), self.assertRaises(web_admission.DeploymentDeferred):
                rows = LISTENERS + f"LISTEN 0 128 {address} 0.0.0.0:* {other}\n"
                web_admission.verify_listeners(web_admission.parse_sockets(rows))
        with self.assertRaises(web_admission.DeploymentDeferred):
            rows = LISTENERS + f"LISTEN 0 128 127.0.0.2:9000 0.0.0.0:* cgroup:{WEB}\n"
            web_admission.verify_listeners(web_admission.parse_sockets(rows))

    def test_cgroup_name_that_is_not_ascii_does_not_break_the_socket_snapshot(self):
        rows = LISTENERS + "ESTAB 0 0 192.0.2.9:50000 203.0.113.1:443 cgroup:/user.slice/café\n"
        with patch.object(web_admission.subprocess, "run", return_value=Mock(returncode=0, stdout=rows.encode())):
            view = web_admission.sockets()
        web_admission.verify_listeners(view)
        self.assertFalse(web_admission.active(view))

    def test_cutover_requires_the_complete_web_in_its_own_cgroup(self):
        with patch.object(web_admission, "sockets", return_value=web_admission.parse_sockets(INGRESS_ONLY)), \
                patch.object(web_admission, "nft") as nft, \
                patch.object(web_admission, "remove_expired_tables"):
            with self.assertRaisesRegex(web_admission.DeploymentDeferred, "two Web-only"):
                with web_admission.hold(WEB):
                    self.fail("A production Web with one listener was fenced for cutover")
            for cgroup in ("", "/system.slice/other.service"):
                with self.subTest(cgroup=cgroup), \
                        self.assertRaisesRegex(web_admission.DeploymentDeferred, "cgroup"):
                    with web_admission.hold(cgroup):
                        self.fail("Cutover fenced a Web outside its expected cgroup")
        nft.assert_not_called()

    def test_only_expired_fence_tables_of_this_operator_are_reclaimed(self):
        expired, live = "bitovp_web_fence_" + "a" * 24, "bitovp_web_fence_" + "b" * 24
        tables = [{"table": {"family": "inet", "name": "filter"}},
                  {"table": {"family": "ip", "name": expired}},
                  {"table": {"family": "inet", "name": expired}}]
        deleted = []

        def nft(*args, data=None, checked=True):
            if args == ("-j", "list", "tables"):
                return Mock(stdout=json.dumps({"nftables": tables}).encode())
            if args[:3] == ("-j", "list", "table"):
                ports = {"name": "ingress_ports", **({"elem": [3100]} if args[-1] == live else {})}
                return Mock(stdout=json.dumps({"nftables": [
                    {"table": {"family": "inet", "name": args[-1]}}, {"set": ports}, {"set": {"name": "sealed_ports"}},
                ]}).encode())
            deleted.append(args)
            return Mock(stdout=b"")

        with patch.object(web_admission, "nft", side_effect=nft):
            web_admission.remove_expired_tables()
            self.assertEqual(deleted, [("delete", "table", "inet", expired)])
            tables.append({"table": {"family": "inet", "name": live}})
            with self.assertRaisesRegex(web_admission.DeploymentDeferred, "has not expired"):
                web_admission.remove_expired_tables()
        self.assertNotIn(("delete", "table", "inet", live), deleted)
        self.assertNotIn(("delete", "table", "inet", "filter"), deleted)

    def test_listener_that_appears_while_a_cutover_drains_defers_it(self):
        complete = web_admission.parse_sockets(LISTENERS)
        extra = web_admission.parse_sockets(LISTENERS + f"LISTEN 0 128 127.0.0.1:9000 0.0.0.0:* cgroup:{WEB}\n")
        with patch.object(web_admission, "sockets", side_effect=[complete, complete, extra]), \
                patch.object(web_admission, "nft", return_value=Mock(stdout=FENCED)) as nft, \
                patch.object(web_admission, "remove_expired_tables"), \
                patch.object(web_admission, "time", Clock()):
            with self.assertRaisesRegex(web_admission.DeploymentDeferred, "two Web-only"):
                with web_admission.hold(WEB):
                    self.fail("Cutover continued with an admission path outside the fence")
        self.assertEqual(nft.call_args.args[:3], ("delete", "table", "inet"))

    def test_cutover_is_refused_at_the_stop_once_its_fence_or_quiet_is_gone(self):
        quiet = web_admission.parse_sockets(LISTENERS)
        busy = web_admission.parse_sockets(LISTENERS + "ESTAB 0 0 127.0.0.1:3100 127.0.0.1:50001\n")
        state, clock = {"sockets": quiet, "listing": FENCED}, Clock()
        with patch.object(web_admission, "sockets", side_effect=lambda: state["sockets"]), \
                patch.object(web_admission, "nft", side_effect=lambda *args, **kwargs: Mock(stdout=state["listing"])), \
                patch.object(web_admission, "remove_expired_tables"), \
                patch.object(web_admission, "time", clock):
            with web_admission.hold(WEB) as (verify, _):
                verify()
                state["sockets"] = busy
                with self.assertRaisesRegex(web_admission.DeploymentDeferred, "still active"):
                    verify()
                state["sockets"] = quiet
                state["listing"] = b"3100 timeout 3105 timeout"
                with self.assertRaisesRegex(web_admission.DeploymentDeferred, "no longer present"):
                    verify()
                state["listing"] = FENCED
                clock.now += web_admission.FENCE_TTL - 100
                with self.assertRaisesRegex(web_admission.DeploymentDeferred, "expires too soon"):
                    verify()

    def test_stop_reserve_is_checked_after_the_final_socket_probe(self):
        quiet = web_admission.parse_sockets(LISTENERS)
        clock = Clock()
        elapsed = 0

        def sockets():
            clock.now += elapsed
            return quiet

        with patch.object(web_admission, "sockets", side_effect=sockets), \
                patch.object(web_admission, "nft", return_value=Mock(stdout=FENCED)), \
                patch.object(web_admission, "remove_expired_tables"), \
                patch.object(web_admission, "time", clock):
            with web_admission.hold(WEB) as (verify, _):
                clock.now = web_admission.FENCE_TTL - 101
                elapsed = 2
                with self.assertRaisesRegex(web_admission.DeploymentDeferred, "expires too soon"):
                    verify()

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

    def test_fence_that_cannot_be_deleted_does_not_undo_a_completed_stop(self):
        def run(command, **_kwargs):
            if command[1:2] == ["delete"]:
                raise subprocess.TimeoutExpired(command, 6)
            return Mock(returncode=0, stdout=FENCED)

        for fence in (web_admission.hold, web_admission.retire):
            with self.subTest(fence=fence.__name__), \
                    patch.object(web_admission, "sockets", return_value=web_admission.parse_sockets(LISTENERS)), \
                    patch.object(web_admission.subprocess, "run", side_effect=run) as commands, \
                    patch.object(web_admission, "remove_expired_tables"), \
                    patch.object(web_admission, "time", Clock()):
                with fence(WEB) as (verify, _):
                    verify()
                self.assertEqual(commands.call_args.args[0][1:4], ["delete", "table", "inet"])

    def retire(self, sockets, cgroup=WEB, refuse=()):
        """Stop an unverified Web behind its fence. Returns the loaded rules, the wait and the report."""
        loads, clock, report = [], Clock(), io.StringIO()

        def nft(*args, data=None, checked=True):
            if args[:1] == ("-f",):
                if any(token in data for token in refuse):
                    raise web_admission.DeploymentDeferred("Cannot inspect or fence production Web with nft")
                loads.append(data)
            return Mock(stdout=FENCED)

        stopped = False
        with patch.object(web_admission, "sockets", sockets), \
                patch.object(web_admission, "nft", side_effect=nft) as commands, \
                patch.object(web_admission, "time", clock), redirect_stdout(report):
            with web_admission.retire(cgroup) as (verify, _):
                verify()
                stopped = True
        self.assertTrue(stopped)
        self.assertEqual(commands.call_args.args[:3], ("delete", "table", "inet"))
        return loads, clock.now, report.getvalue()

    def test_rollback_keeps_kernel_leases_live_during_a_delayed_stop(self):
        for outbound in (False, True):
            with self.subTest(outbound=outbound):
                clock = Clock()
                leases, batches = {}, []

                def nft(*args, data=None, checked=True):
                    if args == ("-f", "-"):
                        batches.append(data)
                        for line in data.splitlines():
                            if line.startswith(b"add element "):
                                name = line.split()[4].decode()
                                self.assertIn(f"timeout {web_admission.FENCE_TTL}s".encode(), line)
                                leases[name] = clock.now + web_admission.FENCE_TTL
                    return Mock(stdout=FENCED)

                expected = {"ingress_ports", "sealed_ports"} if outbound else {"ingress_ports"}
                # The incomplete candidate can have no readable listeners.
                with patch.object(web_admission, "sockets", side_effect=ValueError("no socket snapshot")) as inspect, \
                        patch.object(web_admission, "nft", side_effect=nft), \
                        patch.object(web_admission, "time", clock), redirect_stdout(io.StringIO()):
                    with web_admission.retire(WEB if outbound else "") as (verify, renew):
                        original_ingress_expiry = leases["ingress_ports"]
                        clock.now = 123
                        verify()
                        clock.now += 41
                        renew()
                        clock.now += 48
                        self.assertGreater(clock.now, original_ingress_expiry)
                        self.assertEqual(set(leases), expected)
                        self.assertTrue(all(expiry > clock.now for expiry in leases.values()), leases)
                        for batch in batches[-2:]:
                            for name in expected:
                                self.assertRegex(batch, rb"flush set inet \S+ " + name.encode() + rb"\n")
                                self.assertRegex(batch, rb"add element inet \S+ " + name.encode() + rb" \{")
                        self.assertEqual(leases["ingress_ports"], 164 + web_admission.FENCE_TTL)
                inspect.assert_called_once_with()

    def test_unverified_web_is_stopped_although_a_connection_never_closes(self):
        for row in (
            # A client that keeps reusing its connection, and a hung Web that
            # never closes the probe connections its updater gave up on.
            "ESTAB 0 0 127.0.0.1:3100 127.0.0.1:50001",
            f"CLOSE-WAIT 1 0 127.0.0.1:3105 127.0.0.1:50002 cgroup:{WEB}",
        ):
            with self.subTest(row=row):
                busy = web_admission.parse_sockets(LISTENERS + row + "\n")
                loads, seconds, report = self.retire(Mock(return_value=busy))
                self.assertIn(web_admission.OWNER.encode(), loads[0])
                self.assertIn(b"sealed_ports { 1-65535 timeout", loads[1])
                self.assertGreaterEqual(seconds, web_admission.UNVERIFIED_TIMEOUT)
                self.assertLess(seconds, web_admission.UNVERIFIED_TIMEOUT + 1)
                self.assertIn("did not drain", report)

    def test_quiet_unverified_web_is_stopped_without_waiting_out_the_bound(self):
        for rows in (LISTENERS, INGRESS_ONLY, ""):
            with self.subTest(rows=rows):
                loads, seconds, report = self.retire(Mock(return_value=web_admission.parse_sockets(rows)))
                self.assertEqual(len(loads), 3)
                self.assertLess(seconds, 3)
                self.assertEqual(report, "")

    def test_unverified_web_is_fenced_by_port_alone_while_it_has_no_cgroup(self):
        # Between restarts systemd reports no cgroup. One that is removed after
        # it was read makes nft refuse the rules that name it.
        for cgroup, refuse in (("", ()), (WEB, (web_admission.OWNER.encode(),))):
            with self.subTest(cgroup=cgroup):
                loads, _, report = self.retire(Mock(return_value=[]), cgroup, refuse)
                self.assertEqual(len(loads), 2)
                self.assertIn(b"tcp dport @ingress_ports", loads[0])
                self.assertIn(b"3100 timeout", loads[0])
                self.assertIn(b"3105 timeout", loads[0])
                self.assertNotIn(b"cgroupv2", loads[0])
                self.assertEqual(report, "")

    def test_nothing_about_an_unverified_web_defers_its_stop(self):
        listeners = web_admission.parse_sockets(LISTENERS)
        foreign = web_admission.parse_sockets(
            LISTENERS.replace(WEB, "/system.slice/other.service")
            + f"LISTEN 0 128 127.0.0.1:9000 0.0.0.0:* cgroup:{WEB}\n")
        unreadable = web_admission.DeploymentDeferred("Cannot inspect or fence production Web with /usr/bin/ss")
        for name, sockets, cgroup, refuse in (
            ("unexpected listeners", Mock(return_value=foreign), WEB, ()),
            ("unexpected cgroup", Mock(return_value=listeners), "/system.slice/other.service", ()),
            ("unreadable sockets", Mock(side_effect=unreadable), WEB, ()),
            ("unparsed sockets", Mock(side_effect=ValueError("unexpected ss output")), WEB, ()),
            ("no usable nft", Mock(return_value=listeners), WEB, (b"create table",)),
        ):
            with self.subTest(name):
                self.retire(sockets, cgroup, refuse)

    def test_unverified_web_renews_ingress_even_if_outbound_cannot_be_sealed(self):
        loads, _, report = self.retire(
            Mock(return_value=[]), refuse=(b"sealed_ports { 1-65535 timeout",),
        )
        self.assertEqual(len(loads), 2)
        self.assertIn(b"flush set inet", loads[-1])
        self.assertIn(b" ingress_ports", loads[-1])
        self.assertNotIn(b" sealed_ports", loads[-1])
        self.assertIn("Stopping the unverified candidate Web regardless", report)

    def test_unverified_web_still_stops_if_nft_refuses_to_renew_its_fence(self):
        loads, _, report = self.retire(Mock(return_value=[]), refuse=(b"flush set",))
        self.assertEqual(len(loads), 2)
        self.assertIn("Cannot renew the unverified candidate Web fence", report)

    def test_unverified_fence_is_removed_when_the_stop_fails(self):
        with patch.object(web_admission, "sockets", return_value=[]), \
                patch.object(web_admission, "nft", return_value=Mock(stdout=FENCED)) as nft, \
                patch.object(web_admission, "time", Clock()):
            with self.assertRaisesRegex(RuntimeError, "did not stop"):
                with web_admission.retire(WEB):
                    raise RuntimeError("Native web did not stop")
        self.assertEqual(nft.call_args.args[:3], ("delete", "table", "inet"))
