"""Read the provisioned dashboard and execute its targets through Grafana."""
import base64
import json
import os
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from test_vod_dashboard_sql import ACCOUNT


BASE = os.environ["BITOVP_GRAFANA_LAYOUT_URL"]
UID = "bitovp-vod-ops"
FIXTURE_USER = os.environ["BITOVP_GRAFANA_LAYOUT_FIXTURE_USER"]
FIXTURE_PASSWORD = os.environ["BITOVP_GRAFANA_LAYOUT_FIXTURE_PASSWORD"]
AUTH = "Basic " + base64.b64encode(f"{FIXTURE_USER}:{FIXTURE_PASSWORD}".encode()).decode()
START = "1735689600000"
END = "1736510400000"


def api(path, body=None, auth=AUTH):
    headers = {"Content-Type": "application/json"}
    if auth:
        headers["Authorization"] = auth
    data = None if body is None else json.dumps(body).encode()
    with urlopen(Request(BASE + path, data=data, headers=headers), timeout=10) as result:
        return json.load(result)


def probe():
    path = f"/api/dashboards/uid/{UID}"
    try:
        api(path, auth=None)
    except HTTPError as error:
        assert error.code == 401
    else:
        raise AssertionError("VOD dashboard is available anonymously")
    data = api(path)
    assert data["meta"]["provisioned"] and data["dashboard"]["uid"] == UID
    assert api("/api/dashboards/uid/bitovp-live")["meta"]["provisioned"]

    links = []
    for panel in data["dashboard"]["panels"]:
        cfg = panel["fieldConfig"]
        links.extend(cfg["defaults"].get("links", []))
        for rule in cfg.get("overrides", []):
            for prop in rule["properties"]:
                if prop["id"] == "links":
                    links.extend(prop["value"])
    assert len(links) == 12
    for link in links:
        assert link["url"].startswith("https://web.example.org/console/vod/jobs?ops=")
        assert "opFrom=${__from}&opTo=${__to}&opSample=${testJobs:percentencode}" in link["url"]
    print("Verified 12 provisioned bitovp links with the deployment's fixed web origin and dashboard filters.")

    def target(query):
        sql = query["rawSql"].replace('${account:sqlstring}', f"'{ACCOUNT}'").replace('${slaSeconds:sqlstring}', "'900'")
        sql = sql.replace('${testJobs:sqlstring}', "'all'")
        reply = api("/api/ds/query", {"queries": [{**query, "rawSql": sql}], "from": START, "to": END})
        result = reply["results"][query["refId"]]
        assert not result.get("error") and isinstance(result["frames"], list), result
        return {
            field["name"]: values
            for frame in result["frames"]
            for field, values in zip(frame["schema"]["fields"], frame["data"]["values"])
        }

    account = next(v for v in data["dashboard"]["templating"]["list"] if v["name"] == "account")
    options = target({"refId": "A", "datasource": account["datasource"], "format": "table", "rawSql": account["query"]})
    assert ACCOUNT in options["__value"] and len(options["__value"]) == 2
    outputs = {p["title"]: target(p["targets"][0]) for p in data["dashboard"]["panels"]}
    assert outputs["VOD jobs submitted"]["Jobs"] == [15]
    assert outputs["VOD activity by UTC day"]["Submitted"] == [14, 0, 1, 0, 0, 0, 0, 0, 0, 0]
    assert outputs["Recorded encoding billable minutes"]["Billable minutes"] == [14, 0, None, None, None, -2.5, None, 0, None, None]
    assert outputs["Billing evidence by UTC day"]["Billable minutes"] == [None, None, 0, None, -2.5, None, None, None, 0, 14]
    print(f"Grafana authenticated provisioning, Live dashboard and {len(outputs)} VOD query targets passed.")


if __name__ == "__main__":
    probe()
