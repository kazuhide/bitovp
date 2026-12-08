"""Execute the shipped dashboard SQL with the isolated fixture from ../sql/test.sh."""
import json
import re
import subprocess
import sys
from pathlib import Path


DASHBOARD = Path(__file__).resolve().parents[1] / "dashboards/bitovp-live.json"
START = "'2025-01-01T00:00:00Z'::timestamptz"
END = "'2025-01-01T00:30:00Z'::timestamptz"


def query(container, sql, variables):
    # Reproduce the two single-value Grafana interpolations used by this dashboard.
    def quote(match):
        return "'" + variables[match[1]].replace("'", "''") + "'"

    sql = re.sub(r"\$\{(\w+):sqlstring\}", quote, sql)
    sql = re.sub(r"\$__timeFilter\((\w+)\)", rf"\1 BETWEEN {START} AND {END}", sql)
    sql = sql.replace("$__timeTo()", END)
    assert "$" not in sql.replace("{0,6}$", "{0,6}"), sql
    statement = "SELECT coalesce(json_agg(t), '[]') FROM (" + sql + ") t"
    result = subprocess.run(
        ["docker", "exec", container, "psql", "-XAt", "-v", "ON_ERROR_STOP=1",
         "-U", "bitovp_grafana", "-d", "postgres", "-c", statement],
        text=True, check=True, capture_output=True,
    )
    return json.loads(result.stdout)


def verify(container):
    dashboard = json.loads(DASHBOARD.read_text())
    variables = {entry["name"]: entry for entry in dashboard["templating"]["list"]}
    channel, = query(container, variables["channel"]["query"], {})
    selection = {"channel": channel["__value"], "receiptPage": "1", "source": "poll"}
    run, = query(container, variables["run"]["query"], selection)
    selection["run"] = run["__value"]
    encoding, = query(container, variables["videoId"]["query"], selection)
    assert encoding["__value"]
    assert not query(container, variables["videoId"]["query"], {**selection, "run": ""})[0]["__value"]

    results = {}
    for panel in dashboard["panels"]:
        if panel.get("datasource", {}).get("uid") == "bitovp-heartbeat":
            results[panel["title"]] = query(container, panel["targets"][0]["rawSql"], selection)

    point, = results["Input bitrate · $source"]
    assert point["value"] == 1 and point["metric"] == "VIDEO 1", point
    assert results["HLS update age · $source"][0]["Update age"] == 1
    assert results["Segment processing · $source"][0]["Max"] == 17
    assert results["Segment processing · $source"][0]["Mean"] is None
    assert results["Packet counter increases · $source"][0]["dropped video"] is None
    assert results["Connection events"][0]["Event"] == "FIRST_CONNECT"
    assert results["Last input observation · $source"][0]["Input"] == "CONNECTED"
    receipts_panel = next(p for p in dashboard["panels"] if p["title"].startswith("Heartbeat receipts"))
    receipts = results[receipts_panel["title"]]
    assert {r["Source"] for r in receipts} == {"poll", "push"}
    assert len(receipts) == len({r["Receipt ID"] for r in receipts})
    assert query(container, receipts_panel["targets"][0]["rawSql"], {**selection, "receiptPage": "2"}) == []
    assert query(container, receipts_panel["targets"][0]["rawSql"], {**selection, "channel": ""}) == []
    print(f"Dashboard SQL: {len(results)} panels and three selectors passed against PostgreSQL.")


if __name__ == "__main__":
    verify(sys.argv[1])
