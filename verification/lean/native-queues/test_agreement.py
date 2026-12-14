"""Compare native deployment decisions with Lean. No systemd, Redis or DB required."""
from base64 import b64encode
from hashlib import sha256
from itertools import product
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
sys.path.insert(0, str(ROOT / "deploy/main"))
import application
import probes
import workload


def variants(current):
    yield current
    yield list(reversed(current))
    yield current + current[:1]
    yield current + [("another", "another-job")]
    for i, (key, _) in enumerate(current):
        yield current[:i] + current[i + 1:]
        yield current[:i] + [(key, current[i - 1][1])] + current[i + 1:]


def release(directory, entries):
    path = directory / "packages/core/src/queues.ts"
    path.parent.mkdir(parents=True, exist_ok=True)
    body = "".join(f'  {key}: "{name}",\n' for key, name in entries)
    path.write_text("export const QUEUE_NAMES = {\n" + body + "} as const;\n")
    try:
        return workload.queue_vocabulary(directory)
    except workload.DeploymentDeferred:
        return None


def ready(queues, journal, redis):
    if queues is None:
        return False
    lines = "".join(f'[worker:{key}] listening on "{name}"\n' for key, name in journal)
    with patch.object(application, "checked", return_value=lines.encode()):
        if not application.worker_ready({"InvocationID": "a" * 32}, queues):
            return False
    clients = "\n".join(
        f"addr=127.0.0.1:{8000+i} db=0 cmd=bzpopmin name=bull:{b64encode(name.encode()).decode()}"
        for i, name in enumerate(redis)
    )
    addresses = {("127.0.0.1", 8000+i) for i in range(len(redis))}
    names = frozenset(queues.values())
    return probes.redis_queue_names(clients, addresses, names, "0") == names


def scan(directory, source, target, installed):
    if source is None or target is None:
        return []
    # Only the file boundary is simulated. The scanner selection and digest
    # comparisons are the operator's. Host qualification must check real bytes.
    inbox = directory / "queue-drain-inbox.mjs"
    if installed:
        inbox.touch()
    else:
        inbox.unlink(missing_ok=True)
    guard = {"pinned": lambda name, digest: name.encode()}
    with patch.object(workload, "protected_file", side_effect=lambda path: path), \
            patch.object(workload, "LEGACY_SCANNER", sha256(b"queue-drain.mjs").hexdigest()), \
            patch.object(workload, "INBOX_SCANNER", sha256(inbox.name.encode()).hexdigest()):
        try:
            _, names = workload.queue_scanner(directory, guard, source | target)
        except workload.DeploymentDeferred:
            return []
    return sorted(names)


def cases(current):
    old = [pair for pair in current if pair[0] != "verifiedWebhook"]
    for source, journal, redis in product([old, current], variants(current), variants(current)):
        yield source, source, journal, [name for _, name in redis], True
    for source, target, installed in product(variants(current), variants(current), [True, False]):
        yield source, target, source, [name for _, name in source], installed


def decisions(command, inputs):
    results = json.loads(subprocess.run(
        command, cwd=ROOT, input=json.dumps(inputs), check=True,
        text=True, capture_output=True, timeout=60,
    ).stdout)
    if len(inputs) != len(results):
        raise ValueError("Expected one decision per input")
    return results


def sweeps():
    org = "12345678-abcd-4def-8123-0123456789ab"
    prefix = f"bitovp:sweep:v1:{org}:"

    def sample(key, ttl=1, kind="string", value="idle"):
        return dict(key=key, kind=kind, value=value, ttl=ttl)

    for name, cap in {
        "operation-attempts": 3_599_000, "history": 59_000, "inspection": 59_000,
        "watch-poll": 29_000, "library-analysis": 9_000, "origin": 9_000, "usage": 21_599_999,
    }.items():
        for ttl in (-2, -1, 0, 1, cap, cap + 1, 1.5, "1", None, True):
            yield sample(prefix + name, ttl), type(ttl) is int and 0 < ttl <= cap
    key = prefix + "origin"
    for version, variant in product("12345678", "89ab"):
        yield sample(key.replace("4def-8", f"{version}def-{variant}")), True
    for bad in (org.upper(), org[:-1], org.replace("-", ""), org.replace("4def", "9def"),
                org.replace("8123-", "7123-"), org.replace("abcd", "abcg"),
                "00000000-0000-0000-0000-000000000000", "ffffffff-ffff-ffff-ffff-ffffffffffff"):
        yield sample(key.replace(org, bad)), False
    for bad in ("x" + key, key.replace("v1", "v2"), prefix + "unknown", key + ":extra", key + "\n"):
        yield sample(bad), False
    for value in ("", "idle!", "idle\0", "IDLE", org):
        yield sample(key, value=value), False
    for kind in ("none", "hash", "list"):
        yield sample(key, kind=kind), False


SWEEP_CHECK = """
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isIdleSweep } from './deploy/main/sweep-cooldown.mjs';
const results = [];
for (const {key, kind, value, ttl} of JSON.parse(readFileSync(0, 'utf8'))) {
  const redis = {multi() {
    const rows = [];
    return {
      type(k) { assert.equal(k, key); rows.push([null, kind]); return this; },
      getrange(k, start, end) {
        assert.deepEqual([k, start, end], [key, 0, 4]);
        rows.push([null, Buffer.from(value).subarray(0, 5).toString()]);
        return this;
      },
      pttl(k) { assert.equal(k, key); rows.push([null, ttl]); return this; },
      async exec() { return rows; }
    };
  }};
  results.push(await isIdleSweep(redis, key));
}
console.log(JSON.stringify(results));
"""


def main():
    current = list(workload.queue_vocabulary(ROOT).items())
    if len(current) != 11 or ("verifiedWebhook", "verified-webhook-inbox") not in current:
        raise ValueError("Expected the checked-in release to include the verified webhook queue")
    inputs = [dict(source=src, target=dst, journal=journal, redis=redis, inboxInstalled=installed)
              for src, dst, journal, redis, installed in cases(current)]
    lean = HERE / ".lake/build/bin/native-queues"
    results = decisions([lean], inputs)
    with TemporaryDirectory() as temp:
        directory = Path(temp)
        releases = {tuple(xs): release(directory, xs) for xs in variants(current)}
        for case, expected in zip(inputs, results):
            source = releases[tuple(case["source"])]
            target = releases[tuple(case["target"])]
            observed = ready(source, case["journal"], case["redis"])
            scanned = scan(directory, source, target, case["inboxInstalled"])
            if observed != expected["ready"] or scanned != sorted(expected["scan"]):
                raise ValueError(f"{case}: expected {expected}, got {observed}, {scanned}")
    print(f"Lean and the native deployment checks agree on {len(inputs)} cases.")
    samples, expected = zip(*sweeps())
    model = decisions([lean, "sweeps"], samples)
    actual = decisions(["node", "--input-type=module", "--eval", SWEEP_CHECK], samples)
    for sample, want, reference, observed in zip(samples, expected, model, actual):
        if reference is not want or observed is not want:
            raise ValueError(f"{sample}: expected {want}, Lean {reference}, JS {observed}")
    print(f"Lean and isIdleSweep agree on {len(samples)} sweep cases.")


if __name__ == "__main__":
    main()
