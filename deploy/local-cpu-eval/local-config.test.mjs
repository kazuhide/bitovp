import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import fc from "fast-check";
import { generate, run, validate, validateImages } from "./config.mjs";

const engine = {
	OSType: "linux",
	Architecture: "x86_64",
	SecurityOptions: ["name=seccomp"],
	OperatingSystem: "Ubuntu",
	MemTotal: 8 * 1024 ** 3,
	ServerVersion: "28.0.0",
};
const local = [
	"--profile",
	"lan-tls",
	"--lan-host",
	"demo.lan",
	"--lan-bind-ip",
	"192.168.1.10",
	"--lan-cidrs",
	"192.168.1.0/24",
];
function fixture(t) {
	const prev = process.cwd(),
		dir = mkdtempSync(join(tmpdir(), "local CPU "));
	process.chdir(dir);
	t.after(() => {
		process.chdir(prev);
		rmSync(dir, { recursive: true, force: true });
	});
	return dir;
}
function files(text) {
	const [app, migration] = text.split("---\n");
	writeFileSync(".env", app, { mode: 0o600 });
	writeFileSync(".env.migrate", migration, { mode: 0o600 });
	return { app, migration };
}
test("a generated profile has one canonical UI origin through webhook switches", (t) => {
	const dir = fixture(t);
	fc.assert(
		fc.property(
			fc.boolean(),
			fc.boolean(),
			fc.oneof(fc.constant(443), fc.integer({ min: 1, max: 65535 })),
			(lan, quick, p) => {
				const args = lan
					? [...local, "--lan-port", String(p)]
					: ["--port", String(p)];
				if (quick) args.push("--webhook");
				const first = files(generate(dir, "linux", engine, args));
				assert.equal(first.migration.trim().split("\n").length, 7);
				const initial = validate(dir, "linux", engine);
				const origin = lan
					? `https://demo.lan${p === 443 ? "" : `:${p}`}`
					: `http://localhost:${p}`;
				assert.equal(initial.PUBLIC_BASE_URL, origin);
				const flip = (enabled) => {
					const value = run([
						"switch",
						dir,
						"linux",
						JSON.stringify(engine),
						"2.30.0",
						enabled ? "enable" : "disable",
					]);
					writeFileSync(".env", value);
					const env = validate(dir, "linux", engine);
					assert.equal(env.PUBLIC_BASE_URL, origin);
					assert.equal(env.INGRESS_MODE, enabled ? "quick-tunnel" : "none");
					if (lan)
						assert.equal(
							env.LAN_TRUSTED_PROXY_CIDRS,
							enabled ? "172.31.0.10/32,172.31.0.11/32" : "172.31.0.10/32",
						);
					return env;
				};
				flip(!quick);
				assert.deepEqual(flip(quick), initial);
			},
		),
		{ numRuns: 100 },
	);
});
test("rootless and Desktop require host firewall confirmation even through a Linux shell", () => {
	for (const [host, info] of [
		["linux", { ...engine, SecurityOptions: ["name=rootless"] }],
		["linux", { ...engine, OperatingSystem: "Docker Desktop" }],
		["wsl", engine],
		["windows", engine],
		["darwin", engine],
	]) {
		assert.throws(
			() => generate("dir", host, info, local),
			/host-fw-confirmed/,
		);
		const text = generate("dir", host, info, [...local, "--host-fw-confirmed"]);
		assert.match(text, /LAN_GATEWAY_CIDR_FILTER=host-fw\n/);
		assert.match(text, /LAN_ACL_DIRECTIVES=allow all;\n/);
	}
	assert.match(
		generate("dir", "linux", engine, local),
		/LAN_ACL_DIRECTIVES=allow 192.168.1.0\/24; deny all;\n/,
	);
});
test("reject invalid network ranges, injected syntax and conflicting flags before writing settings", () => {
	for (const [key, value] of [
		["--lan-bind-ip", "0.0.0.0"],
		["--lan-bind-ip", "127.0.0.1"],
		["--lan-bind-ip", "100.128.0.1"],
		["--lan-cidrs", "192.168.0.0/15"],
		["--lan-cidrs", "10.0.0.1/8"],
		["--lan-cidrs", "0.0.0.0/0"],
		["--lan-cidrs", "10.0.0.0/8; allow all"],
		["--lan-cidrs", "100.64.0.0/10,8.8.8.8/32"],
		["--lan-host", "example.test\nCOMPOSE_PROFILES=quick-tunnel"],
		["--lan-host", "test.trycloudflare.com"],
		["--lan-host", "192.168.1.11"],
		["--lan-host", "localhost"],
	]) {
		const args = [...local];
		args[args.indexOf(key) + 1] = value;
		assert.throws(() => generate("dir", "linux", engine, args));
	}
	for (const opts of [
		["--port", "0"],
		["--port", "65536"],
		["--profile", "static"],
		[...local, "--lan-subnet", "192.168.1.0/24"],
		[...local, "--port", "8000"],
	])
		assert.throws(() => generate("dir", "linux", engine, opts));
});
test("local private files are a pair, bind one directory, and never interpret shell or Compose directives", (t) => {
	const dir = fixture(t);
	const { app, migration } = files(generate(dir, "linux", engine, local));
	assert.throws(() => validate(`${dir}copy`, "linux", engine));
	for (const altered of [
		app.replace("deny all;", "allow all;"),
		app.replace("8443\n", "8444\n"),
		app.replace("INGRESS_MODE=none", "INGRESS_MODE=static"),
		`${app}\nCOMPOSE_PROFILES=quick-tunnel\n`,
		`${app}WEB_PORT=9090\n`,
		`${app}INGRESS_ORIGIN_URL=http://other\n`,
		`${app}EXTRA=$(false)\n`,
		`\ufeff${app}`,
		app.replaceAll("\n", "\r\n"),
	]) {
		writeFileSync(".env", altered);
		assert.throws(() => validate(dir, "linux", engine));
	}
	writeFileSync(".env", app);
	for (const line of migration.trim().split("\n")) {
		writeFileSync(".env.migrate", migration.replace(`${line}\n`, ""));
		assert.throws(() => validate(dir, "linux", engine));
	}
});
test("prebuilt files are limited to the verification tool's exact service order, platform and images", (t) => {
	fixture(t);
	const image = "output/verified-images.yml";
	mkdirSync("output");
	const text = `services:\n${["web", "worker", "migrate"].map((name, i) => `  ${name}:\n    build: !reset null\n    platform: linux/amd64\n    image: ghcr.io/kazuhide/bitovp-${i ? "worker" : "web"}@sha256:${(i ? "b" : "a").repeat(64)}\n`).join("")}`;
	writeFileSync(image, text);
	writeFileSync("package.json", '{"version":"1.4.2"}');
	assert.throws(() => validateImages(image, engine), /predates/);
	writeFileSync("package.json", '{"version":"1.5.0"}');
	validateImages(image, engine);
	assert.throws(() =>
		validateImages(image, { ...engine, Architecture: "aarch64" }),
	);
	writeFileSync(image, `${text}    privileged: true\n`);
	assert.throws(() => validateImages(image, engine));
});
