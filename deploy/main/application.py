"""Activate sealed native releases and recover interrupted systemd cutovers."""

from base64 import b64decode, b64encode
from contextlib import nullcontext
from glob import glob, has_magic
import hashlib
from http.client import HTTPConnection, HTTPException
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import signal
import stat
import subprocess
import tempfile
import time
from urllib.parse import quote, urlsplit
import uuid

import probes
import watch_admission
import web_admission
import workload
from workload import DeploymentDeferred


NODE = workload.NODE
RELEASES = Path("/opt/bitovp/maintenance-releases")
UNIT_DIRECTORY = Path("/etc/systemd/system")
CGROUP_ROOT = Path("/sys/fs/cgroup")
OVERLAY = "zz-bitovp-main.conf"
OVERLAY_MARKER = "# bitovp main native deployment\n"
APP_RELEASE = "app-release.json"
RUNTIME_CONFIG = Path("/etc/bitovp/runtime.env")
LEGACY_RELEASE = "6203018192b668f5d76352794ce51be3da456d99"
PG = Path("/usr/lib/postgresql/17/bin")
PG_ENV = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "PGCONNECT_TIMEOUT": "5"}
ROLES = ("web", "worker")
SYSTEMCTL_TIMEOUT = 65
SYSTEMD_BUS = "org.freedesktop.systemd1"
BUSCTL = ("/usr/bin/busctl", "--json=short")
STOP_COMMAND_MARGIN = 5
STOP_RENEW_SECONDS = 15
MAX_STOP_WAIT_SECONDS = 15 * 60
PROPERTIES = (
    "ActiveState", "SubState", "MainPID", "WorkingDirectory", "InvocationID",
    "DropInPaths", "ControlGroup", "User", "Group", "KillMode", "NeedDaemonReload",
)
SHA = re.compile(r"[a-f0-9]{40}")
RELEASE_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9.-]+")
MIGRATION_NAME = re.compile(r"[0-9]{14}_[a-zA-Z0-9_]{1,240}")
MIGRATION_CHECKSUM = re.compile(r"[a-f0-9]{64}")
ENGINE = re.compile(r"libquery_engine-[a-zA-Z0-9._-]+\.so\.node")
NATIVE_ID = re.compile(
    r"--bitovp-native-payload=([a-f0-9]{40})/(sha256:[a-f0-9]{64})/([a-f0-9]{32})/"
    r"(libquery_engine-[a-zA-Z0-9._-]+\.so\.node)",
)
ADD_COLUMN = re.compile(
    r'\s*ALTER\s+TABLE\s+(?P<table>"[A-Za-z_][A-Za-z0-9_]{0,62}")'
    r'\s+ADD\s+COLUMN\s+"[A-Za-z_][A-Za-z0-9_]{0,62}"\s+'
    r"(?:BOOLEAN|SMALLINT|INTEGER|BIGINT|TEXT|TIMESTAMP(?:\([036]\))?|UUID|JSONB)"
    r"(?:\s+(?:NOT\s+NULL\s+)?DEFAULT\s+(?:TRUE|FALSE|[-+]?[0-9]+|'[A-Za-z0-9_ {}.-]*'))?"
    r"\s*;\s*",
    re.IGNORECASE | re.ASCII,
)
MIGRATIONS = Path("packages/db/prisma/migrations")
LEDGER = 'public."_prisma_migrations"'
COMPLETED = "finished_at IS NOT NULL AND rolled_back_at IS NULL"
LEDGER_PROJECTION = f"""
    jsonb_build_object(
      'failed', count(*) FILTER (WHERE finished_at IS NULL AND rolled_back_at IS NULL),
      'count', count(*) FILTER (WHERE {COMPLETED}),
      'applied', coalesce(jsonb_object_agg(migration_name, checksum)
        FILTER (WHERE {COMPLETED}), '{{}}'::jsonb))
"""
ENV_METADATA = {
    "BITOVP_COMMIT", "PRISMA_QUERY_ENGINE_LIBRARY", "INVOCATION_ID",
    "BITOVP_DEPLOYED_AT", "BITOVP_PREVIOUS_COMMIT",
    "JOURNAL_STREAM", "SYSTEMD_EXEC_PID", "OLDPWD", "PWD", "SHLVL", "_",
}
RUNTIME_NAMES = ("REDIS_URL", "DATABASE_URL")
RUNTIME_LIMIT = 1024 * 1024
RUNTIME_VALUE = re.compile(r"[A-Za-z0-9_.~:/?&=@%+,;!*()\[\]-]+")
RUNTIME_PROBE = (
    "const [file, ...names] = process.argv.slice(1);"
    'if (require("node:fs").existsSync(file)) process.loadEnvFile(file);'
    "process.stdout.write(JSON.stringify(names.map((name) => process.env[name] ?? null)));"
)


class RollbackPending(RuntimeError):
    """A candidate that did not pass verification could not be stopped yet."""


