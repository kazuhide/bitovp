"""Execute the shipped dashboard SQL with the isolated fixture from ../sql/test.sh."""
import json
import re
import subprocess
import sys
from pathlib import Path


DASHBOARD = Path(__file__).resolve().parents[1] / "dashboards/bitovp-live.json"
START = "'2025-01-01T00:00:00Z'::timestamptz"
END = "'2025-01-01T00:30:00Z'::timestamptz"


def query(container, sql, variables, end=END, start=START, *, parse_float=None):
    # Reproduce Grafana's SQL string and time range interpolation.
    def quote(match):
        return "'" + variables[match[1]].replace("'", "''") + "'"

    sql = re.sub(r"\$\{(\w+):sqlstring\}", quote, sql)
    sql = re.sub(r"\$__timeFilter\((\w+)\)", rf"\1 BETWEEN {start} AND {end}", sql)
    sql = sql.replace("$__timeFrom()", start)
    sql = sql.replace("$__timeTo()", end)
    assert "$" not in sql, sql
    statement = "SELECT coalesce(json_agg(t), '[]') FROM (" + sql + ") t"
    result = subprocess.run(
        ["docker", "exec", container, "psql", "-XAt", "-v", "ON_ERROR_STOP=1",
         "-U", "bitovp_grafana", "-d", "postgres", "-c", statement],
        text=True, check=True, capture_output=True,
    )
    return json.loads(result.stdout, parse_float=parse_float)


def verify(container, reordered=False):
    dashboard = json.loads(DASHBOARD.read_text())
    variables = {entry["name"]: entry for entry in dashboard["templating"]["list"]}
    assert set(variables) == {"channel", "run", "videoId", "audience"}
    assert not dashboard["timepicker"].get("hidden")
    channel, = query(container, variables["channel"]["query"], {})
    selection = {"channel": channel["__value"]}
    run, = query(container, variables["run"]["query"], selection)
    selection["run"] = run["__value"]
    encoding, = query(container, variables["videoId"]["query"], selection)
    assert encoding["__value"]
    assert not query(container, variables["videoId"]["query"], {**selection, "run": ""})[0]["__value"]

    results = {}
    for panel in dashboard["panels"]:
        if panel.get("datasource", {}).get("uid") == "bitovp-heartbeat":
            if panel["type"] == "timeseries":
                assert "timeFrom" not in panel and "timeShift" not in panel
                style = panel["fieldConfig"]["defaults"]["custom"]
                assert style["drawStyle"] == "line" and style["showPoints"] != "never" and style["lineWidth"] > 0
                assert style["spanNulls"] is False and style["insertNulls"] > 0
            end = utc("00:17:30") if reordered else END
            results[panel["title"]] = query(container, panel["targets"][0]["rawSql"], selection, end)

    points = results["Input bitrate"]
    if reordered:
        for title, metrics in [
            ("Input bitrate", {"VIDEO #2": [2, 3], "VIDEO #3": [4, 5], "AUDIO (single input)": [0.1, 0.2]}),
            ("Input video frame rate", {"VIDEO #2": [25, 30], "VIDEO #3": [50, 60]}),
            ("Keyframe interval", {"VIDEO #2 avg": [2000, 1500], "VIDEO #3 avg": [1000, 900]}),
        ]:
            rows = results[title]
            for label, expected in metrics.items():
                assert [row["value"] for row in rows if row["metric"] == label] == expected
            assert all("00:12:00" not in row["time"] for row in rows)
        counters = results["Packet counter increases"]
        gap, = [row for row in counters if "00:11:00" in row["time"]]
        reset, = [row for row in counters if "00:12:00" in row["time"]]
        assert gap["dropped video interval"] == 600 and gap["dropped video"] == 6
        assert reset["dropped video"] is None
        receipts = results["Recent heartbeat receipts"]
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
        assert all(row["Event"] != "RECONNECT" for row in results["Connection events"])
        timed_points = [row for row in results["Segment processing"] if row["Max"] == 91]
        assert len(timed_points) == 1 and "00:13:00" in timed_points[0]["time"]
        print("Rejected Poll clocks did not advance the observed input, HLS, event or segment timelines.")
        streams = json.loads(receipt["Streams"])
        assert [(s["slot"], s["id"]) for s in streams] == [(1, None), (2, None), (3, "4"), (4, "4")]
        assert "private-string" not in receipt["Streams"]
        print("Verified stream identity across input reordering, safe unidentified slots and sparse counter intervals.")
        verify_merged(container, dashboard, selection)
        return
    point, = points
    assert point["value"] == 1 and point["metric"] == "VIDEO #0", point
    assert results["HLS update age"][0]["Update age"] == 1
    assert results["Segment processing"][0]["Max"] == 17
    assert results["Segment processing"][0]["Mean"] is None
    assert results["Packet counter increases"][0]["dropped video"] is None
    assert results["Connection events"][0]["Event"] == "FIRST_CONNECT"
    receipts_panel = next(p for p in dashboard["panels"] if p["title"] == "Recent heartbeat receipts")
    receipts = results[receipts_panel["title"]]
    assert {r["Source"] for r in receipts} == {"poll", "push"}
    assert len(receipts) == len({r["Receipt ID"] for r in receipts})
    poll, = [row for row in receipts if row["Source"] == "poll"]
    assert "00:00:14" in poll["Receipt (UTC)"] and "00:00:11" in poll["Poll request (UTC)"]
    assert "00:00:10" in poll["Provider sample (UTC)"] and poll["Observation (UTC)"] == poll["Provider sample (UTC)"]
    before_ingestion = "'2025-01-01T00:00:12Z'::timestamptz"
    earlier = query(container, receipts_panel["targets"][0]["rawSql"], selection, before_ingestion)
    assert all(row["Source"] == "push" for row in earlier)
    assert earlier and any(row["Input"] == "CONNECTED" for row in earlier)
    assert query(container, receipts_panel["targets"][0]["rawSql"], {**selection, "channel": ""}) == []
    print(f"Dashboard SQL: {len(results)} panels and three selectors passed against PostgreSQL.")


