"""Verify the VOD panels through their provisioned PostgreSQL reader."""
import json
import math
import os
import subprocess
import sys
from datetime import datetime
from decimal import Decimal
from pathlib import Path

from test_dashboard_sql import END, START, query


DASHBOARD = Path(__file__).resolve().parents[1] / "vod-dashboards/bitovp-vod-ops.json"
ACCOUNT = "00000000-0000-4000-8000-00000000a001"
OTHER_ACCOUNT = "00000000-0000-4000-8000-00000000b001"
ORG = "00000000-0000-4000-8000-000000000001"
BILLING_END = "'2025-01-10T12:00:00Z'::timestamptz"


def source_fixture(container, table, fields):
    # Give the independent checker the stored typed facts before the view
    # applies its status, timing and JSON projections.
    command = f"""
    SELECT coalesce(jsonb_agg(t), '[]'::jsonb) FROM (
      SELECT {fields} FROM public."{table}" WHERE "organizationId"='{ORG}'
    ) t
    """
    # JSONB emits a compact line with exact PostgreSQL numbers. A float can turn a
    # fractional priority into an integer or erase a small billing correction.
    return admin_sql(container, command).strip()


def admin_sql(container, command):
    result = subprocess.run(
        ["docker", "exec", container, "psql", "-XAt", "-v", "ON_ERROR_STOP=1", "-U",
         "postgres", "-d", "postgres", "-c", command],
        check=True, text=True, capture_output=True,
    )
    return result.stdout


def run_lean(checker, source, raw_fixtures=None):
    values = {key: json.dumps(value) for key, value in source.items()}
    if raw_fixtures is not None:
        values.update(raw_fixtures)
    payload = "{" + ",".join(f"{json.dumps(key)}:{value}" for key, value in values.items()) + "}\n"
    result = subprocess.run([checker], input=payload, capture_output=True, text=True)
    if result.returncode != 0:
        raise AssertionError(f"Lean rejected the fixture ({result.returncode}): {result.stderr.strip()}")
    return json.loads(result.stdout, parse_float=Decimal)


def time_ms(bound):
    return int(datetime.fromisoformat(bound.split("'")[1].replace("Z", "+00:00")).timestamp() * 1000)


def verify_lean(container, checker, read):
    clocks = ('(extract(epoch FROM "createdAt") * 1000)::bigint AS "submitted", '
              '(extract(epoch FROM "finishedAt") * 1000)::bigint AS "finished"')
    jobs = source_fixture(container, "EncodingJob", clocks + """, status, labels,
        plan #> '{bitmovin,schedulingPriority}' AS "priority", "qcVerdict"->'pass' AS "vmafPass"
    """)
    checks = source_fixture(container, "FileQcJob", clocks + """, direction, status, verdict,
        (SELECT j.labels FROM public."EncodingJob" j WHERE j.id="FileQcJob"."encodingJobId"
         AND j."organizationId"="FileQcJob"."organizationId") AS "parentLabels" """)
    usage = source_fixture(container, "UsageDailyStatistic", """
        "bitmovinAccountId" AS "accountId", date::text AS "usageDay", kind,
        (extract(epoch FROM date::timestamp) * 1000)::bigint AS "dayStartMs",
        (extract(epoch FROM "fetchedAt") * 1000)::bigint AS "fetchedMs", breakdown -> 'buckets' AS buckets,
        breakdown -> 'encodingClasses' AS "encodingClasses"
    """)
    billing_days = [f"2025-01-{day:02}" for day in range(1, 11)]
    for start, end, target, sample in [
        (START, END, "900", "all"),
        (START, END, "900", "exclude"),
        (START, END, "900", "only"),
        (START, END, "3600", "all"),
        (START, END, "invalid'", "all"),
        ("'2025-01-02T00:00:00Z'::timestamptz", "'2025-01-02T00:10:00Z'::timestamptz", "900", "all"),
    ]:
        source = {"schemaVersion": 1, "organizationActive": True,
                  "fromMs": time_ms(start), "toMs": time_ms(end),
                  "targetSeconds": target, "testJobs": sample, "account": ACCOUNT, "billingDays": billing_days}
        want = run_lean(checker, source, {"jobs": jobs, "checks": checks, "usage": usage})

        bills = read("Recorded encoding billable minutes", end=BILLING_END, sample=sample, exact=True)
        assert [r["Billable minutes"] for r in bills] == want["billableMinutes"]

        def scoped(panel):
            return read(panel, start=start, end=end, target=target, sample=sample)

        assert scoped("VOD jobs submitted") == [{"Jobs": want["submitted"]}]
        assert scoped("VOD jobs finished") == [{"Jobs": want["finished"]}]
        success = want["success"] / want["terminal"] if want["terminal"] else None
        assert scoped("VOD job success rate") == [{"Success rate": success}]
        by_priority = {str(i["priority"]) if i["priority"] is not None else "Unspecified": i for i in want["latency"]}
        latency = scoped("Turnaround by submitted priority")
        assert set(by_priority) == {r["Priority"] for r in latency}
        for row in latency:
            expected = by_priority[row["Priority"]]
            assert row["Samples"] == expected["samples"] and row["Within target"] == expected["withinTarget"]
            assert math.isclose(row["P50"], expected["p50HundredthsOfMs"] / 100_000)
            assert math.isclose(row["P95"], expected["p95HundredthsOfMs"] / 100_000)
            expected_rate = None if expected["withinTarget"] is None else expected["withinTarget"] / row["Samples"]
            assert row["Within target %"] == expected_rate
        quality = scoped("QC verdict coverage")
        assert len(quality) == len(want["quality"])
        for actual, expected in zip(quality, want["quality"]):
            assert actual == {
                "Check": expected["check"], "Cohort": expected["cohort"],
                "With verdict": expected["observed"], "Without verdict": expected["cohort"] - expected["observed"],
                "Pass": expected["passed"], "Pass with warnings": expected["warnings"],
                "Needs remediation": expected["remediation"], "Fail": expected["failed"],
                "Pass rate": (expected["passed"] + expected["warnings"]) / expected["observed"]
                if expected["observed"] else None,
            }, (actual, expected)
    print("Lean and PostgreSQL agree on six cohorts including test label filters, success, priority percentiles, target, QC coverage and observed billing days.")