def require(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def fsync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def atomic_write(target, value, mode=0o600):
    fd, temporary = tempfile.mkstemp(prefix=f".{target.name}-", dir=target.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            os.fchmod(stream.fileno(), mode)
            stream.write(value)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, target)
        fsync_dir(target.parent)
    finally:
        Path(temporary).unlink(missing_ok=True)


def atomic_json(path, value):
    atomic_write(path, (json.dumps(value, sort_keys=True) + "\n").encode())


def digest(path):
    value = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            value.update(block)
    return value.hexdigest()


def safe_directory(path):
    require(path.is_absolute() and path.resolve(strict=True) == path, "Unsafe deployment directory path")
    for directory in (path, *path.parents):
        info = directory.lstat()
        require(info.st_uid == 0 and stat.S_ISDIR(info.st_mode) and not info.st_mode & 0o022,
                "Unsafe deployment directory ownership")


def read_root_file(path):
    info = path.lstat()
    require(info.st_uid == 0 and stat.S_ISREG(info.st_mode) and not info.st_mode & 0o022,
            "Unsafe deployment file")
    return path.read_bytes()


def checked(args, *, label, timeout=30, cwd=None, env=PG_ENV, input_bytes=None,
            stdin=None, stdout=subprocess.PIPE, user=None, renew=None):
    identity = {"user": user.pw_uid, "group": user.pw_gid, "extra_groups": []} if user else {}
    if input_bytes is None and stdin is None:
        stdin = subprocess.DEVNULL
    with subprocess.Popen(
        args, cwd=cwd, env=env, stdin=subprocess.PIPE if input_bytes is not None else stdin,
        stdout=stdout, stderr=subprocess.DEVNULL, start_new_session=True, **identity,
    ) as process:
        try:
            if renew is None:
                output, _ = process.communicate(input=input_bytes, timeout=timeout)
            else:
                deadline = time.monotonic() + timeout
                while True:
                    remaining = max(0, deadline - time.monotonic())
                    try:
                        output, _ = process.communicate(input=input_bytes, timeout=min(STOP_RENEW_SECONDS, remaining))
                        break
                    except subprocess.TimeoutExpired:
                        if time.monotonic() >= deadline:
                            raise
                        input_bytes = None
                        renew()
        except BaseException:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.wait()
            raise RuntimeError(f"{label} did not complete") from None
        require(process.returncode == 0, f"{label} failed")
        return output


def source_revision(root):
    require(root.parent == RELEASES and RELEASE_NAME.fullmatch(root.name), "Foreign native release")
    safe_directory(root)
    commit = read_root_file(root / "SOURCE_REVISION").decode().strip()
    require(SHA.fullmatch(commit), "Missing source revision")
    return commit


def migration_files(root):
    paths = {}
    for directory in sorted((root / MIGRATIONS).iterdir()):
        if directory.name == "migration_lock.toml":
            continue
        require(MIGRATION_NAME.fullmatch(directory.name) and directory.is_dir()
                and not directory.is_symlink(), "Unexpected migration path")
        path = directory / "migration.sql"
        read_root_file(path)
        paths[directory.name] = path
    require(paths, "Missing migrations")
    return paths


def migration_plan(before, target_paths, applied):
    """Admit only exact append-only names and simple additive, compatible DDL."""
    sources = {name: path.read_bytes() for name, path in target_paths.items()}
    target = {name: hashlib.sha256(raw).hexdigest() for name, raw in sources.items()}
    if (list(before) != list(target)[:len(before)] or
            any(target.get(name) != sha for name, sha in before.items()) or
            not compatible_ledger(before, target, applied)):
        raise DeploymentDeferred("Database migration history differs from the installed release")
    pending = {}
    for name in list(target)[len(before):]:
        approved_add_column(sources[name], name)
        if name not in applied:
            pending[name] = sources[name]
    return target, pending


def compatible_ledger(before, target, applied):
    return (len(before) <= len(applied) <= len(target)
            and set(applied) == set(list(target)[:len(applied)])
            and all(target.get(name) == value for name, value in applied.items())
            and all(applied.get(name) == value for name, value in before.items()))


def approved_add_column(raw, name):
    try:
        source = raw.decode().replace("\r\n", "\n")
    except UnicodeDecodeError:
        raise DeploymentDeferred(f"Database migration requires an explicit upgrade: {name}") from None
    if "\r" in source or "\0" in source:
        raise DeploymentDeferred(f"Database migration requires an explicit upgrade: {name}")
    statement = "\n".join(line for line in source.split("\n") if not line.lstrip(" \t").startswith("--"))
    match = ADD_COLUMN.fullmatch(statement)
    if not match or match["table"] == '"_prisma_migrations"':
        raise DeploymentDeferred(f"Database migration requires an explicit upgrade: {name}")
    return match["table"], statement[:match.start("table")] + "public." + statement[match.start("table"):]


def ledger_assertion(expected):
    # Migration names and digests are validated before interpolation.
    record = json.dumps({"failed": 0, "count": len(expected), "applied": expected}, sort_keys=True)
    return f"""
      DO $bitovp_main$
      DECLARE observed jsonb;
      BEGIN
        SELECT {LEDGER_PROJECTION} INTO observed FROM {LEDGER};
        IF observed IS DISTINCT FROM '{record}'::jsonb THEN
          RAISE EXCEPTION 'Unexpected bitovp Prisma migration ledger';
        END IF;
      END
      $bitovp_main$;
    """


def migration_transaction(applied, target, pending):
    """Build a host-owned psql transaction using only the admitted tracked SQL."""
    require(all(MIGRATION_NAME.fullmatch(name) and MIGRATION_CHECKSUM.fullmatch(checksum)
                for ledger in (applied, target) for name, checksum in ledger.items()),
            "Invalid Prisma migration ledger identity")
    require(list(target) == sorted(target) and compatible_ledger(applied, target, applied)
            and list(pending) == list(target)[len(applied):] and pending,
            "Unexpected Prisma migration order")
    statements = {}
    tables = set()
    for name, raw in pending.items():
        require(hashlib.sha256(raw).hexdigest() == target[name], "Tracked migration checksum differs")
        table, statement = approved_add_column(raw, name)
        statements[name] = statement
        tables.add(table)
    locked_tables = ", ".join(f"ONLY public.{table}" for table in sorted(tables))
    table_names = ", ".join(f"'{table[1:-1]}'" for table in sorted(tables))
    # Prisma 6.19 uses advisory key 72707369 for its PostgreSQL migration lock.
    # The transaction-scoped lock conflicts with Prisma's session-scoped lock.
    query = [f"""
      BEGIN ISOLATION LEVEL READ COMMITTED;
      SET LOCAL search_path = pg_catalog;
      SET LOCAL synchronous_commit = on;
      SELECT pg_advisory_xact_lock(72707369);
      LOCK TABLE {LEDGER} IN EXCLUSIVE MODE;
      LOCK TABLE {locked_tables} IN ACCESS EXCLUSIVE MODE;
      DO $bitovp_main$
      BEGIN
        IF {len(tables)} <> (
          SELECT count(*) FROM pg_class AS relation
          JOIN pg_namespace AS ns ON ns.oid = relation.relnamespace
          WHERE ns.nspname = 'public' AND relation.relname IN ({table_names})
            AND relation.relkind = 'r'
            AND relation.relowner = (SELECT relowner FROM pg_class WHERE oid = '{LEDGER}'::regclass)
            AND NOT EXISTS (
              SELECT 1 FROM pg_inherits WHERE inhrelid = relation.oid OR inhparent = relation.oid
            )
        ) THEN
          RAISE EXCEPTION 'Unexpected bitovp migration table ownership or inheritance';
        END IF;
      END
      $bitovp_main$;
      SELECT pg_get_userbyid(relowner) AS bitovp_migration_owner
      FROM pg_class AS ledger WHERE oid = '{LEDGER}'::regclass AND relkind = 'r' AND NOT relrowsecurity
        AND NOT EXISTS (SELECT 1 FROM pg_inherits WHERE inhrelid = ledger.oid OR inhparent = ledger.oid)
      \\gset
      SET LOCAL ROLE :"bitovp_migration_owner";
    """, ledger_assertion(applied)]
    for name, statement in statements.items():
        query.append(f"""
          SELECT greatest(clock_timestamp(), max(finished_at) + interval '1 microsecond')
            AS bitovp_migration_started FROM {LEDGER} WHERE {COMPLETED}
          \\gset
          {statement}
          INSERT INTO {LEDGER}
            (id, checksum, finished_at, migration_name, logs, rolled_back_at, started_at, applied_steps_count)
          VALUES ('{uuid.uuid4()}', '{target[name]}',
            greatest(clock_timestamp(), :'bitovp_migration_started'::timestamptz), '{name}', NULL, NULL,
            :'bitovp_migration_started'::timestamptz, 1);
        """)
    query.extend((ledger_assertion(target), "COMMIT;\n"))
    return "\n".join(query)


def local_database(value):
    try:
        url = urlsplit(value)
        return (url.scheme in {"postgresql", "postgres"} and url.hostname in {"127.0.0.1", "::1", "localhost"}
                and url.port in {None, 5432} and url.path == "/bitovp" and not url.fragment)
    except (TypeError, ValueError):
        return False


class Database:
    def command(self, command, database):
        return [
            "/usr/sbin/runuser", "--user", "postgres", "--", str(PG / command),
            "--no-password", "--host=/var/run/postgresql", "--port=5432", "--dbname=" + database,
        ]

    def sql(self, query, database="bitovp", *, write=False, timeout=18):
        options = "-c statement_timeout=10000 -c lock_timeout=3000"
        if not write:
            options += " -c default_transaction_read_only=on"
        return checked(
            [*self.command("psql", database), "-X", "-Atq", "--set=ON_ERROR_STOP=1"],
            label="PostgreSQL migration check", timeout=timeout,
            input_bytes=query.encode(), env=PG_ENV | {"PGOPTIONS": options},
        ).decode()

    def ledger(self, database="bitovp"):
        result = json.loads(self.sql(f"SELECT {LEDGER_PROJECTION} FROM {LEDGER};", database))
        require(not result["failed"] and isinstance(result["applied"], dict)
                and result["count"] == len(result["applied"]), "PostgreSQL migration ledger is unresolved")
        return result["applied"]

    def quiet(self):
        sessions = self.sql("""
            SELECT count(*) FROM pg_catalog.pg_stat_activity
            WHERE datname = current_database() AND usename = 'bitovp_runtime'
              AND backend_type = 'client backend' AND pid <> pg_backend_pid();
        """)
        if int(sessions) != 0:
            raise DeploymentDeferred("Production runtime still has database connections")

    def drop_restore(self, name, receipt):
        require(re.fullmatch(r"bitovp_main_restore_[0-9a-f]{16}", name), "Unexpected backup restore database")
        current = self.sql(
            "SELECT json_build_object('receipt',shobj_description(oid,'pg_database'),"
            "'sealed', NOT datallowconn AND pg_get_userbyid(datdba)='postgres' AND NOT datistemplate) "
            f"FROM pg_database WHERE datname='{name}';", "postgres",
        )
        if current:
            identity = json.loads(current)
            # CREATE DATABASE cannot share the transaction that tags its
            # intent. The generated name and sealed cluster-owned DB identify
            # that earlier stage without reopening it.
            require(identity["receipt"] == receipt or (identity["receipt"] is None and identity["sealed"] is True),
                    "Refusing to drop an unrecognized backup restore database")
            self.sql(f'DROP DATABASE "{name}";', "postgres", write=True)

    def backup(self, backup, name, receipt, applied, target, pending):
        fd, temporary = tempfile.mkstemp(prefix=".database-", dir=backup.parent)
        try:
            with os.fdopen(fd, "wb") as stream:
                checked([*self.command("pg_dump", "bitovp"), "--format=custom"], stdout=stream,
                        label="PostgreSQL backup", timeout=600)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, backup)
            fsync_dir(backup.parent)
        finally:
            Path(temporary).unlink(missing_ok=True)
        self.sql(f'CREATE DATABASE "{name}" TEMPLATE template0 ALLOW_CONNECTIONS false;', "postgres", write=True)
        self.sql(f"""
            COMMENT ON DATABASE "{name}" IS '{receipt}';
            REVOKE CONNECT ON DATABASE "{name}" FROM PUBLIC;
            ALTER DATABASE "{name}" ALLOW_CONNECTIONS true;
        """, "postgres", write=True)
        try:
            with backup.open("rb") as stream:
                checked([*self.command("pg_restore", name), "--exit-on-error", "--single-transaction",
                         "--no-owner", "--no-privileges"], label="Isolated PostgreSQL restore",
                        stdin=stream, timeout=600)
            require(self.ledger(name) == applied, "Restored migration ledger differs from source")
            self.migrate(applied, target, pending, database=name)
            require(self.ledger(name) == target, "Rehearsed migration ledger differs from target")
            return digest(backup)
        finally:
            self.drop_restore(name, receipt)

    def migrate(self, applied, target, pending, *, database="bitovp"):
        self.sql(migration_transaction(applied, target, pending), database, write=True, timeout=240)


