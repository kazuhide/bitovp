"""Short-lived native Web ingress fence with bounded socket drain."""

from contextlib import contextmanager
import ipaddress
import json
import re
import secrets
import subprocess
import time

from workload import DeploymentDeferred


NFT = "/usr/sbin/nft"
SS = "/usr/bin/ss"
WEB_CGROUP = "/system.slice/bitovp-web.service"
WEB_ADDRESS = "127.0.0.1"
PORTS = {3100, 3105}
LOCAL_DEPENDENCIES = {5432, 6379}
TIMEOUT = 60
UNVERIFIED_TIMEOUT = 20
FENCE_TTL = 210
COMMAND_TIMEOUT = 6
STOP_RESERVE_SECONDS = 100
QUIET_SECONDS = 10
PREFIX = "bitovp_web_fence_"
TABLE = re.compile(PREFIX + r"[a-f0-9]{24}")
CONNECT = "tcp flags & (syn | ack) == syn"
OWNER = 'socket cgroupv2 level 2 "system.slice/bitovp-web.service"'
LOOPBACK = 'oifname "lo" ip daddr 127.0.0.1'


def run(command, *, data=None, checked=True):
    try:
        result = subprocess.run(
            command, input=data, capture_output=True, timeout=COMMAND_TIMEOUT,
            env={"PATH": "/usr/sbin:/usr/bin:/bin", "LANG": "C"},
        )
    except (OSError, subprocess.TimeoutExpired):
        raise DeploymentDeferred(f"Cannot inspect or fence production Web with {command[0]}") from None
    if checked and result.returncode:
        raise DeploymentDeferred(f"Cannot inspect or fence production Web with {command[0]}")
    return result


def nft(*args, data=None, checked=True):
    return run([NFT, *args], data=data, checked=checked)


def ingress_elements(table):
    return f"add element inet {table} ingress_ports {{ 3100 timeout {FENCE_TTL}s, 3105 timeout {FENCE_TTL}s }}"


def outbound_elements(table):
    return f"add element inet {table} sealed_ports {{ 1-65535 timeout {FENCE_TTL}s }}"


def rules(table, *, owner=True):
    if not TABLE.fullmatch(table):
        raise ValueError("Invalid native Web fence table")
    owner_rules = f"""
add rule inet {table} outbound {OWNER} {LOOPBACK} tcp dport {{ 5432, 6379 }} accept
add rule inet {table} outbound {OWNER} tcp dport @sealed_ports {CONNECT} reject with tcp reset
add rule inet {table} outbound {OWNER} {LOOPBACK} tcp dport 3105 accept""" if owner else ""
    return f"""
create table inet {table}
add set inet {table} ingress_ports {{ type inet_service; flags timeout; }}
add set inet {table} sealed_ports {{ type inet_service; flags interval, timeout; }}
{ingress_elements(table)}
add chain inet {table} outbound {{ type filter hook output priority -10; policy accept; }}{owner_rules}
add rule inet {table} outbound {LOOPBACK} tcp dport @ingress_ports {CONNECT} reject with tcp reset
"""


def parse_sockets(output):
    records = []
    for line in output.splitlines():
        fields = line.split()
        if len(fields) < 5:
            raise DeploymentDeferred("Unrecognized production Web socket snapshot")
        state, _, _, local, peer = fields[:5]
        def endpoint(value):
            host, sep, port = value.rpartition(":")
            if not sep or (port != "*" and not port.isdecimal()):
                raise DeploymentDeferred("Unrecognized TCP socket endpoint")
            return (host.strip("[]"), int(port) if port != "*" else None)
        group = next((part.removeprefix("cgroup:") for part in fields[5:] if part.startswith("cgroup:")), "")
        records.append((state, endpoint(local), endpoint(peer), group))
    return records


def sockets():
    output = run([SS, "-Hnta", "--cgroup"]).stdout
    # Any account can name a cgroup. The name is only compared, so bytes that
    # do not decode must not abort the snapshot.
    return parse_sockets(output.decode("ascii", "backslashreplace"))


def owned(group):
    return group == WEB_CGROUP or group.startswith(WEB_CGROUP + "/")


def reachable(host):
    """Whether a listener bound to this address takes traffic sent to the Web address."""
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return True
    address = getattr(address, "ipv4_mapped", None) or address
    return address.is_unspecified or str(address) == WEB_ADDRESS


def verify_listeners(view):
    # A listener on another address cannot take the Web's traffic, so a process
    # outside the Web cgroup that opens one is no reason to defer.
    listeners = [(local, group) for state, local, _, group in view
                 if state == "LISTEN" and (owned(group) or (local[1] in PORTS and reachable(local[0])))]
    if len(listeners) != len(PORTS) or set(listeners) != {
        ((WEB_ADDRESS, port), WEB_CGROUP) for port in PORTS
    }:
        raise DeploymentDeferred("Expected two Web-only IPv4 loopback listeners")


def active(view):
    for state, local, peer, group in view:
        if state in {"LISTEN", "TIME-WAIT", "CLOSE"}:
            continue
        if local[0] == WEB_ADDRESS and local[1] in PORTS:
            return True
        if owned(group) and (peer[0] != WEB_ADDRESS or peer[1] not in LOCAL_DEPENDENCIES):
            return True
    return False


