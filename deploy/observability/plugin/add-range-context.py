"""Attach Grafana's original relative bounds to requests for the bitovp gateway."""
import hashlib
from pathlib import Path
import sys


def replace_once(bundle, original, replacement):
    if bundle.count(original) != 1:
        raise ValueError(f"Expected one occurrence of {original!r} in the pinned plugin")
    return bundle.replace(original, replacement)


def adapt(module):
    original = module.read_bytes()
    if hashlib.sha256(original).hexdigest() != "55a62b780371329b81cbf12b45fbeb1cc72110545fbeb4534fcd2b8e84bfbe4a":
        raise ValueError("Expected the published v1.8.0 module")
    bundle = original.decode("utf-8")
    # Constructor argument e is Grafana's DataSourceInstanceSettings.
    bundle = replace_once(bundle, "this.baseUrl=e.url,",
                          "this.bitovpRangeContext=e.jsonData.bitovpRangeContext===true,this.baseUrl=e.url,")
    # In DataSource.query(), t is the instance and r is this request's TimeRange.
    # Fixed and mixed bounds fall back to the gateway's exact-window cache.
    bundle = replace_once(bundle, "n=t.isRelativeRangeFrom(r.raw);",
                          "n=r.raw && t.isRelativeRangeFrom(r.raw);")
    bundle = replace_once(bundle, "start:u.toDate(),end:s.toDate(),licenseKey:N,",
                          """start:u.toDate(),end:s.toDate(),licenseKey:N,
                          ...(t.bitovpRangeContext && r.raw &&
                              [r.raw.from,r.raw.to].every(bound =>
                                  typeof bound === "string" && /^now(?:-[1-9][0-9]*[smhdw])?$/.test(bound))
                              ? {bitovpRange: {from: r.raw.from, to: r.raw.to}} : {}),
                          """)
    bundle = replace_once(bundle, "//# sourceMappingURL=module.js.map", "")
    module.write_text(bundle, encoding="utf-8")


if __name__ == "__main__":
    adapt(Path(sys.argv[1]))