def unit_name(role):
    return f"bitovp-{role}.service"


def systemctl(*args, timeout=SYSTEMCTL_TIMEOUT, renew=None):
    return checked(["/usr/bin/systemctl", *args], label="systemd " + args[0], timeout=timeout, renew=renew)


def unit_bus_path(role):
    unit = json.loads(checked(
        [*BUSCTL, "call", SYSTEMD_BUS, "/org/freedesktop/systemd1", SYSTEMD_BUS + ".Manager",
         "GetUnit", "s", unit_name(role)],
        label=f"systemd {role} unit lookup", timeout=6,
    ))
    path, = unit["data"]
    require(unit["type"] == "o" and isinstance(path, str)
            and path.startswith("/org/freedesktop/systemd1/unit/"), "Unexpected systemd unit path")
    return path


def unit_properties(role, path, interface, names, signatures):
    output = checked(
        [*BUSCTL, "get-property", SYSTEMD_BUS, path, f"{SYSTEMD_BUS}.{interface}", *names],
        label=f"systemd {role} {interface} properties", timeout=6,
    )
    replies = [json.loads(line) for line in output.splitlines()]
    require(tuple(reply["type"] for reply in replies) == signatures, "Unexpected systemd property types")
    return tuple(reply["data"] for reply in replies)


def unit_stop_timeout(role):
    # D-Bus returns integer microseconds, including the infinity sentinel.
    try:
        microseconds, = unit_properties(role, unit_bus_path(role), "Service", ("TimeoutStopUSec",), ("t",))
        require(type(microseconds) is int and microseconds > 0, "Unexpected systemd stop timeout")
    except (OSError, RuntimeError, TypeError, ValueError, KeyError):
        raise DeploymentDeferred(f"Cannot read native {role} stop timeout from systemd") from None
    # Stop and final cleanup each have TERM and KILL phases. Each can use
    # the configured timeout, even on native units without stop hooks.
    signal_wait_seconds = (4 * microseconds + 999_999) // 1_000_000
    timeout = max(SYSTEMCTL_TIMEOUT, signal_wait_seconds + STOP_COMMAND_MARGIN)
    if timeout > MAX_STOP_WAIT_SECONDS:
        raise DeploymentDeferred(f"Native {role} stop timeout exceeds the {MAX_STOP_WAIT_SECONDS}s deployment stop limit")
    return timeout


def startup_source_change(source, optional):
    changed = 0
    try:
        info = source.lstat()
        changed = info.st_ctime_ns
        if stat.S_ISLNK(info.st_mode):
            changed = max(changed, source.stat().st_ctime_ns)
        return changed
    except FileNotFoundError as error:
        if not optional:
            raise
        # A missing optional file may have been removed since startup.
        for directory in source.resolve(strict=False).parents:
            try:
                return max(changed, directory.stat().st_ctime_ns)
            except FileNotFoundError:
                continue
        raise error


