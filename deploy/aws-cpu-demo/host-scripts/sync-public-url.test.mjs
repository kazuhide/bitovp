import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const hostname = "d01-ab.cloudfront.net";
const url = `https://${hostname}`;
const cloudfront = "TENANT_CODE=dev01\nDOMAIN_MODE=cloudfront\n";
const pair = `PUBLIC_BASE_URL=${url}\nPUBLIC_HOST=${hostname}\n`;
const read = (path) => readFileSync(path, "utf8");
const sync = read(new URL("./sync-public-url.sh", import.meta.url));
const install = read(new URL("./install.sh", import.meta.url));

function fixture(t) {
	const host = realpathSync(mkdtempSync(join(tmpdir(), "bitovp-url-")));
	t.after(() => rmSync(host, { recursive: true, force: true }));
	const root = join(host, "opt/bitovp");
	const stage = join(host, "opt/bitovp-incoming.test");
	const scripts = join(stage, "deploy/aws-cpu-demo/host-scripts");
	for (const dir of [root, scripts, join(host, "run"), join(host, "var/lib")])
		mkdirSync(dir, { recursive: true });
	const file = join(root, ".env");
	const receipt = join(stage, ".resolved-public-url");
	const trace = join(host, "trace");
	writeFileSync(trace, "");
	writeFileSync(file, cloudfront);
	const executable = (path, body) => writeFileSync(path, body, { mode: 0o755 });
	const script = join(scripts, "sync-public-url.sh");
	executable(script, sync.replace("cd /opt/bitovp", 'cd "$ROOT"'));
	executable(
		join(host, "aws"),
		`#!/bin/sh
echo "$*" >> "$TRACE"
[ "$RESPONSE" != offline ] || exit 1
printf '%s\\n' "$RESPONSE"
`,
	);
	executable(join(host, "sleep"), '#!/bin/sh\necho "sleep $1" >> "$TRACE"\n');
	const run = (phase, env = {}) => {
		const result = spawnSync(
			"/bin/bash",
			phase === "install"
				? [
						"-c",
						[
							"uname() { echo aarch64; }",
							"npm() { :; }",
							"flock() { :; }",
							"docker() { :; }",
							'node() { [[ $1 == --import ]] || echo called-node >> "$TRACE"; }',
							'systemctl() { echo called-systemctl >> "$TRACE"; }',
							install
								.replace(/\/(opt|run|etc|var)\/(?=[^/])/g, `${host}/$1/`)
								.replace("$EUID == 0", "1 == 1"),
						].join("\n"),
						"install.sh",
						"unknown",
					]
				: [script, phase, receipt],
			{
				cwd: stage,
				encoding: "utf8",
				env: {
					PATH: `${host}:/usr/bin:/bin`,
					ROOT: root,
					TRACE: trace,
					RESPONSE: JSON.stringify(url),
					...env,
				},
			},
		);
		assert.ifError(result.error);
		return result;
	};
	return { host, root, stage, scripts, file, receipt, trace, run, executable };
}

