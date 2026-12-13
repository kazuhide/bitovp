"""Accept a wake-up request on a systemd-activated Tailscale socket."""
import json
import os
import socket
import subprocess
import sys
from pathlib import Path

INBOX = Path("/var/lib/bitovp-main-deploy-inbox")
PENDING = INBOX / "pending"
REQUEST = b"bitovp-main-deploy\n"
ACKNOWLEDGMENT = b"QUEUED\n"
DEPLOYMENT_TAG = "tag:bitovp-ci-deploy"


def is_deployment_peer(peer):
    address, port = peer
    try:
        details = json.loads(subprocess.check_output(
            ["/usr/bin/tailscale", "--socket=/run/tailscale/tailscaled.sock",
             "whois", "--json", "--proto=tcp", f"{address}:{port}"],
            stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=4,
        ))
    except (OSError, ValueError, subprocess.SubprocessError):
        return False
    node = details.get("Node") if isinstance(details, dict) else None
    return isinstance(node, dict) and node.get("Tags") == [DEPLOYMENT_TAG]


def receive(source, response, inbox=INBOX, *, authorize):
    if source.readline(len(REQUEST)) != REQUEST or not authorize():
        return
    enqueue(inbox)
    response.write(ACKNOWLEDGMENT)
    response.flush()


def enqueue(inbox):
    """Coalesce authorized wake-ups into a single durable marker."""
    directory = os.open(inbox, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        try:
            marker = os.open(
                PENDING.name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=directory,
            )
        except FileExistsError:
            pass
        else:
            try:
                os.fsync(marker)
            finally:
                os.close(marker)
        os.fsync(directory)
    finally:
        os.close(directory)


if __name__ == "__main__":
    with socket.fromfd(sys.stdin.fileno(), socket.AF_INET, socket.SOCK_STREAM) as connection:
        receive(
            sys.stdin.buffer, sys.stdout.buffer,
            authorize=lambda: is_deployment_peer(connection.getpeername()),
        )