def require_fresh_unit_sources(role):
    try:
        unit = unit_bus_path(role)
        fragment, drop_ins = unit_properties(
            role, unit, "Unit", ("FragmentPath", "DropInPaths"), ("s", "as"),
        )
        started, environment_files = unit_properties(
            role, unit, "Service", ("ExecMainStartTimestamp", "EnvironmentFiles"), ("t", "a(sb)"),
        )
        require(type(started) is int and started > 0, "Unexpected systemd process start time")
        require(isinstance(drop_ins, list) and isinstance(environment_files, list), "Unexpected systemd file list")
        sources = [(name, False) for name in (fragment, *drop_ins)]
        for name, optional in environment_files:
            require(isinstance(name, str) and name.startswith("/") and type(optional) is bool,
                    "Unexpected systemd EnvironmentFile")
            sources.extend((match, optional) for match in glob(name) or [name])
            if has_magic(name):
                # A surviving match cannot show that another file was removed.
                # Check the directories that participate in the expansion too.
                for parent in Path(name).parents:
                    pattern = str(parent)
                    sources.extend((match, False) for match in glob(pattern) if Path(match).is_dir())
                    if not has_magic(pattern):
                        break
        require(all(isinstance(name, str) and name.startswith("/") for name, _ in sources),
                "Unexpected systemd startup path")
    except (OSError, RuntimeError, TypeError, ValueError, KeyError):
        raise DeploymentDeferred(f"Cannot read native {role} startup configuration from systemd") from None

    for name, optional in sources:
        source = Path(name)
        try:
            changed = startup_source_change(source, optional)
        except OSError as error:
            raise DeploymentDeferred(f"Cannot inspect native {role} startup source {source}") from error
        # ctime changes even if an edit preserves the original mtime.
        if changed // 1000 > started:
            raise DeploymentDeferred(
                f"Native {role} startup source {source} changed since the service started. "
                "Load the current configuration in a maintenance window before deploying."
            )


def unit_view(role):
    fields = systemctl("show", "--property=" + ",".join(PROPERTIES), unit_name(role)).decode()
    view = dict(line.split("=", 1) for line in fields.splitlines())
    require(view.keys() == set(PROPERTIES) and view["User"] == view["Group"] == "bitovp"
            and view["KillMode"] in {"mixed", "control-group"}, "Unexpected native service configuration")
    return view


def unit_root(role, view):
    directory = Path(view["WorkingDirectory"])
    root = directory.parent.parent
    source_revision(root)
    require(directory == root / "apps" / role, "Unexpected native working directory")
    return root


def process_environment(role, view, root, commit):
    require(view["ActiveState"] == "active" and view["SubState"] == "running"
            and view["NeedDaemonReload"] == "no" and int(view["MainPID"]) > 1,
            f"Native {role} is not running")
    process = Path("/proc") / view["MainPID"]
    require((process / "cwd").resolve(strict=True) == root / "apps" / role,
            f"Native {role} process directory mismatch")
    environment = dict(
        record.split("=", 1)
        for record in (process / "environ").read_bytes().decode().split("\0") if record
    )
    require(environment.get("BITOVP_COMMIT") == commit, f"Native {role} process revision mismatch")
    return environment


def runtime_definitions(root, name):
    """Every value that a NAME=value line in the runtime file of a release gives a name."""
    link = root / ".env"
    if not os.path.lexists(link):
        return []
    require(link.is_symlink() and link.readlink() == RUNTIME_CONFIG, "Unexpected native runtime environment link")
    # The services read this file as their own account. Its owner must not be
    # able to point this process at another file or keep it waiting.
    try:
        fd = os.open(RUNTIME_CONFIG, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        raise RuntimeError("Unexpected native runtime environment file") from None
    try:
        require(stat.S_ISREG(os.fstat(fd).st_mode), "Unexpected native runtime environment file")
        with os.fdopen(fd, "rb", closefd=False) as stream:
            content = stream.read(RUNTIME_LIMIT + 1)
    finally:
        os.close(fd)
    require(len(content) <= RUNTIME_LIMIT, "Unexpected native runtime environment file")
    try:
        text = content.decode()
    except ValueError:
        raise RuntimeError("Unexpected native runtime environment file") from None
    values = []
    for line in text.splitlines():
        key, separator, value = line.partition("=")
        # Only accept the plain assignments verified against Node's loader.
        if separator and key.strip() == name:
            values.append(value.strip())
    return values


def runtime_setting(environment, root, name):
    """A setting as a service started now from this release would resolve it.

    Web and Worker load <release>/.env themselves when they start and keep
    whatever systemd already gave them, so a value from that file never shows
    in /proc/<pid>/environ. The file is read as it is now: a running service
    that started before its last change still holds the earlier value.
    """
    if name in environment:
        return environment[name]
    values = runtime_definitions(root, name)
    if not values:
        return None
    value = values[0]
    if len(value) > 1 and value[0] in "\"'" and value[-1] == value[0]:
        value = value[1:-1]
    # Readers of this format differ on quotes, escapes and comments, so take
    # only one plain value. Other lines can still change what Node's reader
    # makes of this one. A cutover checks that with loaded_settings().
    require(len(values) == 1 and RUNTIME_VALUE.fullmatch(value),
            f"Native runtime setting {name} is not a single plain value")
    return value


def loaded_settings(root, user, names):
    """What Node's own reader gives a service that starts from this release without these names."""
    output = checked([NODE, "-e", RUNTIME_PROBE, str(root / ".env"), *names], user=user, cwd=root,
                     env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}, label="Native runtime settings")
    try:
        values = json.loads(output)
    except ValueError:
        values = None
    require(isinstance(values, list) and len(values) == len(names)
            and all(value is None or isinstance(value, str) for value in values),
            "Native runtime settings were not readable")
    return dict(zip(names, values))


def settings_digest(environment):
    payload = {name: value for name, value in environment.items() if name not in ENV_METADATA}
    return hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()


def queue_file_predates_start(role, root):
    # Node loads .env after exec. A matching value today does not establish
    # what a running unit read if the file changed and was later restored.
    started, = unit_properties(role, unit_bus_path(role), "Service", ("ExecMainStartTimestamp",), ("t",))
    require(type(started) is int and started > 0, "Unexpected systemd process start time")
    return startup_source_change(root / ".env", False) < started * 1000


def file_queue(root, user):
    url = runtime_setting({}, root, "REDIS_URL")
    if not url or loaded_settings(root, user, ["REDIS_URL"])["REDIS_URL"] != url:
        raise RollbackPending("Cannot verify the production queue from the runtime file")
    return url


def legacy_file_source(role, environment, url, web_port, recorded):
    # Reconstruct only the supported per-role differences. A candidate
    # qualifies solely by matching the stopped unit's full settings hash.
    shared = {key: value for key, value in environment.items() if key != "REDIS_URL"}
    variants = [shared]
    if role == "web":
        variants.append(shared | {"PORT": str(web_port)})
    elif shared.get("PORT") == str(web_port):
        variants.append({key: value for key, value in shared.items() if key != "PORT"})
    for variant in variants:
        if settings_digest(variant) == recorded:
            return True
        if settings_digest(variant | {"REDIS_URL": url}) == recorded:
            return False
    raise RollbackPending(f"Cannot verify the production queue for stopped {role} from the previous journal")


