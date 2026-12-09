"""Short-lived native Web ingress fence with bounded socket drain."""

from contextlib import contextmanager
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
FENCE_TTL = 210
QUIET_SECONDS = 10
PREFIX = "bitovp_web_fence_"
TABLE = re.compile(PREFIX + r"[a-f0-9]{24}")
CONNECT = "tcp flags & (syn | ack) == syn"
OWNER = 'socket cgroupv2 level 2 "system.slice/bitovp-web.service"'
LOOPBACK = 'oifname "lo" ip daddr 127.0.0.1'


def run(command, *, data=None, checked=True):
    try:
        result = subprocess.run(
            command, input=data, capture_output=True, timeout=6,
            env={"PATH": "/usr/sbin:/usr/bin:/bin", "LANG": "C"},
        )
    except (OSError, subprocess.TimeoutExpired):
        raise DeploymentDeferred(f"Cannot inspect or fence production Web with {command[0]}") from None
    if checked and result.returncode:
        raise DeploymentDeferred(f"Cannot inspect or fence production Web with {command[0]}")
    return result


def nft(*args, data=None, checked=True):
    return run([NFT, *args], data=data, checked=checked)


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
add element inet {table} ingress_ports {{ 3100 timeout {FENCE_TTL}s, 3105 timeout {FENCE_TTL}s }}
add chain inet {table} outbound {{ type filter hook output priority -10; policy accept; }}{owner_rules}
add rule inet {table} outbound {LOOPBACK} tcp dport @ingress_ports {CONNECT} reject with tcp reset
"""


def install(table, partial):
    try:
        nft("-f", "-", data=rules(table).encode())
    except DeploymentDeferred:
        if not partial:
            raise
        # nft resolves the Web cgroup when it loads the owner rules, and a Web
        # between restarts has none. Its ingress ports can still be fenced.
        nft("-f", "-", data=rules(table, owner=False).encode())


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
    return parse_sockets(output.decode("ascii"))


def owned(group):
    return group == WEB_CGROUP or group.startswith(WEB_CGROUP + "/")


def verify_listeners(view, *, partial=False):
    expected = {((WEB_ADDRESS, port), WEB_CGROUP) for port in PORTS}
    listeners = [(local, group) for state, local, _, group in view
                 if state == "LISTEN" and (local[1] in PORTS or owned(group))]
    found = set(listeners)
    if len(listeners) != len(found) or not found <= expected:
        raise DeploymentDeferred("Unexpected listener on the production Web ports or cgroup")
    if not partial and found != expected:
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


def wait_until_quiet(deadline, quiet_seconds=QUIET_SECONDS, partial=False):
    quiet_since = None
    while time.monotonic() < deadline:
        view = sockets()
        verify_listeners(view, partial=partial)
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


@contextmanager
def hold(cgroup, *, partial=False):
    """Fence the Web ports, then yield once its connections have drained.

    A cutover requires the complete running Web. ``partial`` is for stopping a
    candidate that failed verification: its Web may have opened only one
    listener or be between restarts, and the previous release stays offline
    until that candidate stops.
    """
    if cgroup != WEB_CGROUP and not (partial and not cgroup):
        raise DeploymentDeferred("Unexpected production Web cgroup")
    verify_listeners(sockets(), partial=partial)
    remove_expired_tables()
    table = PREFIX + secrets.token_hex(12)
    started = time.monotonic()
    try:
        install(table, partial)
        deadline = started + TIMEOUT
        wait_until_quiet(deadline, partial=partial)
        nft("-f", "-", data=(
            f"add element inet {table} sealed_ports {{ 1-65535 timeout {FENCE_TTL}s }}\n"
        ).encode())
        # Allow any connection opened just before the outbound fence to drain.
        wait_until_quiet(deadline, quiet_seconds=2, partial=partial)

        def verify():
            # Leave more than the systemctl stop deadline on the kernel lease.
            if time.monotonic() - started >= FENCE_TTL - 100:
                raise DeploymentDeferred("Production Web admission fence expires too soon")
            output = nft("list", "table", "inet", table).stdout
            if not all(token in output for token in (
                b"3100 timeout", b"3105 timeout", b"1-65535 timeout",
            )):
                raise DeploymentDeferred("Production Web admission fence is no longer present")
            view = sockets()
            verify_listeners(view, partial=partial)
            if active(view):
                raise DeploymentDeferred("Production Web connections are still active")

        verify()
        yield verify
    finally:
        # Failure to delete cannot leave admission gated past the kernel timeout.
        nft("delete", "table", "inet", table, checked=False)