test("the installer rejects unresolved, divergent and partial endpoints before touching live services", (t) => {
	const { host, root, scripts, file, receipt, trace, run, executable } =
		fixture(t);
	for (const path of [
		join(root, ".env.migrate"),
		join(root, ".env.gateway"),
		join(host, "var/lib/bitovp-bootstrap-ready"),
	])
		writeFileSync(path, "");
	for (const name of ["bitovp-aws-safe-stop.sh", "wait-healthy.sh"])
		executable(join(scripts, name), "#!/bin/sh\nexit 1\n");
	for (const [existing, env, why] of [
		["", { RESPONSE: "offline" }, /resolve URL from SSM/],
		[
			"",
			{ EXPECTED_PUBLIC_BASE_URL: "https://d2.cloudfront.net" },
			/differs from stack/,
		],
		[
			pair.replace(url, "https://d2.cloudfront.net"),
			{},
			/differs from deployment/,
		],
		[
			pair.replace("PUBLIC_HOST=d01", "PUBLIC_HOST=d02"),
			{},
			/differs from deployment/,
		],
		[`PUBLIC_BASE_URL=${url}\n`, {}, /incomplete/],
		[`PUBLIC_HOST=${hostname}\n`, {}, /incomplete/],
	]) {
		writeFileSync(trace, "");
		writeFileSync(file, cloudfront + existing);
		const result = run("install", env);
		assert.equal(result.status, 1, result.stderr);
		assert.match(result.stderr, why);
		assert.doesNotMatch(read(trace), /called-/);
		if (env.RESPONSE === "offline")
			assert.deepEqual(
				read(trace).match(/sleep \d+/g),
				[1, 2, 4, 8, 16, 32].map((n) => `sleep ${n}`),
			);
		assert.equal(existsSync(receipt), false);
		assert.equal(existsSync(join(root, ".deploy-pending")), false);
		assert.equal(read(file), cloudfront + existing);
	}
});

test("the staged URL alone suffices for a private atomic merge, retaining current images and each other byte", (t) => {
	const { file, receipt, trace, root, run } = fixture(t);
	const before =
		cloudfront +
		[
			"MASTER_KEY=sample+/=",
			"AUTH_SESSION_SECRET=$(touch should-not-run)",
			"DATABASE_URL=postgresql://runtime@127.0.0.1/db",
			"COMPOSE_DATABASE_URL=postgresql://runtime@postgres/db",
			"# PUBLIC_HOST=ignored",
			"",
		].join("\n");
	writeFileSync(file, before);
	const expected = { EXPECTED_PUBLIC_BASE_URL: url };
	assert.equal(run("--preflight", expected).status, 0);
	assert.equal(read(file), before);
	assert.equal(read(receipt), `${url}\n`);
	assert.equal(statSync(receipt).mode & 0o777, 0o600);
	const request =
		"--region ap-northeast-1 ssm get-parameter --name /bitovp/dev01/endpoint/public-base-url --query Parameter.Value --output json\n";
	assert.equal(read(trace), request);
	const current = `${before}BITOVP_WEB_IMAGE=web:new\nBITOVP_WORKER_IMAGE=worker:new`;
	writeFileSync(file, current);
	const previous = join(root, "previous");
	linkSync(file, previous);
	const offline = { ...expected, RESPONSE: "offline" };
	assert.equal(run("--apply", offline).status, 0);
	assert.equal(read(previous), current);
	assert.equal(read(file), `${current}\n${pair}`);
	const final = statSync(file);
	assert.equal(final.mode & 0o777, 0o600);
	assert.equal(run("--apply", offline).status, 0);
	assert.equal(statSync(file).ino, final.ino);
	assert.equal(read(trace), request);
	assert.deepEqual(readdirSync(root).sort(), [".env", "previous"]);
	rmSync(receipt);
	assert.equal(run("--preflight", expected).status, 0);
	assert.equal(read(trace), request.repeat(2));
	assert.equal(statSync(file).ino, final.ino);
});

test("strict endpoint syntax rejects path, query, credentials, port, suffix and trailing whitespace", (t) => {
	const { run, receipt, file } = fixture(t);
	for (const invalid of [
		`${url}/`,
		`${url}?x`,
		`${url}#x`,
		`${url}:443`,
		`${url}.example.org`,
		`${url}\n`,
		`${url} `,
		url.toUpperCase(),
		`http://${hostname}`,
		`https://test@${hostname}`,
		"https://-bad.cloudfront.net",
		"https://bad-.cloudfront.net",
		`https://${"a".repeat(64)}.cloudfront.net`,
		`https://x.${hostname}`,
	]) {
		const result = run("--preflight", { RESPONSE: JSON.stringify(invalid) });
		assert.match(result.stderr, /invalid CloudFront URL/);
		assert.equal(result.status, 1);
		assert.equal(existsSync(receipt), false);
	}
	assert.equal(read(file), cloudfront);
});

