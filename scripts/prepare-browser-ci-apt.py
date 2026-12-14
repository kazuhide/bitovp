"""Use the signed Ubuntu archive on a hosted, single-job runner."""
import os
from pathlib import Path
import re
import subprocess
import sys

SOURCE = Path("/etc/apt/sources.list.d/ubuntu.sources")
# Playwright invokes apt-get through sudo, which drops APT_CONFIG. Restrict
# the disposable job's apt configuration, leaving all feed files in place.
CONFIG = Path("/etc/apt/apt.conf.d/99-bitovp-ubuntu-only")
UBUNTU_ONLY = (b'Dir::Etc::sourcelist "/etc/apt/sources.list.d/ubuntu.sources";\n'
               b'Dir::Etc::sourceparts "-";\n'
               b'APT::Update::Error-Mode "any";\n')
MIRROR = b"https://mirrors.edge.kernel.org/ubuntu/"
HOSTS = ("azure.archive.ubuntu.com", "archive.ubuntu.com", "security.ubuntu.com")
KNOWN = {b"mirror+file:/etc/apt/apt-mirrors.txt"} | {
    f"{scheme}://{host}/ubuntu{slash}".encode()
    for scheme in ("http", "https") for host in HOSTS for slash in ("", "/")
}


def verify_sources(data, *, rewriting=False):
    blocks = re.split(rb"\n[ \t]*\n", data)
    count = 0
    for block in blocks:
        uris = re.findall(rb"(?m)^URIs:[ \t]*(.*)$", block)
        if not uris:
            continue
        if len(uris) != 1 or not uris[0].strip() or (rewriting and uris[0].strip() not in KNOWN):
            raise ValueError("Unexpected Ubuntu apt URI; sources unchanged")
        if not re.search(rb"(?m)^Signed-By:[ \t]*/usr/share/keyrings/ubuntu-archive-keyring\.gpg[ \t]*$", block):
            raise ValueError("Ubuntu archive Signed-By is required")
        if re.search(rb"(?im)^(?:Trusted|Allow-Insecure|Allow-Weak):", block):
            raise ValueError("Unexpected apt trust override")
        count += 1
    if not count:
        raise ValueError("No Ubuntu apt URIs found")


def fallback_sources(data):
    verify_sources(data, rewriting=True)
    return re.sub(rb"(?m)^(URIs:[ \t]*)[^\n]+$", lambda match: match[1] + MIRROR, data)


def resolves(host):
    print(f"Resolving {host}", flush=True)
    try:
        result = subprocess.run(["getent", "ahostsv4", host], timeout=10, capture_output=True)
        return result.returncode == 0 and bool(result.stdout.strip())
    except subprocess.TimeoutExpired:
        return False


def main():
    if not (sys.platform == "linux" and os.environ.get("GITHUB_ACTIONS") == "true"
            and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
            and os.environ.get("ImageOS") == "ubuntu24"):
        raise RuntimeError("Ubuntu mirror preparation requires a hosted Ubuntu 24.04 runner")
    print(f"Runner image: {os.environ['ImageOS']} {os.environ.get('ImageVersion', '')}")
    use_fallback = not any([resolves(host) for host in HOSTS])
    if use_fallback:
        if not resolves("mirrors.edge.kernel.org"):
            raise RuntimeError("Ubuntu and kernel.org mirror DNS unavailable; sources unchanged")
        subprocess.run(["curl", "--fail", "--silent", "--show-error", "--head",
                        "--proto", "=https", "--connect-timeout", "5", "--max-time", "15",
                        MIRROR.decode() + "dists/noble/InRelease"], check=True, stdout=subprocess.DEVNULL)
    if SOURCE.is_symlink() or not SOURCE.is_file():
        raise RuntimeError("Expected a regular Ubuntu apt source file")
    source = SOURCE.read_bytes()
    if use_fallback:
        updated = fallback_sources(source)
    else:
        verify_sources(source)
    if CONFIG.exists() or CONFIG.is_symlink():
        raise RuntimeError("Refusing to overwrite an existing apt configuration")
    subprocess.run(["sudo", "tee", str(CONFIG)], input=UBUNTU_ONLY, check=True, stdout=subprocess.DEVNULL)
    if CONFIG.read_bytes() != UBUNTU_ONLY:
        raise RuntimeError("Ubuntu apt configuration write verification failed")
    if not use_fallback:
        print("Using the runner's signed Ubuntu archive")
        return
    subprocess.run(["sudo", "tee", str(SOURCE)], input=updated, check=True, stdout=subprocess.DEVNULL)
    if SOURCE.read_bytes() != updated:
        raise RuntimeError("Ubuntu apt source write verification failed")
    for line in updated.decode().splitlines():
        if line.startswith(("URIs:", "Suites:", "Signed-By:")):
            print(line)
    # Strict update verifies Ubuntu signatures and current metadata before installation.
    subprocess.run(["sudo", "apt-get", "-o", "APT::Update::Error-Mode=any",
                    "-o", "Acquire::Retries=0", "-o", "Acquire::https::Timeout=15",
                    "-o", "Acquire::http::Timeout=15", "update"], check=True)


if __name__ == "__main__":
    main()
