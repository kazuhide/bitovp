"""Read-only production reachability and Worker readiness probes."""

from http.client import HTTPSConnection, HTTPException
from ipaddress import ip_address
from pathlib import Path
import re
import secrets
import subprocess
from urllib.parse import unquote, urlsplit


LOCAL_REDIS = {"localhost", "127.0.0.1", "::1"}
HOST_ENV = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}


def public_instance(host, instance, config):
    probe = config.get("public_probe", {})
    path = probe.get("path", "/api/health")
    status = probe.get("status", 200)
    if (not isinstance(path, str) or not re.fullmatch(r"/[A-Za-z0-9/_-]+", path)
            or type(status) is not int or not 200 <= status < 500):
        raise RuntimeError("Invalid public HTTPS probe configuration")
    challenge = secrets.token_hex(16)
    conn = HTTPSConnection(host, timeout=5)
    try:
        conn.request("HEAD", path, headers={
            "Cache-Control": "no-cache", "x-bitovp-runtime-probe": challenge,
        })
        response = conn.getresponse()
        return response.status == status and response.getheader(
            "x-bitovp-runtime-instance-proof",
        ) == f"{instance}:{challenge}"
    except (OSError, HTTPException):
        return False
    finally:
        conn.close()


def worker_unit_pids(main_pid, cgroup):
    if cgroup != "/system.slice/bitovp-worker.service":
        return set()
    path = Path("/sys/fs/cgroup") / cgroup.lstrip("/") / "cgroup.procs"
    try:
        pids = {int(pid) for pid in path.read_text().split()}
    except (OSError, ValueError):
        return set()
    return pids if main_pid in pids else set()


def redis_process_sockets(lines, pids, port):
    count = 0
    for line in lines.splitlines():
        fields = line.split(None, 4)
        if len(fields) != 5:
            continue
        owners = {int(pid) for pid in re.findall(r"\bpid=(\d+)(?=[,)])", fields[4])}
        if not pids & owners:
            continue
        peer, separator, socket_port = fields[3].rpartition(":")
        if not separator or socket_port != str(port):
            continue
        try:
            address = ip_address(peer.strip("[]"))
        except ValueError:
            continue
        mapped = getattr(address, "ipv4_mapped", None)
        if address.is_loopback or (mapped is not None and mapped.is_loopback):
            count += 1
    return count


def live_worker_redis(pids, redis_url, expected_connections):
    if not pids or not redis_url:
        return False
    try:
        endpoint = urlsplit(redis_url)
        if endpoint.scheme != "redis" or endpoint.hostname not in LOCAL_REDIS:
            return False
        port = endpoint.port or 6379
        command = ["/usr/bin/redis-cli", "--raw", "-h", endpoint.hostname, "-p", str(port)]
        if endpoint.username:
            command += ["--user", unquote(endpoint.username)]
        environment = dict(HOST_ENV)
        if endpoint.password:
            environment["REDISCLI_AUTH"] = unquote(endpoint.password)
        ping = subprocess.run(
            [*command, "PING"], capture_output=True, text=True, env=environment, timeout=5,
        )
        if ping.returncode != 0 or ping.stdout.strip() != "PONG":
            return False
        sockets = subprocess.run(
            ["/usr/bin/ss", "-Htnp", "state", "established"],
            capture_output=True, text=True, env=HOST_ENV, timeout=5,
        )
        return sockets.returncode == 0 and redis_process_sockets(
            sockets.stdout, pids, port,
        ) >= expected_connections
    except (OSError, ValueError, subprocess.SubprocessError):
        return False
