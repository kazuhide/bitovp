"""Execute the shipped dashboard SQL with the isolated fixture from ../sql/test.sh."""
import json
import re
import subprocess
import sys
from pathlib import Path


DASHBOARD = Path(__file__).resolve().parents[1] / "dashboards/bitovp-live.json"
START = "'2025-01-01T00:00:00Z'::timestamptz"
END = "'2025-01-01T00:30:00Z'::timestamptz"


def query(container, sql, variables, end=END):
    # Reproduce the two single-value Grafana interpolations used by this dashboard.
    def quote(match):
        return "'" + variables[match[1]].replace("'", "''") + "'"

    sql = re.sub(r"\$\{(\w+):sqlstring\}", quote, sql)
    sql = re.sub(r"\$__timeFilter\((\w+)\)", rf"\1 BETWEEN {START} AND {end}", sql)
    sql = sql.replace("$__timeTo()", end)
    assert "$" not in sql.replace("{0,6}$", "{0,6}"), sql
    statement = "SELECT coalesce(json_agg(t), '[]') FROM (" + sql + ") t"
    result = subprocess.run(
        ["docker", "exec", container, "psql", "-XAt", "-v", "ON_ERROR_STOP=1",
         "-U", "bitovp_grafana", "-d", "postgres", "-c", statement],
        text=True, check=True, capture_output=True,
    )
    return json.loads(result.stdout)


def verify(container, reordered=False):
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
            if panel["type"] == "timeseries":
                style = panel["fieldConfig"]["defaults"]["custom"]
                assert style["drawStyle"] == "points" and style["showPoints"] == "always" and style["lineWidth"] == 0
            results[panel["title"]] = query(container, panel["targets"][0]["rawSql"], selection)

    points = results["Input bitrate · $source"]
    if reordered:
        for title, metrics in [
            ("Input bitrate · $source", {"VIDEO #2": [2, 3], "VIDEO #3": [4, 5], "AUDIO (single input)": [0.1, 0.2]}),
            ("Input video frame rate · $source", {"VIDEO #2": [25, 30], "VIDEO #3": [50, 60]}),
            ("Keyframe interval · $source", {"VIDEO #2 avg": [2000, 1500], "VIDEO #3 avg": [1000, 900]}),
        ]:
            rows = results[title]
            for label, expected in metrics.items():
                assert [row["value"] for row in rows if row["metric"] == label] == expected
            assert all("00:12:00" not in row["time"] for row in rows)
        counters = results["Packet counter increases · $source"]
        gap, = [row for row in counters if "00:11:00" in row["time"]]
        reset, = [row for row in counters if "00:12:00" in row["time"]]
        assert gap["Observation interval"] == 600 and gap["dropped video"] == 6
        assert reset["dropped video"] is None
        receipts = results["Heartbeat receipts · page $receiptPage"]
        receipt, = [row for row in receipts if "00:12:00" in (row["Poll request (UTC)"] or "")]
        clock_rows = [row for row in receipts if row["Segment max (ms)"] == 91]
        assert len(clock_rows) == 5
        missing, = [row for row in clock_rows if row["Input"] == "DISCONNECTED"]
        assert missing["Observation (UTC)"] == missing["Poll request (UTC)"]
        assert missing["Provider sample (UTC)"] is None
        invalid = [row for row in clock_rows if row["Input"] == "ERROR"]
        assert len(invalid) == 4
        assert all(row["Observation (UTC)"] is None and row["Provider sample (UTC)"] is None
                   and row["HLS update"] is None for row in invalid)
        assert results["Last input observation · $source"][0]["Input"] == "DISCONNECTED"
        assert all(row["Event"] != "RECONNECT" for row in results["Connection events"])
        timed_points = [row for row in results["Segment processing · $source"] if row["Max"] == 91]
        assert len(timed_points) == 1 and "00:13:00" in timed_points[0]["time"]
        print("Rejected Poll clocks did not advance the observed input, HLS, event or segment timelines.")
        streams = json.loads(receipt["Streams"])
        assert [(s["slot"], s["id"]) for s in streams] == [(1, None), (2, None), (3, "4"), (4, "4")]
        assert "private-string" not in receipt["Streams"]
        print("Verified stream identity across input reordering, safe unidentified slots and sparse counter intervals.")
        return
    point, = points
    assert point["value"] == 1 and point["metric"] == "VIDEO #0", point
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
    poll, = [row for row in receipts if row["Source"] == "poll"]
    assert "00:00:14" in poll["Receipt (UTC)"] and "00:00:11" in poll["Poll request (UTC)"]
    assert "00:00:10" in poll["Provider sample (UTC)"] and poll["Observation (UTC)"] == poll["Provider sample (UTC)"]
    before_ingestion = "'2025-01-01T00:00:12Z'::timestamptz"
    earlier = query(container, receipts_panel["targets"][0]["rawSql"], selection, before_ingestion)
    assert all(row["Source"] == "push" for row in earlier)
    for title in ("Last poll receipt", "Last input observation · $source"):
        panel = next(p for p in dashboard["panels"] if p["title"] == title)
        rows = query(container, panel["targets"][0]["rawSql"], selection, before_ingestion)
        assert not rows or rows[0].get("Received") is None and "Input" not in rows[0]
    for page in ("", "abc", "0", "99999999", "1'xx"):
        assert query(container, receipts_panel["targets"][0]["rawSql"], {**selection, "receiptPage": page}) == receipts
    assert query(container, receipts_panel["targets"][0]["rawSql"], {**selection, "receiptPage": "2"}) == []
    assert query(container, receipts_panel["targets"][0]["rawSql"], {**selection, "channel": ""}) == []
    print(f"Dashboard SQL: {len(results)} panels and three selectors passed against PostgreSQL.")


if __name__ == "__main__":
    verify(sys.argv[1], "--reordered" in sys.argv[2:])
