"""Read-only production reachability and Worker readiness probes."""

from base64 import b64encode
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


def local_socket_key(value):
    address_text, separator, port = value.rpartition(":")
    if not separator or not port.isdecimal():
        return None
    try:
        address = ip_address(address_text.strip("[]"))
    except ValueError:
        return None
    address = getattr(address, "ipv4_mapped", None) or address
    return (str(address), int(port)) if address.is_loopback else None


def redis_process_sockets(lines, pids, port):
    addresses = set()
    for line in lines.splitlines():
        fields = line.split(None, 4)
        if len(fields) != 5:
            continue
        owners = {int(pid) for pid in re.findall(r"\bpid=(\d+)(?=[,)])", fields[4])}
        peer = local_socket_key(fields[3])
        address = local_socket_key(fields[2])
        if pids & owners and peer and peer[1] == port and address:
            addresses.add(address)
    return addresses


def redis_queue_names(clients, addresses, queues, database):
    labels = {
        "bull:" + b64encode(queue.encode()).decode(): queue for queue in queues
    }
    ready = set()
    for line in clients.splitlines():
        fields = dict(field.split("=", 1) for field in line.split() if "=" in field)
        # BullMQ names each Worker's dedicated blocking client by queue.
        label = fields.get("name", "").partition(":w:")[0]
        if (label.startswith("bull:") and fields.get("cmd") == "bzpopmin"
                and local_socket_key(fields.get("addr", "")) in addresses):
            if label not in labels or fields.get("db") != database:
                return set()
            ready.add(labels[label])
    return ready


def live_worker_redis(pids, redis_url, queues):
    if not pids or not redis_url:
        return False
    try:
        endpoint = urlsplit(redis_url)
        if endpoint.scheme != "redis" or endpoint.hostname not in LOCAL_REDIS:
            return False
        port = endpoint.port or 6379
        database = str(int(endpoint.path.lstrip("/") or "0"))
        command = ["/usr/bin/redis-cli", "--raw", "-h", endpoint.hostname, "-p", str(port)]
        if endpoint.username:
            command += ["--user", unquote(endpoint.username)]
        environment = dict(HOST_ENV)
        if endpoint.password:
            environment["REDISCLI_AUTH"] = unquote(endpoint.password)
        sockets = subprocess.run(
            ["/usr/bin/ss", "-Htnp", "state", "established"],
            capture_output=True, text=True, env=HOST_ENV, timeout=5,
        )
        addresses = redis_process_sockets(sockets.stdout, pids, port)
        if sockets.returncode != 0 or not addresses:
            return False
        clients = subprocess.run(
            [*command, "CLIENT", "LIST", "TYPE", "NORMAL"],
            capture_output=True, text=True, env=environment, timeout=5,
        )
        return clients.returncode == 0 and redis_queue_names(
            clients.stdout, addresses, queues, database,
        ) == queues
    except (OSError, ValueError, subprocess.SubprocessError):
        return False
