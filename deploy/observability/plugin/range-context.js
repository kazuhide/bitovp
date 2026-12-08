// Grafana 13.3 datemath.ts parses now-relative offsets and rounding from left
// to right. Keep the expression as an identity and use Grafana's resolved UTC
// timestamps for the query, including calendar, fiscal and timezone semantics.
function bitovpRangeMetadata(raw, start, end) {
  if (raw?.from == null || raw.to == null) return {};
  const relative = /^now(?:(?:[+-][0-9]{0,5}|\/(?:0{0,4}1)?)f?[yMwdhmsQ])*$/;
  function bound(value, resolved) {
    if (typeof value !== "string" || !value.startsWith("now")) {
      return resolved.toDate().toISOString();
    }
    if (value.length > 128) return null;
    const expression = value.replace(/\s/g, "");
    return relative.test(expression) ? expression : null;
  }
  const from = bound(raw.from, start);
  const to = bound(raw.to, end);
  if (!from || !to || !(from.startsWith("now") || to.startsWith("now"))) return {};
  return { bitovpRange: { from, to } };
}
