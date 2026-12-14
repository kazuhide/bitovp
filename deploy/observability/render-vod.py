"""Render VOD drill-downs for a separate, operator-configured bitovp origin."""
import json
from pathlib import Path
import re
import sys
from urllib.parse import urlsplit


def render(base):
    # Keep the destination in the provisioned JSON. Dashboard variables and
    # query strings must never choose which host receives the link.
    parts = urlsplit(base)
    if (not re.fullmatch(r"https?://[a-zA-Z0-9.\-:\[\]]+(?:/[a-zA-Z0-9._~-]*)*", base)
            or not parts.hostname or parts.port == 0 or ".." in parts.path.split("/")):
        raise ValueError("Expected an HTTP(S) bitovp URL without credentials, query or fragment")
    path = Path(__file__).resolve().parent / "vod-dashboards/bitovp-vod-ops.json"
    dashboard = json.loads(path.read_text())
    for panel in dashboard["panels"]:
        cfg = panel["fieldConfig"]
        groups = [cfg["defaults"].get("links", [])]
        groups.extend(prop["value"] for item in cfg["overrides"]
                      for prop in item["properties"] if prop["id"] == "links")
        for links in groups:
            for item in links:
                if not item["url"].startswith("/vod/jobs?"):
                    raise ValueError("Unexpected drill-down destination")
                item["url"] = base.rstrip("/") + item["url"]
    return dashboard


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("Usage: python3 render-vod.py https://app.example.org")
    print(json.dumps(render(sys.argv[1]), indent=2))
