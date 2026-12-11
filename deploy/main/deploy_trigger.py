"""Accept a wake-up request on a systemd-activated Tailscale socket."""
import os
import sys
from pathlib import Path

INBOX = Path("/var/lib/bitovp-main-deploy-inbox")
PENDING = INBOX / "pending"
REQUEST = b"bitovp-main-deploy\n"
ACKNOWLEDGMENT = b"QUEUED\n"


def receive(source, response, inbox=INBOX):
    if source.readline(len(REQUEST)) != REQUEST:
        return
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
    response.write(ACKNOWLEDGMENT)
    response.flush()


if __name__ == "__main__":
    receive(sys.stdin.buffer, sys.stdout.buffer)