def utc(clock):
    return f"'2025-01-01T{clock}Z'::timestamptz"


def verify_merged(container, dashboard, selection):
    sql = {p["title"]: p["targets"][0]["rawSql"] for p in dashboard["panels"]
           if p.get("datasource", {}).get("uid") == "bitovp-heartbeat"}

    def read(title, start="00:18:00", end="00:18:59"):
        return query(container, sql[title], selection, start=utc(start), end=utc(end))

    def values(title, stream, **time_range):
        return [(row["time"][11:19], row["value"]) for row in read(title, **time_range)
                if row["metric"] == stream]

    assert values("Input bitrate", "VIDEO #0", end="00:18:20") == [
        ("00:18:00", 1.5), ("00:18:10", 2.4), ("00:18:20", 0),
    ]
    assert values("Input bitrate", "VIDEO #4", end="00:18:20") == [("00:18:00", 0.8)]
    assert values("Input video frame rate", "VIDEO #0", end="00:18:20") == [
        ("00:18:00", 30), ("00:18:10", 25), ("00:18:20", 0),
    ]
    assert values("Input bitrate", "VIDEO #0", start="00:18:09", end="00:18:19") == [("00:18:10", 2.4)]
    assert values("Keyframe interval", "VIDEO #0 avg", end="00:18:00") == [("00:18:00", 700)]
    assert values("Keyframe interval", "VIDEO #0 max", end="00:18:00") == [("00:18:00", None)]
    age, = read("HLS update age", end="00:18:00")
    assert age["Update age"] == 1
    segment, = read("Segment processing", end="00:18:00")
    assert (segment["Min"], segment["Mean"], segment["Max"]) == (None, 100, None)
    counters = {row["time"][11:19]: row for row in read("Packet counter increases")}
    assert [(at, row["dropped video"], row["dropped video interval"])
            for at, row in counters.items() if row["dropped video"] is not None] == [
        ("00:18:20", 4, 20), ("00:18:40", 2, 10),
    ]
    assert counters["00:18:30"]["dropped audio"] == 3
    assert counters["00:18:35"]["dropped video"] is None
    assert counters["00:18:50"]["dropped video"] is None
    # Keep the predecessor before zoom, including when both ends of an
    # overlapping Push interval are out of view, and the first Push after zoom.
    for start, end in (("00:18:09", "00:18:59"), ("00:18:25", "00:18:59"),
                       ("00:18:00", "00:18:19")):
        assert read("Packet counter increases", start=start, end=end) == [
            row for at, row in counters.items() if start <= at <= end
        ], (start, end)
    print("Verified merged sources, coherent same-time fields, zero readings, packet intervals, and narrower time ranges.")


def verify_broadcast_summary(container):
    dashboard = json.loads(DASHBOARD.read_text())
    summary = dashboard["panels"][0]
    assert summary["type"] == "table" and len(summary["targets"]) == 1
    sql = summary["targets"][0]["rawSql"]
    channel = "00000000-0000-4000-8000-000000025000"
    stopped = "00000000-0000-4000-8000-000000025001"
    running = "00000000-0000-4000-8000-000000025002"
    failed = "00000000-0000-4000-8000-000000025003"
    pruned = "00000000-0000-4000-8000-000000025004"
    draft_channel = "00000000-0000-4000-8000-000000025100"
    draft = "00000000-0000-4000-8000-000000025101"
    cases = [
        (channel, stopped, "STOPPED", "2025-01-01 00:00:03", "2025-01-01 00:20:00"),
        (channel, running, "RUNNING", "2025-01-01 00:00:05", None),
        (channel, failed, "ERROR", "2025-01-01 00:00:00 · Run created", "2025-01-01 00:01:00"),
        (channel, pruned, "STOPPED", "2025-01-01 00:00:00 · Run created", "2025-01-01 00:22:00"),
        (draft_channel, draft, "CREATED", None, None),
    ]
    for channel_id, run, status, start, end in cases:
        selection = {"channel": channel_id, "run": run}
        receipt = {stopped: "2025-01-01 00:15:01.400", running: "2025-01-01 00:15:01.000",
                   failed: "2025-01-01 00:15:01.000"}.get(run)
        expected = [{"Status": status, "Start (UTC)": start, "Ended (UTC)": end,
                     "Receipt (UTC)": receipt}]
        assert query(container, sql, selection) == expected, status
        assert query(container, sql, selection, start=utc("00:03:00"), end=utc("00:05:00")) == expected

    assert query(container, sql, {"channel": draft_channel, "run": stopped}) == []
    assert query(container, sql, {
        "channel": "00000000-0000-4000-8000-000000025200",
        "run": "00000000-0000-4000-8000-000000025201",
    }) == []
    print("Broadcast summary: stopped, running, failed, stopped with pruned history, draft, time range and reader scope verified.")


if __name__ == "__main__":
    if "--summary" in sys.argv[2:]:
        verify_broadcast_summary(sys.argv[1])
    else:
        verify(sys.argv[1], "--reordered" in sys.argv[2:])