def verify(container):
    dashboard = json.loads(DASHBOARD.read_text())
    assert dashboard["uid"] == "bitovp-vod-ops" and not dashboard["editable"]
    variables = {entry["name"]: entry for entry in dashboard["templating"]["list"]}
    accounts = query(container, variables["account"]["query"], {})
    assert len(accounts) == 2 and all(r["__text"].startswith("Fixture · ") for r in accounts)
    assert ACCOUNT in {r["__value"] for r in accounts}
    assert OTHER_ACCOUNT not in {r["__value"] for r in accounts}
    sql = {p["title"]: p["targets"][0]["rawSql"] for p in dashboard["panels"]}

    def read(title, start=START, end=END, account=ACCOUNT, target="900", *, exact=False, sample="all"):
        return query(container, sql[title], {"account": account, "slaSeconds": target, "testJobs": sample}, end=end, start=start,
                     parse_float=Decimal if exact else None)

    assert read("VOD jobs submitted") == [{"Jobs": 13}]
    assert read("VOD jobs submitted", sample="exclude") == [{"Jobs": 12}]
    assert read("VOD jobs submitted", sample="only") == [{"Jobs": 1}]
    assert read("VOD jobs submitted", sample="invalid'") == [{"Jobs": None}]
    assert read("QC verdict coverage", sample="only")[1]["Cohort"] == 1
    assert read("QC verdict coverage", sample="exclude")[1]["Cohort"] == 2
    assert read("QC verdict coverage", sample="invalid'") == []
    assert read("VOD jobs finished") == [{"Jobs": 6}]
    assert read("VOD job success rate") == [{"Success rate": 0.8}]
    point, = read("VOD activity by UTC day")
    assert point["Submitted"] == 13 and point["Finished"] == 6
    days = read("VOD activity by UTC day", end="'2025-01-03T12:00:00Z'::timestamptz")
    assert [(row["Submitted"], row["Finished"]) for row in days] == [(14, 8), (0, 0), (1, 1)]
    statuses = {r["Status"]: r["Jobs"] for r in read("VOD submission cohort")}
    assert statuses == {"Finished": 8, "Awaiting QC": 1, "Canceled": 1, "Error": 1,
                        "QC failed": 1, "Running": 1, "Queued": 0}
    urgent, normal, unspecified = read("Turnaround by submitted priority")
    assert (urgent["Priority"], urgent["Samples"], urgent["P50"], urgent["Within target"]) == ("90", 3, 900.5, 1)
    assert math.isclose(urgent["P95"], 1710.05)
    assert (normal["Priority"], normal["Samples"], unspecified["Priority"], unspecified["Samples"]) == (
        "12", 1, "Unspecified", 2,
    )
    vmaf, intake, output = read("QC verdict coverage")
    assert (vmaf["Cohort"], vmaf["With verdict"], vmaf["Pass rate"]) == (13, 4, 0.5)
    assert (intake["Cohort"], intake["With verdict"], intake["Without verdict"]) == (3, 2, 1)
    assert (output["Cohort"], output["With verdict"], output["Without verdict"],
            output["Pass with warnings"], output["Needs remediation"], output["Pass rate"]) == (5, 2, 3, 1, 1, 0.5)

    bills = read("Recorded encoding billable minutes", end=BILLING_END)
    assert [r["Billable minutes"] for r in bills] == [14, 0, None, None, None, -2.5, None, 0, None, None]
    receipts = read("Billing evidence by UTC day", end=BILLING_END)
    assert [r["Billable minutes"] for r in receipts] == [None, None, 0, None, -2.5, None, None, None, 0, 14]
    by_day = {r["UTC day"]: r for r in receipts}
    assert by_day["2025-01-05"]["Fetched (UTC)"] is None
    assert by_day["2025-01-05"]["Evidence"] == "No verified snapshot"
    assert by_day["2025-01-03"]["Evidence"] == "Minutes unverified"
    assert by_day["2025-01-02"]["Evidence"] == "Recorded zero"
    assert by_day["2025-01-01"]["Evidence"] == "Recorded"
    assert all(by_day[date]["Fetched (UTC)"] for date in ("2025-01-03", "2025-01-04", "2025-01-08",
                                                        "2025-01-09", "2025-01-10"))
    print("Confirmed exact signed cancellation and withheld missing or inconsistent billing provenance.")
    assert read("Billing evidence by UTC day", account=OTHER_ACCOUNT, end=BILLING_END) == []
    assert read("Billing evidence by UTC day", account="", end=BILLING_END) == []
    empty = "'2025-01-02T00:00:00Z'::timestamptz"
    clock_stop = "'2025-01-02T12:00:00Z'::timestamptz"
    assert read("VOD jobs submitted", start=empty, end=clock_stop) == [{"Jobs": 0}]
    assert read("VOD jobs finished", start=empty, end=clock_stop) == [{"Jobs": 0}]
    assert read("VOD job success rate", start=empty, end=clock_stop) == [{"Success rate": None}]
    assert all(r["Pass rate"] is None for r in read("QC verdict coverage", start=empty, end=clock_stop))
    print(f"VOD datasource SQL: {len(sql)} panels and account selector passed against PostgreSQL.")
    checker = os.environ.get("BITOVP_VOD_OPERATIONS_CHECK")
    if checker:
        verify_lean(container, checker, read)
    verify_withheld_scope(container, read, checker)


def verify_withheld_scope(container, read, checker):
    admin_sql(container, f"""UPDATE public."Organization" SET active=false WHERE id='{ORG}'""")
    try:
        assert read("VOD jobs submitted") == [{"Jobs": None}]
        assert read("VOD jobs finished") == [{"Jobs": None}]
        assert read("VOD job success rate") == [{"Success rate": None}]
        for title in ("VOD activity by UTC day", "VOD submission cohort", "QC verdict coverage",
                      "Turnaround by submitted priority", "Recorded encoding billable minutes"):
            assert read(title) == []
        if checker:
            assert run_lean(checker, {
                "schemaVersion": 1, "organizationActive": False, "fromMs": time_ms(START), "toMs": time_ms(END),
                "targetSeconds": "900", "jobs": [], "checks": [], "account": ACCOUNT,
                "billingDays": ["2025-01-01"], "usage": [],
            }) is None
    finally:
        admin_sql(container, f"""UPDATE public."Organization" SET active=true WHERE id='{ORG}'""")
    print("Withheld organization access leaves scalar metrics unknown and trend rows absent.")


if __name__ == "__main__":
    verify(sys.argv[1])