test("invalid bootstrap or changed inputs fail closed, including between preflight and apply", (t) => {
	const { run, file, trace, receipt } = fixture(t);
	for (const invalid of [
		cloudfront.replace("dev01", "../dev02"),
		cloudfront.replace("cloudfront", "other"),
		`${cloudfront}DOMAIN_MODE=custom\n`,
		`${cloudfront}PUBLIC_BASE_URL=\n`,
		`${cloudfront + pair}PUBLIC_HOST=duplicate\n`,
		`${cloudfront + pair}export PUBLIC_HOST=shadow\n`,
	]) {
		writeFileSync(file, invalid);
		assert.equal(run("--preflight").status, 1);
	}
	assert.equal(read(trace), "");
	writeFileSync(file, cloudfront);
	assert.equal(run("--apply").status, 1);
	assert.equal(run("--preflight").status, 0);
	assert.equal(
		run("--apply", { EXPECTED_PUBLIC_BASE_URL: "https://other.cloudfront.net" })
			.status,
		1,
	);
	writeFileSync(file, cloudfront + pair.replace(hostname, "d2.cloudfront.net"));
	assert.equal(run("--apply").status, 1);
	writeFileSync(file, cloudfront);
	writeFileSync(receipt, `${url}\nextra\n`);
	assert.equal(run("--apply").status, 1);
	assert.equal(read(file), cloudfront);
});

test("failed rename leaves the original intact and removes the private sibling", (t) => {
	const { run, file, root, host, executable } = fixture(t);
	executable(
		join(host, "mv"),
		'#!/bin/sh\n[ "$PWD" = "$ROOT" ] && [ "$1" = -f ] && [ "$3" = .env ] || exit 2\ncase "$2" in .env.????????) exit 23;; *) exit 3;; esac\n',
	);
	assert.equal(run("--preflight").status, 0);
	assert.equal(run("--apply").status, 23);
	assert.equal(read(file), cloudfront);
	assert.deepEqual(readdirSync(root), [".env"]);
});

test("custom and legacy installations keep their exact file and never contact SSM", (t) => {
	const { run, file, receipt, trace } = fixture(t);
	for (const mode of ["", "DOMAIN_MODE=custom\n"]) {
		const base = `TENANT_CODE=t123\n${mode}`;
		const existing =
			base +
			"PUBLIC_BASE_URL=https://t123.example.org\nPUBLIC_HOST=t123.example.org\n";
		writeFileSync(file, existing);
		const ino = statSync(file).ino;
		for (const phase of ["--preflight", "--apply"]) {
			assert.equal(run(phase).status, 0);
			assert.equal(read(file), existing);
			assert.equal(statSync(file).ino, ino);
			assert.equal(existsSync(receipt), false);
		}
		for (const partial of [
			"PUBLIC_HOST=t123.example.org",
			"PUBLIC_BASE_URL=https://t123.example.org",
		]) {
			writeFileSync(file, base + partial);
			assert.equal(run("--preflight").status, 1);
			assert.equal(run("--apply").status, 1);
		}
	}
	assert.equal(read(trace), "");
});

test("a CloudFront deployment cannot fall back to the legacy custom mode when the host mode drifts", (t) => {
	const { run, file, trace } = fixture(t);
	for (const mode of ["", "DOMAIN_MODE=custom\n"]) {
		const existing = `TENANT_CODE=dev01\n${mode}${pair}`;
		writeFileSync(file, existing);
		for (const phase of ["--preflight", "--apply"]) {
			const result = run(phase, {
				EXPECTED_DOMAIN_MODE: "cloudfront",
				EXPECTED_PUBLIC_BASE_URL: url,
			});
			assert.equal(result.status, 1);
			assert.match(result.stderr, /domain mode differs/);
			assert.equal(read(file), existing);
		}
	}
	assert.equal(read(trace), "");
});