def wait_until_quiet(deadline, quiet_seconds=QUIET_SECONDS, *, listeners=True):
    quiet_since = None
    while time.monotonic() < deadline:
        view = sockets()
        if listeners:
            verify_listeners(view)
        if active(view):
            quiet_since = None
        else:
            now = time.monotonic()
            quiet_since = now if quiet_since is None else quiet_since
            if now - quiet_since >= quiet_seconds:
                return
        time.sleep(0.4)
    raise DeploymentDeferred("Production Web connections did not drain")


def remove_expired_tables():
    # The kernel retires the timed elements even if the updater is killed.
    # Reclaim only inert tables in this operator's reserved namespace.
    items = json.loads(nft("-j", "list", "tables").stdout)["nftables"]
    for item in items:
        table = item.get("table", {})
        name = table.get("name", "")
        if table.get("family") != "inet" or not TABLE.fullmatch(name):
            continue
        contents = json.loads(nft("-j", "list", "table", "inet", name).stdout)["nftables"]
        sets = {entry["set"]["name"]: entry["set"] for entry in contents if "set" in entry}
        if set(sets) != {"ingress_ports", "sealed_ports"} or any(s.get("elem") for s in sets.values()):
            raise DeploymentDeferred("Previous production Web admission fence has not expired")
        nft("delete", "table", "inet", name)


def seal(table):
    nft("-f", "-", data=(outbound_elements(table) + "\n").encode())


def refresh(table, *, outbound):
    # A single transaction replaces the expiring elements without opening the
    # ports between the flush and the add. Keep timeout-based crash recovery.
    commands = [f"flush set inet {table} ingress_ports", ingress_elements(table)]
    if outbound:
        commands.extend((f"flush set inet {table} sealed_ports", outbound_elements(table)))
    nft("-f", "-", data=("\n".join(commands) + "\n").encode())


def remove(table):
    # The kernel retires the timed elements, so a table that cannot be deleted
    # stops gating admission by itself and a later cutover reclaims it.
    try:
        nft("delete", "table", "inet", table, checked=False)
    except DeploymentDeferred:
        pass


@contextmanager
def hold(cgroup):
    """Fence the complete running Web, then yield once its connections have drained."""
    if cgroup != WEB_CGROUP:
        raise DeploymentDeferred("Unexpected production Web cgroup")
    verify_listeners(sockets())
    remove_expired_tables()
    table = PREFIX + secrets.token_hex(12)
    started = last_renewal = time.monotonic()
    try:
        nft("-f", "-", data=rules(table).encode())
        deadline = started + TIMEOUT
        wait_until_quiet(deadline)
        seal(table)
        # Allow any connection opened just before the outbound fence to drain.
        wait_until_quiet(deadline, quiet_seconds=2)

        def verify():
            output = nft("list", "table", "inet", table).stdout
            if not all(token in output for token in (
                b"3100 timeout", b"3105 timeout", b"1-65535 timeout",
            )):
                raise DeploymentDeferred("Production Web admission fence is no longer present")
            view = sockets()
            verify_listeners(view)
            if active(view):
                raise DeploymentDeferred("Production Web connections are still active")
            if time.monotonic() - last_renewal >= FENCE_TTL - STOP_RESERVE_SECONDS:
                raise DeploymentDeferred("Production Web admission fence expires too soon")

        def renew():
            nonlocal last_renewal
            started_renewal = time.monotonic()
            if started_renewal - last_renewal >= FENCE_TTL - COMMAND_TIMEOUT:
                raise DeploymentDeferred("Production Web admission fence expires too soon")
            refresh(table, outbound=True)
            last_renewal = started_renewal

        def verify_before_stop():
            verify()
            renew()

        verify()
        yield verify_before_stop, renew
    finally:
        remove(table)


def fence_unverified_ingress(table, cgroup):
    owner = cgroup == WEB_CGROUP
    try:
        nft("-f", "-", data=rules(table, owner=owner).encode())
    except DeploymentDeferred:
        if not owner:
            raise
        # nft resolves the Web cgroup when it loads the owner rules, and a Web
        # between restarts has none. Its ingress ports can still be fenced.
        owner = False
        nft("-f", "-", data=rules(table, owner=False).encode())
    return owner


@contextmanager
def retire(cgroup):
    """Fence the Web of a candidate that failed verification, without deferring its stop.

    The previous release stays offline until that candidate stops, so nothing
    its Web does or lacks may hold the stop back. New connections are refused
    and open ones get UNVERIFIED_TIMEOUT seconds to finish. The stop cuts
    whatever remains. The workload guard still decides whether the stop may
    happen at all.
    """
    table = PREFIX + secrets.token_hex(12)
    installed = outbound = False
    try:
        try:
            owner = fence_unverified_ingress(table, cgroup)
            installed = True
            try:
                wait_until_quiet(time.monotonic() + UNVERIFIED_TIMEOUT, quiet_seconds=2, listeners=False)
            finally:
                if owner:
                    seal(table)
                    outbound = True
        except Exception as error:
            print(f"Stopping the unverified candidate Web regardless: {error!r}", flush=True)

        def renew():
            if installed:
                try:
                    refresh(table, outbound=outbound)
                except DeploymentDeferred as error:
                    print(f"Cannot renew the unverified candidate Web fence: {error!r}", flush=True)

        yield renew, renew
    finally:
        remove(table)