def bound_queue(transaction, roots, views, user, fallback=None, *, web_port=3100):
    # Live units take precedence even during immediate rollback. Never drain
    # the preflight endpoint on behalf of a candidate using a different one.
    # A same-revision health check has no journal. Still require live
    # agreement, including the file that each release actually loads.
    expected = transaction.get("redisDigest") if transaction is not None else None
    legacy = transaction is not None and (expected is None or transaction.get("redisFileRoles") is None)
    urls = set()
    environments = {}
    file_roles = []
    for role, root in roots.items():
        if views[role]["ActiveState"] != "active":
            if views[role]["MainPID"] != "0":
                raise RollbackPending(f"Cannot verify the production queue while {role} is transitioning")
            continue
        environment = process_environment(role, views[role], root, source_revision(root))
        if legacy and settings_digest(environment) != transaction["settings"].get(role):
            raise RollbackPending("Cannot verify the production queue from the previous journal")
        environments[role] = environment
        if "REDIS_URL" in environment:
            urls.add(environment["REDIS_URL"])
        else:
            file_roles.append(role)
    if legacy and not environments:
        raise RollbackPending("Cannot verify the production queue without a running unit")
    for root in {roots[role] for role in file_roles}:
        urls.add(file_queue(root, user))
    for role in file_roles:
        if not queue_file_predates_start(role, roots[role]):
            raise RollbackPending(f"Cannot verify the production queue since {role} started")
    if not urls and expected is not None:
        # Between restarts only the original, digest-bound endpoint is valid.
        for root in set(roots.values()):
            urls.add(fallback if fallback is not None else runtime_setting({}, root, "REDIS_URL"))
    if len(urls) != 1:
        raise RollbackPending("Cannot verify the production queue for cutover")
    url = urls.pop()
    if not url or (expected is not None and hashlib.sha256(url.encode()).hexdigest() != expected):
        raise RollbackPending("Cannot verify the production queue for cutover")
    if legacy and len(environments) == 1:
        peer, = set(ROLES) - environments.keys()
        survivor, = environments.values()
        if legacy_file_source(peer, survivor, url, web_port, transaction["settings"].get(peer)):
            if file_queue(roots[peer], user) != url:
                raise RollbackPending(f"Cannot verify the production queue for stopped {peer}")
            file_roles.append(peer)
    # A file value alone cannot prove the pre-cutover queue.
    if legacy and expected is None and len(file_roles) == len(ROLES):
        raise RollbackPending("Cannot verify the production queue from the previous journal")
    return url, file_roles


def require_inactive(role, former):
    view = unit_view(role)
    require(view["ActiveState"] in {"inactive", "failed"} and view["MainPID"] == "0",
            f"Native {role} did not stop")
    cgroup = former["ControlGroup"]
    expected = f"/system.slice/{unit_name(role)}"
    require(cgroup in {"", expected}, f"Unknown native {role} cgroup")
    events = CGROUP_ROOT / expected.lstrip("/") / "cgroup.events"
    if events.exists():
        require("populated 0" in events.read_text().splitlines(), f"Native {role} cgroup remains populated")
    return view


def worker_ready(view, queues):
    invocation = view["InvocationID"]
    require(re.fullmatch(r"[a-f0-9]{32}", invocation), "Missing worker invocation identity")
    output = checked(
        ["/usr/bin/journalctl", "-q", "--no-pager", "-o", "cat", "-u", unit_name("worker"),
         f"_SYSTEMD_INVOCATION_ID={invocation}"],
        label="Worker queue readiness", timeout=12,
    )
    ready = set(re.findall(rb'^\[worker:([^\]]+)\] listening on "([^"]+)"', output, re.M))
    return ready == {(key.encode(), name.encode()) for key, name in queues.items()}


def worker_queue_connections(root, commit, view):
    queues = workload.queue_vocabulary(root)
    if not worker_ready(view, queues):
        return False
    redis_url = runtime_setting(process_environment("worker", view, root, commit), root, "REDIS_URL")
    pids = probes.worker_unit_pids(int(view["MainPID"]), view["ControlGroup"])
    return probes.live_worker_redis(pids, redis_url, frozenset(queues.values()))


def wait_for(check, reason, seconds=45):
    until = time.monotonic() + seconds
    last_error = None
    while time.monotonic() < until:
        try:
            if check():
                return
        except (OSError, RuntimeError) as error:
            last_error = error
        time.sleep(0.5)
    raise RuntimeError(reason) from last_error


def cache_path(root):
    return root / "apps/web/.next/cache"


def candidate_engine(root):
    directory = root / "packages/db/generated/client"
    engines = [entry for entry in directory.iterdir() if ENGINE.fullmatch(entry.name)]
    require(len(engines) == 1, "Expected one native Prisma engine")
    read_root_file(engines[0])
    return engines[0]


def prepare_runtime(root, user):
    read_root_file(root / "scripts/start-native-service.sh")
    safe_directory(cache_path(root).parent)
    cache = cache_path(root)
    if not os.path.lexists(cache):
        cache.mkdir(mode=0o750)
    info = cache.lstat()
    require(stat.S_ISDIR(info.st_mode) and not info.st_mode & 0o022
            and (info.st_uid, info.st_gid) in {(0, 0), (user.pw_uid, user.pw_gid)},
            "Unexpected native Web cache ownership")
    if info.st_uid == 0:
        require(not list(cache.iterdir()), "Refusing to reuse an unowned native Web cache")
        os.chown(cache, user.pw_uid, user.pw_gid)
        fsync_dir(cache.parent)
    env = root / ".env"
    if not os.path.lexists(env):
        env.symlink_to(RUNTIME_CONFIG)
        fsync_dir(root)
    require(env.is_symlink() and env.readlink() == RUNTIME_CONFIG, "Unexpected native runtime environment link")


