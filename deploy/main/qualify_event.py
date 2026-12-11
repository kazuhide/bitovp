"""Qualify a production notification using the native updater's read-only checks."""

import ipaddress
import json
import os
from pathlib import Path

import update

REPOSITORY = "kazuhide/bitovp"
WORKFLOWS = frozenset({"CI", "Installed GUI", "Offline media", "Pages", "Upgrade rehearsal"})
TAILSCALE_NETWORK = ipaddress.IPv4Network("100.64.0.0/10")


def candidate(event_name, event, ref, workflow_sha):
    if ref != "refs/heads/main" or (event.get("repository") or {}).get("full_name") != REPOSITORY:
        return None
    if event_name == "workflow_dispatch":
        commit = workflow_sha
    elif event_name == "workflow_run" and event.get("action") == "completed":
        run = event.get("workflow_run") or {}
        if (
            run.get("status") != "completed"
            or run.get("name") not in WORKFLOWS
            or run.get("event") != "push"
            or run.get("head_branch") != "main"
            or (run.get("head_repository") or {}).get("full_name") != REPOSITORY
        ):
            return None
        commit = run.get("head_sha")
    else:
        return None
    return commit if isinstance(commit, str) and update.COMMIT.fullmatch(commit) else None


def qualify(event_name, event, ref, workflow_sha, address):
    commit = candidate(event_name, event, ref, workflow_sha)
    if commit is None:
        return None
    try:
        host = ipaddress.IPv4Address(address)
    except ipaddress.AddressValueError as error:
        raise ValueError("BITOVP_DEPLOY_TAILSCALE_IP must be a Tailscale IPv4 address") from error
    if host not in TAILSCALE_NETWORK:
        raise ValueError("BITOVP_DEPLOY_TAILSCALE_IP must be a Tailscale IPv4 address")

    if update.upstream_commit(REPOSITORY) != commit:
        print(f"SUPERSEDED {commit}")
        return None
    pending = update.eligibility(REPOSITORY, commit)
    if pending:
        print(f"WAIT_CI {commit} {json.dumps(pending)}")
        return None
    if update.upstream_commit(REPOSITORY) != commit:
        print(f"SUPERSEDED {commit}")
        return None
    return commit


def main():
    address = os.environ["DEPLOY_ADDRESS"]
    commit = qualify(
        os.environ["GITHUB_EVENT_NAME"],
        json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text(encoding="utf-8")),
        os.environ["GITHUB_REF"],
        os.environ["GITHUB_SHA"],
        address,
    )
    if commit:
        print(f"ELIGIBLE {commit}")
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
            output.write("ready=true\n")


if __name__ == "__main__":
    main()
