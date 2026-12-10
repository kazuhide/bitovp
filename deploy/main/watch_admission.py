"""Fence watch claims and provider admission during native application cutover."""

from contextlib import contextmanager
import os
import select
import signal
import subprocess
import time

from workload import DeploymentDeferred


# The running release commits these durable claims before writing to Bitmovin
# or scheduling an encoding. Its watch sweep takes a row lock on WatchRule
# before it commits a WatchedObject reservation.
CLAIM_TABLES = (
    "DnsMappingWriteFence",
    "EncodingJob",
    "EncodingResourceRemoval",
    "LiveChannel",
    "LiveEffectClaim",
    "NativeCodecConfiguration",
    "NativeEncodingOperation",
    "StorageInspection",
    "VodClipOperation",
    "WatchRule",
)
RELATIONS = tuple(f'public."{table}"' for table in CLAIM_TABLES)
LOCK_SQL = (
    "BEGIN;\nLOCK TABLE " + ", ".join(f"ONLY {name}" for name in RELATIONS)
    + " IN EXCLUSIVE MODE NOWAIT;\n"
).encode()
LOCKED_RELATIONS = ", ".join(f"'{name}'::regclass" for name in RELATIONS)
VERIFY_SQL = f"""
SELECT CASE WHEN (
    SELECT count(DISTINCT relation) FROM pg_catalog.pg_locks
    WHERE locktype = 'relation' AND pid = pg_backend_pid()
      AND relation IN ({LOCKED_RELATIONS})
      AND mode = 'ExclusiveLock' AND granted
) = {len(RELATIONS)} THEN 'watch-admission-held' ELSE 'watch-admission-lost' END;
""".encode()
HELD = b"watch-admission-held\n"
TIMEOUT = 6
IDLE_TRANSACTION_SECONDS = 300


@contextmanager
def hold(command):
    # EXCLUSIVE blocks both provider claim writes and watch row locks.
    # The final workload checks still have read access on separate connections.
    with subprocess.Popen(
        [*command, "-X", "-Atq", "--set=ON_ERROR_STOP=1"],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "PGCONNECT_TIMEOUT": "4",
             "PGOPTIONS": f"-c statement_timeout=4500 -c idle_in_transaction_session_timeout={IDLE_TRANSACTION_SECONDS * 1000}"},
        bufsize=0, start_new_session=True,
    ) as client:
        def verify():
            try:
                client.stdin.write(VERIFY_SQL)
                response = b""
                deadline = time.monotonic() + TIMEOUT
                while b"\n" not in response and len(response) < 64:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0 or not select.select([client.stdout], [], [], remaining)[0]:
                        break
                    chunk = os.read(client.stdout.fileno(), 64)
                    if not chunk:
                        break
                    response += chunk
                if response == HELD and client.poll() is None:
                    return
            except OSError:
                pass
            raise DeploymentDeferred("PostgreSQL watch-folder admission fence unavailable")

        try:
            try:
                client.stdin.write(LOCK_SQL)
            except OSError:
                raise DeploymentDeferred("PostgreSQL watch-folder admission fence unavailable") from None
            verify()
            yield verify
        finally:
            # EOF rolls the transaction back, including when the supervisor
            # exits unexpectedly. Bound cleanup if the connection is stuck.
            client.stdin.close()
            try:
                client.wait(timeout=2)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(client.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                client.wait()