class Application:
    def __init__(self, state, config):
        self.state = Path(state)
        safe_directory(self.state)
        require(stat.S_IMODE(self.state.stat().st_mode) == 0o700, "Deployment state must be private")
        self.journal = self.state / "application-cutover.json"
        self.config = config
        self.user = pwd.getpwnam("bitovp")
        self.db = Database()

    def health(self, commit, build, instance=None):
        port = self.config.get("web_port", 3100)
        host = self.config.get("web_host", "bitovp.stream")
        require(type(port) is int and 1 <= port <= 65535 and re.fullmatch(r"[A-Za-z0-9.-]+", host),
                "Invalid native Web origin")
        headers = {"Host": host}
        challenge = secrets.token_hex(16)
        if instance:
            headers["x-bitovp-runtime-probe"] = challenge
        connection = HTTPConnection("127.0.0.1", port, timeout=3)
        try:
            connection.request("GET", "/api/health", headers=headers)
            response = connection.getresponse()
            value = json.loads(response.read(8192))
            if response.status != 200 or value["status"] != "ok" or value["service"] != "bitovp-web":
                return False
            if commit == LEGACY_RELEASE and not instance:
                return "commit" not in value and "buildId" not in value
            return (value["commit"] == commit and value["buildId"] == build and
                    (not instance or response.getheader("x-bitovp-runtime-instance-proof") == f"{instance}:{challenge}"))
        except (OSError, HTTPException, ValueError, KeyError, TypeError):
            return False
        finally:
            connection.close()

    def legacy_asset(self, root):
        static = root / "apps/web/.next/static"
        asset = next((path for path in sorted(static.rglob("*.css")) if path.is_file()), None)
        if asset is None:
            asset = next((path for path in sorted(static.rglob("*.js")) if path.is_file()), None)
        require(asset is not None and asset.resolve(strict=True) == asset, "Missing protected native Web asset")
        expected = read_root_file(asset)
        connection = HTTPConnection("127.0.0.1", self.config.get("web_port", 3100), timeout=3)
        try:
            connection.request("GET", "/_next/static/" + quote(asset.relative_to(static).as_posix()),
                               headers={"Host": self.config.get("web_host", "bitovp.stream")})
            result = connection.getresponse()
            return result.status == 200 and result.read(len(expected) + 1) == expected
        except (OSError, HTTPException):
            return False
        finally:
            connection.close()

    def payload(self, root):
        output = checked(
            [NODE, str(root / "scripts/post-deploy-smoke.mjs"), "--native-payload-dir", str(root)],
            cwd=root, user=self.user, timeout=120, label="Native candidate payload",
        )
        value = json.loads(output)
        require(value["revision"] == source_revision(root) and set(value["payloads"]) == set(ROLES),
                "Native candidate payload identity mismatch")
        return value

    def process_proof(self, role, root, commit, settings=None, payload=None):
        view = unit_view(role)
        require(unit_root(role, view) == root, f"Native {role} unit release mismatch")
        environment = process_environment(role, view, root, commit)
        if settings is not None:
            require(settings_digest(environment) == settings, f"Native {role} environment changed")
        instance = None
        if payload:
            raw = (Path("/proc") / view["MainPID"] / "cmdline").read_bytes().decode().split("\0")
            started = [NATIVE_ID.fullmatch(value) for value in raw if value.startswith("--bitovp-native-payload=")]
            require(len(started) == 1 and started[0] and started[0][1] == commit
                    and started[0][2] == payload["payloads"][role]
                    and environment.get("PRISMA_QUERY_ENGINE_LIBRARY") == str(candidate_engine(root))
                    and started[0][4] == candidate_engine(root).name, f"Native {role} payload mismatch")
            instance = started[0][3]
        return view, instance

    def verify(self, root, settings=None, payload=None):
        commit = source_revision(root)
        build = read_root_file(root / "apps/web/.next/BUILD_ID").decode().strip()
        if payload:
            require(payload["webBuildId"] == build, "Native Web build ID mismatch")
        views = {
            role: self.process_proof(role, root, commit, settings[role] if settings else None, payload)
            for role in ROLES
        }
        require(worker_queue_connections(root, commit, views["worker"][0]),
                "Native Worker queues are not connected to Redis")
        require(self.health(commit, build, views["web"][1]), "Native Web origin health identity mismatch")
        if views["web"][1]:
            require(probes.public_instance(self.config.get("web_host", "bitovp.stream"),
                                           views["web"][1], self.config),
                    "Public HTTPS did not serve the candidate Web instance")
        if commit == LEGACY_RELEASE and not payload:
            require(self.legacy_asset(root), "Original native Web asset does not match the origin")
        require(all(unit_view(role) == views[role][0] for role in ROLES), "Native processes changed during verification")
        systemctl("is-active", "bitovp-tunnel.service")
        return True

    def verify_cutover(self, transaction, root, payload=None):
        views = {role: unit_view(role) for role in ROLES}
        settings = transaction["settings"] if transaction is not None else None
        if not self.verify(root, settings, payload):
            return False
        require(all(view["ActiveState"] == "active" for view in views.values()),
                "Native processes are not running")
        bound_queue(transaction, dict.fromkeys(ROLES, root), views, self.user)
        require(all(unit_view(role) == views[role] for role in ROLES), "Native processes changed during cutover")
        return True

    def overlay(self, role):
        directory = UNIT_DIRECTORY / (unit_name(role) + ".d")
        safe_directory(directory)
        return directory / OVERLAY

    def original_overlay(self, role):
        path = self.overlay(role)
        if not os.path.lexists(path):
            return None
        data = read_root_file(path)
        require(data.startswith(OVERLAY_MARKER.encode()), "Refusing to replace an unowned service overlay")
        return b64encode(data).decode()

    def choose_overlay(self, role, permit, new):
        path = self.overlay(role)
        previous = self.original_overlay(role)
        require(previous in permit, "Native service overlay changed during deployment")
        if previous != new:
            if new is None:
                path.unlink()
                fsync_dir(path.parent)
            else:
                atomic_write(path, b64decode(new, validate=True), mode=0o644)

    def desired_overlay(self, role, root, env, previous):
        body = OVERLAY_MARKER + (
            f"[Service]\nWorkingDirectory={root / 'apps' / role}\nEnvironmentFile={env}\n"
            f"ExecStart=\nExecStart=/bin/sh {root / 'scripts/start-native-service.sh'} {role} {NODE}\n"
        )
        if role == "web":
            # Part of the journalled overlay. A restart retains the original
            # activation time and a rollback restores the previous identity.
            require(SHA.fullmatch(previous), "Invalid predecessor revision")
            body += f"Environment=BITOVP_DEPLOYED_AT={int(time.time())} BITOVP_PREVIOUS_COMMIT={previous}\n"
            body += f"ReadWritePaths={cache_path(root)}\n"
        return b64encode(body.encode()).decode()

    def stop(self, role, former, timeout, renew_watch, renew_web=None):
        renewal_failure = None

        def renew():
            nonlocal renewal_failure
            # Once systemd has the stop job, continue waiting even if a
            # renewal fails. Keep trying to maintain each remaining fence.
            for check in (renew_watch, renew_web):
                if check is not None:
                    try:
                        check()
                    except Exception as error:
                        if renewal_failure is None:
                            renewal_failure = error

        try:
            systemctl("stop", unit_name(role), timeout=timeout, renew=renew)
        except (OSError, RuntimeError) as stop_failure:
            # The command deadline applies to the client. systemd may still
            # be stopping the unit, so prove it has no remaining processes.
            require_inactive(role, former)
            if renewal_failure is not None:
                print(f"Admission renewal failed during the {role} stop: {renewal_failure}", flush=True)
            return stop_failure
        require_inactive(role, former)
        return renewal_failure

    def start(self, role):
        view = unit_view(role)
        if view["ActiveState"] == "failed":
            systemctl("reset-failed", unit_name(role))
        if view["ActiveState"] != "active":
            systemctl("start", unit_name(role))

    def start_for_cutover(self, role, root, transaction):
        view = unit_view(role)
        require(unit_root(role, view) == root, f"Native {role} changed before restart")
        if view["ActiveState"] == "active":
            return
        file_roles = transaction["redisFileRoles"]
        if role == "web":
            # A successful check before stopping the old Worker cannot authorize
            # reopening admission on a different Worker or queue.
            worker = unit_view("worker")
            require(unit_root("worker", worker) == root, "Native worker release differs before Web admission")
            commit = source_revision(root)
            wait_for(lambda: worker_queue_connections(root, commit, worker),
                     "Native Worker queue connections did not start")
            url, _ = bound_queue(transaction, {"worker": root}, {"worker": worker}, self.user)
            if role in file_roles and file_queue(root, self.user) != url:
                raise RollbackPending("Cannot verify the production queue before starting Web")
            if unit_view("worker") != worker or unit_view("web") != view:
                raise RollbackPending("Native service changed before opening Web admission")
        elif role in file_roles:
            if hashlib.sha256(file_queue(root, self.user).encode()).hexdigest() != transaction["redisDigest"]:
                raise RollbackPending("Cannot verify the production queue before starting Worker")
        self.start(role)

    def save(self, transaction):
        atomic_json(self.journal, transaction)

    def clear(self):
        self.journal.unlink()
        fsync_dir(self.state)

    def release_state(self, root, commit):
        current = {"path": str(root), "commit": commit}
        history = self.state / APP_RELEASE
        if os.path.lexists(history):
            existing = json.loads(read_root_file(history))
            require(isinstance(existing, dict) and existing.keys() == {"schema", "current", "predecessor"}
                    and existing["schema"] == 1, "Invalid native application release record")
            if existing["current"] == current:
                return existing
        return {"schema": 1, "current": current, "predecessor": None}

    def publish_release_state(self, record):
        current = record["current"]
        require(source_revision(Path(current["path"])) == current["commit"],
                "Native application release record does not match its source")
        history = self.state / APP_RELEASE
        if not os.path.lexists(history) or json.loads(read_root_file(history)) != record:
            atomic_json(history, record)

    def stop_admission(self, root, applied, redis_url, *, paired_release, views, roles=ROLES, recovery=None):
        expected = views.copy()
        roots = {role: unit_root(role, view) for role, view in views.items()}

        def drain():
            if recovery is not None:
                # A prior attempt may already have restored one overlay. Both
                # services still share the queue until admission is closed.
                for name in ROLES:
                    if unit_view(name) != expected[name]:
                        raise DeploymentDeferred(f"Native {name} changed before queue verification")
                bound_queue(recovery, roots, expected, self.user, redis_url)
            workload.check(root, applied, self.config, self.db.sql, redis_url, paired_release=paired_release)

        def verify_web_stopped():
            if require_inactive("web", expected["web"]) != expected["web"]:
                raise RollbackPending("Native web changed while admission was closed")

        drain()
        stop_timeouts = {role: unit_stop_timeout(role) for role in roles}
        web_fence = nullcontext((None, None))
        if "web" in roles:
            cgroup = views["web"]["ControlGroup"]
            # Only a failed candidate Web may use the retirement fence.
            retiring = recovery is not None and roots["web"] == root
            web_fence = web_admission.retire(cgroup) if retiring else web_admission.hold(cgroup)
        with (web_fence as (verify_web, renew_web),
              watch_admission.hold(self.db.command("psql", "bitovp")) as verify):
            for role in roles:
                drain()
                verify()
                if role == "web":
                    verify_web()
                    if unit_view("worker") != expected["worker"]:
                        raise DeploymentDeferred("Native worker changed after queue verification")
                else:
                    verify_web_stopped()
                former = unit_view(role)
                if former != views[role]:
                    raise DeploymentDeferred(f"Native {role} changed after queue verification")
                stop_failure = self.stop(role, former, stop_timeouts[role], verify,
                                         renew_web if role == "web" or recovery is not None else None)
                if role == "web":
                    expected["web"] = require_inactive("web", former)
                else:
                    verify_web_stopped()
                if recovery is not None and role == roles[-1]:
                    # Nothing of the candidate is running any more. The previous
                    # release has to start whatever the fences report from here.
                    if stop_failure is not None:
                        print(f"The last candidate unit stopped after an error: {stop_failure}", flush=True)
                    return
                if stop_failure is not None:
                    raise stop_failure
                verify()
        if roles == ROLES:
            self.db.quiet()
            workload.check(root, applied, self.config, self.db.sql, redis_url, paired_release=paired_release)

    def restore(self, transaction, redis_url=None):
        root = Path(transaction["before"])
        candidate = Path(transaction["candidate"])
        source_revision(root)
        source_revision(candidate)
        if transaction.get("restore"):
            self.db.drop_restore(*transaction["restore"])
        applied = self.db.ledger()
        require(compatible_ledger(transaction["beforeLedger"], transaction["targetLedger"], applied),
                "Interrupted migration needs database recovery before restarting bitovp")
        views = {role: unit_view(role) for role in ROLES}
        inactive = set()
        roots = {role: unit_root(role, view) for role, view in views.items()}
        for role, view in views.items():
            installed = roots[role]
            require(installed in {root, candidate}, "Native service was changed outside the updater")
            if view["ActiveState"] in {"inactive", "failed"} and view["MainPID"] == "0":
                require_inactive(role, view)
                inactive.add(role)
        # A reboot can start the original Web with the candidate Worker.
        # Stop that Web first even though its overlay already points back.
        close_web = candidate in roots.values() or "worker" in inactive
        roles = tuple(role for role in ROLES if role not in inactive
                      and (roots[role] == candidate or (role == "web" and close_web)))
        if transaction.get("redisDigest") is None or transaction.get("redisFileRoles") is None:
            redis_url, files = bound_queue(transaction, roots, views, self.user,
                                           web_port=self.config.get("web_port", 3100))
            # Persist both sources before stopping the last witness. A retry
            # must recheck all file-backed starts, including Worker-first.
            transaction["redisDigest"] = hashlib.sha256(redis_url.encode()).hexdigest()
            transaction["redisFileRoles"] = files
            self.save(transaction)
        if roles:
            redis_url, _ = bound_queue(transaction, roots, views, self.user, redis_url)
            try:
                self.stop_admission(candidate, applied, redis_url, paired_release=root,
                                    views=views, roles=roles, recovery=transaction)
            except DeploymentDeferred as error:
                # Never reopen a mixed release or start a Web that was down.
                if ("web" in roles and roots["web"] == roots["worker"]
                        and unit_view("worker")["ActiveState"] == "active"):
                    self.start_for_cutover("web", roots["web"], transaction)
                # The updater reports a deferral as a cutover that has not begun.
                # This one leaves a candidate that did not pass verification.
                raise RollbackPending(f"Unverified candidate {candidate.name} is still installed: {error}") from error
        for role in ROLES:
            self.choose_overlay(role, {transaction["original"][role], transaction["desired"][role]},
                                transaction["original"][role])
        systemctl("daemon-reload")
        for role in reversed(ROLES):
            if "web" in roles or "web" in inactive:
                require_inactive("web", views["web"])
            self.start_for_cutover(role, root, transaction)
        wait_for(lambda: self.verify_cutover(transaction, root), "Original native release failed to recover")
        baseline = transaction.get("beforeRelease") or self.release_state(root, source_revision(root))
        self.publish_release_state(baseline)
        self.clear()

    def recover(self):
        if os.path.lexists(self.journal):
            transaction = json.loads(read_root_file(self.journal))
            if transaction.get("verified") is True:
                candidate = Path(transaction["candidate"])
                try:
                    payload = self.payload(candidate)
                    verified = (self.db.ledger() == transaction["targetLedger"]
                                and self.verify_cutover(transaction, candidate, payload))
                except (OSError, RuntimeError, ValueError):
                    verified = False
                if verified:
                    record = transaction.get("candidateRelease") or self.release_state(
                        candidate, source_revision(candidate),
                    )
                    self.publish_release_state(record)
                    self.clear()
                    return
            self.restore(transaction)

    def activate(self, root, commit, update_monitor):
        self.recover()
        require(root.name == "main-" + commit and source_revision(root) == commit, "Candidate source mismatch")
        views = {role: unit_view(role) for role in ROLES}
        baseline = unit_root("web", views["web"])
        require(unit_root("worker", views["worker"]) == baseline, "Native Web and Worker run different releases")
        before_commit = source_revision(baseline)
        before = {name: digest(path) for name, path in migration_files(baseline).items()}
        applied = self.db.ledger()
        target_paths = migration_files(root)
        target, pending = migration_plan(before, target_paths, applied)
        payload = self.payload(root)
        if before_commit == commit:
            require(baseline == root and target == applied, "Installed candidate has unresolved identity")
            require(self.verify_cutover(None, root, payload), "Installed native release is not verified")
            self.publish_release_state(self.release_state(root, commit))
            update_monitor()
            return
        if pending and self.config.get("upgrade_db") is not True:
            raise DeploymentDeferred("A pending migration requires upgrade_db to be enabled")
        for role in ROLES:
            require_fresh_unit_sources(role)
        workload.queue_vocabulary(root)
        environment = {role: process_environment(role, views[role], baseline, before_commit) for role in ROLES}
        redis_url = runtime_setting(environment["worker"], baseline, "REDIS_URL")
        require(redis_url, "Native Worker has no REDIS_URL in its unit or runtime file")
        require(runtime_setting(environment["web"], baseline, "REDIS_URL") == redis_url,
                "Native services disagree on the production queue")
        require(all(local_database(runtime_setting(value, baseline, "DATABASE_URL") or "")
                    for value in environment.values()), "Unknown runtime database destination")
        # Node's reader carries state from one line of the runtime file to the
        # next. Both releases start with it, so ask it what a start would load.
        names = [name for name in RUNTIME_NAMES if not all(name in value for value in environment.values())]
        if names:
            loaded = loaded_settings(baseline, self.user, names)
            changed = [name for name in names if loaded[name] != runtime_setting({}, baseline, name)]
            require(not changed, "Native runtime file would load another " + " and ".join(changed))
        for role in ROLES:
            if "REDIS_URL" not in environment[role] and not queue_file_predates_start(role, baseline):
                raise DeploymentDeferred(f"Native runtime file changed since {role} started")
        before_release = self.release_state(baseline, before_commit)
        if before_release["predecessor"] is None:
            previous_payload = None if before_commit == LEGACY_RELEASE else self.payload(baseline)
            require(self.verify(baseline, payload=previous_payload), "Native predecessor is not verified")
        else:
            # History identifies the release, not the current Worker invocation.
            require(worker_queue_connections(baseline, before_commit, views["worker"]),
                    "Native Worker queues are not connected to Redis")
        candidate_release = {
            "schema": 1, "current": {"path": str(root), "commit": commit},
            "predecessor": before_release["current"],
        }
        require(all(unit_view(role) == views[role] for role in ROLES), "Native service changed before activation")
        workload.check(baseline, applied, self.config, self.db.sql, redis_url, paired_release=root)
        prepare_runtime(root, self.user)
        engine = candidate_engine(root)
        env = self.state / f"release-{commit}.env"
        identity = f"BITOVP_COMMIT={commit}\nPRISMA_QUERY_ENGINE_LIBRARY={engine}\n".encode()
        if os.path.lexists(env):
            require(read_root_file(env) == identity, "Candidate environment identity changed")
        else:
            atomic_write(env, identity)
        for role, view in views.items():
            require(all(Path(path).name < OVERLAY or Path(path) == self.overlay(role)
                        for path in view["DropInPaths"].split()), "Higher-precedence service overlay exists")
        transaction = {
            "candidate": str(root), "before": str(baseline), "beforeLedger": before, "targetLedger": target,
            "beforeRelease": before_release, "candidateRelease": candidate_release,
            "settings": {role: settings_digest(environment[role]) for role in ROLES},
            "redisDigest": hashlib.sha256(redis_url.encode()).hexdigest(),
            "redisFileRoles": [role for role in ROLES if "REDIS_URL" not in environment[role]],
            "original": {role: self.original_overlay(role) for role in ROLES},
            "desired": {role: self.desired_overlay(role, root, env, before_commit) for role in ROLES},
        }
        self.save(transaction)
        try:
            self.stop_admission(baseline, applied, redis_url, paired_release=root, views=views)
            if pending:
                suffix = secrets.token_hex(8)
                backup = self.state / f"database-{commit}-{suffix}.dump"
                restore = (f"bitovp_main_restore_{suffix}", f"bitovp main {commit} {suffix}")
                transaction["restore"] = restore
                self.save(transaction)
                backup_digest = self.db.backup(backup, *restore, applied, target, pending)
                atomic_json(backup.with_suffix(".json"), {"commit": commit, "sha256": backup_digest,
                                                         "verifiedRestore": True, "beforeLedger": applied,
                                                         "rehearsedLedger": target})
                require(self.db.ledger() == applied and digest(backup) == backup_digest,
                        "Database changed after backup")
                self.db.quiet()
                self.db.migrate(applied, target, pending)
            require(self.db.ledger() == target, "Migrated database ledger differs from target")
            workload.check(baseline, target, self.config, self.db.sql, redis_url, paired_release=root)
            for role in ROLES:
                self.choose_overlay(role, {transaction["original"][role]}, transaction["desired"][role])
            systemctl("daemon-reload")
            for role in reversed(ROLES):
                self.start_for_cutover(role, root, transaction)
                wait_for(lambda: self.process_proof(role, root, commit, transaction["settings"][role], payload),
                         f"Native {role} payload did not start")
            wait_for(lambda: self.verify_cutover(transaction, root, payload), "Candidate native release failed health verification")
            transaction["verified"] = True
            self.save(transaction)
        except BaseException:
            self.restore(transaction, redis_url)
            raise
        self.publish_release_state(candidate_release)
        self.clear()
        # The Web may already have accepted work. An independent Grafana error
        # leaves the verified app serving, and the next pass retries Grafana.
        update_monitor()


def recover(state, config):
    Application(state, config).recover()


def activate(candidate, commit, state, config, update_monitor):
    Application(state, config).activate(Path(candidate), commit, update_monitor)
