import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const text = (name) =>
	readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
const services = ["worker", "postgres", "redis", "web", "gateway"];
const healthy = services.map((name) => `${name}:healthy`).join("\n");
const nginx = text("nginx/default.conf.template");
const source = text("host-scripts/wait-healthy.sh")
	.replace("cd /opt/bitovp", 'cd "$FIXTURE"')
	.replace("gateway=/run/bitovp-gateway", 'gateway="$FIXTURE"');
assert.doesNotMatch(source, /\/(?:opt|run)\/bitovp/);
const stubs = `
date() { printf '%s\\n' "$NOW"; }
docker() {
  if [[ "$1" == compose && "$*" == *"ps -q postgres redis worker web gateway" ]]; then
    printf '%s\\n' "$IDS"
  elif [[ "$1" == inspect && "$#" == 8 && "$3" == *com.docker.compose.service* ]]; then
    printf '%s\\n' "$STATUSES"
    return "$DOCKER_EXIT"
  else
    return 2
  fi
}
curl() {
  [[ "$*" == *"http://127.0.0.1/api/health" && "$(cat)" == "x-bitovp-origin-verify: test-only" ]] || return 2
  if [[ "$LATE_DRAIN" == yes ]]; then touch "$FIXTURE/draining"; fi
  printf '%s' "$HTTP"
}
sleep() { exit 3; }
`;
function host(t) {
	const dir = mkdtempSync(join(tmpdir(), "bitovp-readiness-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, ".env.gateway"), "ORIGIN_VERIFY=test-only\n");
	const ids = services.map((_, i) => String(i).repeat(64)).join("\n");
	const run = (overrides = {}, action = "--publish") =>
		execFileSync("bash", ["-c", stubs + source, "probe", action], {
			cwd: dir,
			timeout: 2500,
			env: {
				PATH: "/usr/bin:/bin",
				FIXTURE: dir,
				NOW: "1800000009",
				HTTP: "200",
				STATUSES: healthy,
				IDS: ids,
				DOCKER_EXIT: "0",
				LATE_DRAIN: "no",
				...overrides,
			},
		});
	const markers = () =>
		readdirSync(dir)
			.filter((name) => name.startsWith("launcher-ready-"))
			.sort();
	return { run, markers, drain: join(dir, "draining") };
}

test("startup and recovery can check Web health during Drain but only the sampler publishes readiness", (t) => {
	const { run, markers, drain } = host(t);
	run({}, "");
	assert.deepEqual(markers(), []);
	run();
	assert.equal(markers().length, 2);
	run({ LATE_DRAIN: "yes" });
	assert.deepEqual(markers(), []);
	assert.ok(existsSync(drain));
	run({}, "");
	run();
	run({}, "--invalidate");
	assert.ok(existsSync(drain));
	assert.deepEqual(markers(), []);
});

test("a missing or duplicate service, unhealthy container, Docker failure or bad Web status revokes the last sample", (t) => {
	const { run, markers } = host(t);
	for (const failure of [
		...services.map((name) => ({
			STATUSES: healthy.replace(`${name}:healthy`, `${name}:unhealthy`),
		})),
		{ IDS: "a".repeat(64) },
		{ STATUSES: healthy.replace("worker", "web") },
		{ DOCKER_EXIT: "1" },
		{ HTTP: "503" },
	]) {
		run();
		assert.equal(markers().length, 2);
		run(failure);
		assert.deepEqual(markers(), [], JSON.stringify(failure));
	}
});

test("the Nginx clock expires old markers even if the sampler stalls", (t) => {
	const { run, markers } = host(t);
	const pattern = nginx.match(/map \$msec \$readiness_slot \{\s+~(\S+) \$1;/);
	assert.ok(pattern);
	const slot = new RegExp(pattern[1]);
	const valid = (ms) =>
		markers().includes(
			`launcher-ready-${slot.exec((ms / 1000).toFixed(3))[1]}`,
		);
	for (let i = 0; i < 10; i++) {
		const sec = 1800000000 + 111 * i;
		run({ NOW: String(sec) });
		assert.equal(markers().length, 2);
		assert.ok(valid(sec * 1000));
		assert.ok(valid(sec * 1000 + 9999));
		assert.ok(!valid(sec * 1000 + 20000));
	}
	run({}, "--invalidate");
	assert.deepEqual(markers(), []);
});

test("only launcher probes use the internal readiness gate while the Compose service owns the sampler", () => {
	assert.match(
		nginx,
		/location = \/api\/health \{[^}]*\$http_x_bitovp_launcher_probe = "1"[^}]*rewrite \^ \/_internal\/launcher-ready last;/,
	);
	assert.match(
		nginx,
		/location = \/_internal\/launcher-ready \{\s+internal;\s+access_log off;\s+if \(-f \/run\/bitovp-gateway\/draining\) \{ return 503; \}\s+if \(!-f \/run\/bitovp-gateway\/launcher-ready-\$readiness_slot\) \{ return 503; \}\s+add_header x-bitovp-launcher-ready 1;\s+proxy_pass \$backend\/api\/health;/,
	);
	const unit = text("host-scripts/bitovp-compose.service");
	assert.match(unit, /Wants=.*bitovp-launcher-ready.timer/);
	assert.match(unit, /ExecStartPre=.*--invalidate/);
	assert.match(unit, /ExecStopPost=.*--invalidate/);
	for (const ext of ["service", "timer"]) {
		const sampler = text(`host-scripts/bitovp-launcher-ready.${ext}`);
		assert.match(sampler, /PartOf=bitovp-compose.service/);
		assert.match(sampler, /After=bitovp-compose.service/);
		if (ext === "service")
			assert.match(sampler, /ExecStart=.*wait-healthy.sh --publish/);
		else assert.match(sampler, /OnUnitInactiveSec=4s/);
	}
});

test("keep retired VMAF links closed across Web rollbacks while serving CAMBI", () => {
	const gateway = nginx;
	assert.match(
		gateway,
		/map "\$uri:\$arg_metric" \$retired_vmaf_preview \{\s+default 0;\s+~\^\/api\/vmaf-jobs\/\[\^\/\]\+\/preview\/\?:\(banding\|vmaf2\)\$ 0;\s+~\^\/api\/vmaf-jobs\/\[\^\/\]\+\/preview\/\?: 1;/,
	);
	assert.match(gateway, /if \(\$retired_vmaf_preview\) \{ return 204; \}/);
});
