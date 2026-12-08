// Execute the actual installed AMD plugin up to Grafana's network boundary.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const bundle = readFileSync(0, "utf8");
const requests = [];
const template = { replace: value => value };
const backend = {
  fetch(request) {
    requests.push(request);
    return { data: { data: { result: { rows: [], rowCount: 0, columnLabels: [] } } } };
  },
};
class Plugin {
  constructor(DataSource) { this.DataSource = DataSource; }
  setConfigEditor() { return this; }
  setQueryEditor() { return this; }
}
// Supply the imported host APIs used for this query. Grafana normally provides
// these AMD dependencies. The constructor, query builder and HTTP request all
// run from the official bundle with the bitovp range-context adaptation.
class Moment extends Date {
  isValid() { return !Number.isNaN(this.valueOf()); }
  toDate() { return new Date(this.valueOf()); }
  startOf(unit) {
    assert.equal(unit, "minute");
    this.setUTCSeconds(0, 0);
    return this;
  }
}
const dependencies = {
  "@grafana/data": { DataSourceApi: class {}, CustomVariableSupport: class {},
    DataSourcePlugin: Plugin, createDataFrame: frame => frame },
  "@grafana/runtime": { getTemplateSrv: () => template, getBackendSrv: () => backend },
  lodash: { filter: (list, predicate) => list.filter(predicate), isEmpty: value => !value,
    cloneDeep: date => new Moment(date) },
  moment: value => new Moment(value),
  rxjs: { lastValueFrom: async value => value },
  react: {},
  "@grafana/ui": {},
};
let DataSource;
runInNewContext(bundle, { define(names, factory) {
  DataSource = factory(...names.map(name => dependencies[name])).plugin.DataSource;
} });
const start = "2026-12-08T09:00:00Z";
const end = "2026-12-08T09:30:00Z";
async function query(from, to, enabled) {
  const instance = new DataSource({ url: "/ds/proxy", jsonData: { bitovpRangeContext: enabled } });
  const range = { from: new Moment(start), to: new Moment(end), raw: { from, to } };
  if (from === undefined && to === undefined) delete range.raw;
  await instance.query({ range, filters: [], targets: [{ license: "bitovp", metric: "avg",
    dimension: "VIDEO_STARTUPTIME", resultFormat: "time_series", interval: "MINUTE" }] });
  const request = requests.shift();
  assert.equal(request.method, "POST");
  assert.equal(request.url, "/ds/proxy/analytics/queries/avg");
  return JSON.parse(JSON.stringify(request.data));
}
for (const [from, to] of [["now-30m", "now"], ["now-40m", "now-10m"]]) {
  const body = await query(from, to, true);
  assert.deepEqual(body.bitovpRange, { from, to });
  delete body.bitovpRange;
  assert.deepEqual(body, await query(from, to, undefined));
}
for (const [from, to] of [[start, end], [new Date(start), new Date(end)], [start, "now"],
  ["now-30m", end], ["now-1d/d", "now"], ["now-30m", "now/d"], [undefined, undefined]]) {
  assert.ok(!Object.hasOwn(await query(from, to, true), "bitovpRange"));
}
console.log("Packaged plugin sent relative bounds to the gateway and preserved absolute, mixed and standard requests");
