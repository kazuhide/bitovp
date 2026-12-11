"""Deploy the current CI-qualified main on a native production host."""
import argparse
import fcntl
import hashlib
import json
import os
import pwd
import re
import shutil
import stat
import subprocess
import tarfile
import tempfile
import time
from pathlib import Path
from urllib.request import Request, urlopen

OPERATOR = Path(__file__).resolve().parent
CONFIG = Path("/etc/bitovp-main-deploy/config.json")
STATE = Path("/var/lib/bitovp-main-deploy")
PENDING_TRIGGER = Path("/var/lib/bitovp-main-deploy-inbox/pending")
BUILDS = Path("/var/lib/bitovp-main-build")
RELEASES = Path("/opt/bitovp/maintenance-releases")
BUILD_USER = "bitovp-main-build"
COMMIT = re.compile("[0-9a-f]{40}")
REPOSITORY = re.compile(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+")
GIT = "/usr/bin/git"
ACTIONS = 15368
RELEASE_MARKER = ".bitovp-main-release"
RETRY_SECONDS = 3600
ENV = {
    "PATH": "/usr/sbin:/usr/bin:/sbin:/bin",
    "LANG": "C.UTF-8",
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_CONFIG_GLOBAL": "/dev/null",
    "GIT_TERMINAL_PROMPT": "0",
}


def say(message):
    print(message, flush=True)


def command(*args, timeout=45):
    return subprocess.run(
        args, check=True, text=True, stdout=subprocess.PIPE,
        stdin=subprocess.DEVNULL, env=ENV, timeout=timeout,
    ).stdout.strip()


def config_read(path):
    for component in (path, *path.parents):
        info = component.lstat()
        if info.st_uid != 0 or info.st_mode & 0o022 or stat.S_ISLNK(info.st_mode):
            raise RuntimeError("Deployment configuration must be root-owned and protected")
    config = json.loads(path.read_text())
    if not isinstance(config, dict) or not REPOSITORY.fullmatch(config.get("repository", "")):
        raise RuntimeError("Expected a GitHub owner/repository in the deployment configuration")
    return config


def read_json(path):
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return None


def sync_directory(path):
    directory = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def write_json(path, value):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as file:
        temporary = Path(file.name)
        try:
            file.write(json.dumps(value) + "\n")
            file.flush()
            os.fsync(file.fileno())
            os.replace(temporary, path)
            sync_directory(path.parent)
        finally:
            temporary.unlink(missing_ok=True)


def github(repository, path):
    request = Request(
        f"https://api.github.com/repos/{repository}/{path}",
        headers={"Accept": "application/vnd.github+json", "User-Agent": "bitovp-main-deploy"},
    )
    with urlopen(request, timeout=20) as response:
        return json.load(response)


def required_checks(rules):
    kinds = {rule["type"] for rule in rules}
    if not {"pull_request", "non_fast_forward", "required_status_checks"} <= kinds:
        raise RuntimeError("GitHub main must enforce PR review, fast-forward history, and CI")
    required = {
        (check["context"], check.get("integration_id") or ACTIONS)
        for rule in rules if rule["type"] == "required_status_checks"
        for check in rule["parameters"]["required_status_checks"]
    }
    if not required:
        raise RuntimeError("GitHub main does not have any required CI checks")
    return required | {("upgrade-and-rollback", ACTIONS), ("upgrade-vod-drafts", ACTIONS)}


def pending_checks(commit, required, runs):
    latest = {}
    for run in runs:
        key = (run["name"], (run.get("app") or {}).get("id"))
        if run["head_sha"] != commit or key not in required:
            continue
        if key not in latest or run["id"] > latest[key]["id"]:
            latest[key] = run
    return sorted(
        name for name, app in required
        if latest.get((name, app), {}).get("status") != "completed"
        or latest[(name, app)]["conclusion"] != "success"
    )


def eligibility(repository, commit):
    required = required_checks(github(repository, "rules/branches/main"))
    ci = github(
        repository, f"actions/workflows/ci.yml/runs?branch=main&event=push&head_sha={commit}&per_page=1",
    )["workflow_runs"]
    if not ci or any((
        ci[0]["head_sha"] != commit, ci[0]["head_branch"] != "main",
        ci[0]["event"] != "push", ci[0]["status"] != "completed", ci[0]["conclusion"] != "success",
    )):
        return ["CI (main push)"]
    page = 1
    runs = []
    while True:
        checks = github(
            repository, f"commits/{commit}/check-runs?filter=latest&per_page=100&page={page}",
        )
        runs.extend(checks["check_runs"])
        pending = pending_checks(commit, required, runs)
        if not pending or len(runs) >= min(checks["total_count"], 1000) or not checks["check_runs"]:
            return pending
        page += 1


def upstream_commit(repository):
    remote = f"https://github.com/{repository}.git"
    result = command(GIT, "ls-remote", "--exit-code", remote, "refs/heads/main")
    match = re.fullmatch(r"([0-9a-f]{40})\trefs/heads/main", result)
    if not match:
        raise RuntimeError("Could not resolve GitHub main to a unique SHA")
    return match[1]


def release_path(commit):
    if not COMMIT.fullmatch(commit):
        raise ValueError("A full commit SHA is required")
    return RELEASES / f"main-{commit}"


def source_matches(source_archive, tree):
    with tarfile.open(source_archive, "r:") as archive:
        for member in archive:
            target = tree / member.name
            if member.isdir():
                continue
            if member.issym() and target.is_symlink() and os.readlink(target) == member.linkname:
                continue
            if member.isfile() and not target.is_symlink():
                with archive.extractfile(member) as source, target.open("rb") as staged:
                    if hashlib.file_digest(source, "sha256").digest() == hashlib.file_digest(staged, "sha256").digest():
                        continue
            raise RuntimeError(f"Native build changed tracked source: {member.name}")


def open_artifact(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        raise RuntimeError("Native builder did not leave a regular archive")
    return os.fdopen(fd, "rb")


def build(repository, commit, config):
    final = release_path(commit)
    if final.exists():
        if (final / RELEASE_MARKER).read_text().strip() != commit:
            raise RuntimeError("Existing candidate directory is not owned by the updater")
        return final, False
    repository_dir = STATE / "source.git"
    if not repository_dir.exists():
        command(GIT, "init", "--bare", repository_dir)
    git = (GIT, "--git-dir", repository_dir)
    command(*git, "fetch", "--no-tags", "--depth=1", f"https://github.com/{repository}.git", "refs/heads/main", timeout=120)
    if command(*git, "rev-parse", "FETCH_HEAD") != commit:
        return None, False
    with tempfile.TemporaryDirectory(prefix="stage-", dir=BUILDS) as tmp:
        stage = Path(tmp)
        stage.chmod(0o711)
        source = stage / "source.tar"
        command(*git, "archive", "--output", source, commit, timeout=120)
        source.chmod(0o644)
        writable = stage / "work"
        writable.mkdir(mode=0o700)
        builder = pwd.getpwnam(BUILD_USER)
        os.chown(writable, builder.pw_uid, builder.pw_gid)
        say(f"BUILD {commit}")
        args = [
            "/usr/bin/systemd-run", "--unit=bitovp-main-builder", "--quiet", "--wait", "--pipe", "--collect",
            "-p", f"User={BUILD_USER}", "-p", f"WorkingDirectory={writable}",
            "-p", "NoNewPrivileges=yes", "-p", "ProtectSystem=strict",
            "-p", "ProtectHome=yes", "-p", "PrivateTmp=yes",
            "-p", f"ReadWritePaths={writable} /var/cache/{BUILD_USER}",
            "-p", "CPUQuota=400%", "-p", "Nice=10", "-p", "MemoryMax=8G",
            "-p", "RuntimeMaxSec=35min", "-p", "KillMode=control-group",
            OPERATOR / "build.sh", source, commit, config.get("aisa_sdk", ""),
        ]
        subprocess.run(args, check=True, env=ENV, stdin=subprocess.DEVNULL, timeout=2220)
        with tempfile.TemporaryDirectory(prefix=".main-install-", dir=RELEASES) as install:
            tree = Path(install)
            with open_artifact(writable / "runtime.tar") as artifact, tarfile.open(fileobj=artifact, mode="r:") as archive:
                archive.extractall(tree, filter="data")
            source_matches(source, tree)
            if (tree / "SOURCE_REVISION").read_text().strip() != commit:
                raise RuntimeError("Native candidate source revision differs from main")
            if not (tree / "apps/web/.next/BUILD_ID").read_text().strip():
                raise RuntimeError("Native candidate has no web build ID")
            marker = tree / RELEASE_MARKER
            with marker.open("x") as file:
                file.write(f"{commit}\n")
            tree.chmod(0o755)
            command("/usr/bin/sync", "-f", tree, timeout=180)
            tree.rename(final)
            sync_directory(RELEASES)
    return final, True


def active_releases():
    return {
        Path(command("/usr/bin/systemctl", "show", f"bitovp-{role}.service", "-p", "WorkingDirectory", "--value")).parent.parent
        for role in ("web", "worker")
    }


def protected_releases():
    protected = active_releases()
    receipt = read_json(STATE / "app-release.json")
    if receipt:
        if receipt.get("schema") != 1:
            raise RuntimeError("Unrecognized verified application receipt")
        for role in ("current", "predecessor"):
            release = receipt[role]
            if release:
                protected.add(Path(release["path"]))
    return protected


def cleanup_releases():
    owned = []
    for path in RELEASES.glob("main-*"):
        commit = path.name[5:]
        if COMMIT.fullmatch(commit) and path.is_dir() and not path.is_symlink():
            if (path / RELEASE_MARKER).is_file() and (path / RELEASE_MARKER).read_text().strip() == commit:
                owned.append(path)
    retained = protected_releases()
    for path in sorted(owned, key=lambda path: path.stat().st_mtime_ns, reverse=True)[3:]:
        if path not in retained:
            shutil.rmtree(path)


def recover_grafana(config, recover_monitor):
    history = STATE / "grafana-target.json"
    previous = read_json(history)
    current = config.get("grafana") or None
    if previous and previous != current:
        recover_monitor({"grafana": previous})
    recover_monitor(config)
    if current != previous:
        if current:
            write_json(history, current)
        else:
            history.unlink(missing_ok=True)
            sync_directory(history.parent)


def synchronize(config, check_only=False):
    from application import DeploymentDeferred, activate, recover
    from grafana import promote, recover as recover_monitor

    if not check_only:
        try:
            recover(STATE, config)
        finally:
            recover_grafana(config, recover_monitor)
    repository = config["repository"]
    commit = upstream_commit(repository)
    revision = {
        "commit": commit,
        "configSha256": hashlib.sha256(json.dumps(config, sort_keys=True).encode()).hexdigest(),
    }
    previous = read_json(STATE / "deployed.json")
    if previous == revision:
        say(f"CURRENT {commit}")
        return
    pending = eligibility(repository, commit)
    if pending:
        say(f"WAIT_CI {commit}: " + ", ".join(pending))
        return
    if check_only:
        say(f"ELIGIBLE {commit}")
        return
    failure = read_json(STATE / "failed.json")
    if failure and all(failure.get(key) == value for key, value in revision.items()) \
            and time.time() < failure["retryAfter"]:
        say(f"WAIT_RETRY {commit}")
        return
    try:
        candidate, built = build(repository, commit, config)
        if candidate is None or upstream_commit(repository) != commit:
            say(f"SUPERSEDED {commit}")
            return
        if built:
            pending = eligibility(repository, commit)
            if pending:
                say(f"WAIT_CI {commit}: " + ", ".join(pending))
                return
            if upstream_commit(repository) != commit:
                say(f"SUPERSEDED {commit}")
                return
        activate(candidate, commit, STATE, config, lambda: promote(candidate, commit, config))
        write_json(STATE / "deployed.json", revision)
        (STATE / "failed.json").unlink(missing_ok=True)
        say(f"DEPLOYED {commit}")
    except DeploymentDeferred as error:
        say(f"WAIT_DEPLOY {commit}: {error}")
        return
    except Exception:
        write_json(STATE / "failed.json", {**revision, "retryAfter": time.time() + RETRY_SECONDS})
        raise
    cleanup_releases()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Check eligibility without deploying")
    args = parser.parse_args()
    if os.geteuid() != 0:
        parser.exit(1, "This is a host systemd operator.\n")
    os.umask(0o022)
    with (STATE / "lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | (fcntl.LOCK_NB if args.check else 0))
        except BlockingIOError:
            say("BUSY another deployment owns the lock")
            return
        in_flight = STATE / "trigger-inflight.json"
        if not args.check and PENDING_TRIGGER.exists():
            write_json(in_flight, True)
            PENDING_TRIGGER.unlink()
            sync_directory(PENDING_TRIGGER.parent)
        synchronize(config_read(CONFIG), check_only=args.check)
        if not args.check and in_flight.exists():
            in_flight.unlink()
            sync_directory(STATE)


if __name__ == "__main__":
    main()
