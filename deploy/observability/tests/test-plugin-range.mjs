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
for (const [from, to] of [["now-30m", "now"], ["now-40m", "now-10m"],
  ["now-30m/m", "now"], ["now-M/M+2h-1m", "now/M+3h"], ["now/fQ", "now/1fy"],
  ["now/d", "now/d"]]) {
  const body = await query(from, to, true);
  assert.deepEqual(body.bitovpRange, { from, to });
  delete body.bitovpRange;
  assert.deepEqual(body, await query(from, to, undefined));
}
for (const [from, to, expected] of [
  [new Date(start), "now", { from: new Date(start).toISOString(), to: "now" }],
  ["now - 30m / m", end, { from: "now-30m/m", to: new Date(end).toISOString() }],
]) {
  assert.deepEqual((await query(from, to, true)).bitovpRange, expected);
  assert.ok(!Object.hasOwn(await query(from, to, false), "bitovpRange"));
}
for (const [from, to] of [[start, end], [new Date(start), new Date(end)], [undefined, undefined],
  ["now/2m", "now"], ["now-100000h", "now"], ["now-1!", "now"], ["now-" + "1m-".repeat(64) + "1m", "now"]]) {
  assert.ok(!Object.hasOwn(await query(from, to, true), "bitovpRange"));
}
console.log("Packaged plugin preserved relative, rounded, calendar and mixed ranges for the gateway and kept fixed and standard requests unchanged");
