import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

// Run as a standalone Docker CLI in a disposable directory. No daemon,
// network, checkout credentials or application processes are involved.
async function mockDocker() {
	const assert = (await import("node:assert/strict")).default;
	const { appendFileSync, readFileSync, writeFileSync } = await import(
		"node:fs"
	);
	const args = process.argv.slice(2);
	const arg = (name) => args[args.indexOf(name) + 1];
	for (const key of [
		"COMPOSE_PROFILES",
		"PUBLIC_BASE_URL",
		"BITOVP_LOCAL_GPU_ENABLED",
		"AUTH_MODE",
		"DOCKER_HOST",
	])
		assert.equal(process.env[key], undefined);
	const state = JSON.parse(readFileSync("state"));
	const save = (running) =>
		writeFileSync("state", JSON.stringify({ ...state, running }));
	const record = (line) => appendFileSync("events", `${line}\n`);
	const services = ["postgres", "redis", "web", "worker", "ingress"];
	const id = (name) => String(1 + services.indexOf(name)).repeat(64);
	const name = (token) => services.find((s) => id(s) === token);
	if (args[0] === "context") return console.log("unix:///var/run/docker.sock");
	if (args[0] === "info")
		return console.log(
			JSON.stringify({
				OperatingSystem: "Docker Desktop",
				SecurityOptions: [],
				OSType: "linux",
				Architecture: "amd64",
				ServerVersion: "28.0.0",
				MemTotal: 8 * 1024 ** 3,
			}),
		);
	if (args[0] === "run") {
		assert.equal(arg("--network"), "none");
		assert.equal(
			args[args.indexOf("deploy/local-cpu-eval/config.mjs") + 3],
			process.platform === "darwin"
				? "darwin"
				: /microsoft/i.test(readFileSync("/proc/version", "utf8"))
					? "wsl"
					: "linux",
		);
		assert.ok(args.includes("--read-only"));
		const { run } = await import("./config.mjs");
		try {
			process.stdout.write(
				run(args.slice(args.indexOf("deploy/local-cpu-eval/config.mjs") + 1)),
			);
		} catch (err) {
			console.error(err.message);
			process.exitCode = 2;
		}
		return;
	}
	if (args[0] === "stop") {
		const service = name(args.at(-1));
		if (service === "worker") assert.equal(arg("--timeout"), "120");
		record(`stop ${service}`);
		return save(state.running.filter((s) => s !== service));
	}
	if (args[0] === "start") {
		record("restore");
		return save([...new Set([...state.running, ...args.slice(1).map(name)])]);
	}
	if (args[0] === "inspect")
		return console.log(
			JSON.stringify({
				Status: "exited",
				OOMKilled: false,
				ExitCode:
					state.fail === "exit" && name(args.at(-1)) === "worker" ? 137 : 0,
			}),
		);
	assert.equal(args[0], "compose");
	if (args[1] === "version") return console.log("2.35.0");
	assert.match(arg("-p"), /^bitovp-local-[0-9a-f]{8}$/);
	assert.equal(arg("--env-file"), `${process.cwd()}/.env`);
	if (args.includes("config") || args.includes("build")) return;
	if (args.includes("ps")) {
		if (args.includes("--quiet")) {
			assert.equal(args.at(-1), "ingress");
			return;
		}
		for (const service of state.running) {
			const ingress = service === "ingress";
			const restarting = ingress && /^(restart|wait|wrong)/.test(state.fail);
			const unhealthy =
				state.fail === `unhealthy-${service}` ||
				(state.fail === "wait-unhealthy" && service === "worker");
			console.log(
				JSON.stringify({
					ID: ingress && state.fail === "wrong-id" ? "bad-id" : id(service),
					Project:
						ingress && state.fail === "wrong-project" ? "other" : arg("-p"),
					Service: service,
					State:
						restarting ||
						(service === "worker" && state.fail === "worker-restart")
							? "restarting"
							: "running",
					Health: unhealthy ? "unhealthy" : "healthy",
				}),
			);
		}
		return;
	}
	if (args.includes("up")) {
		assert.ok(args.includes("--no-build") && args.includes("--wait"));
		const quick = args.includes("--profile");
		if (quick && state.fail.startsWith("wait")) process.exitCode = 1;
		record(quick ? "up quick" : "up local");
		return save(
			quick && state.fail !== "wait-missing" ? services : services.slice(0, 4),
		);
	}
	if (args.includes("down")) {
		assert.ok(!args.includes("--volumes"));
		record("down");
		return save([]);
	}
	if (args.includes("rm")) {
		assert.equal(arg("--profile"), "quick-tunnel");
		return record("remove ingress");
	}
	if (args.includes("logs"))
		return console.log(
			"private line\n[auth] setup-code: example (valid 60 minutes; enter it at /setup)",
		);
	assert.ok(
		args.includes("run") && args.includes("--no-deps") && args.includes("-T"),
	);
	if (args.at(-2) === "probe") {
		if (["probe", "probe-busy", "restart-probe"].includes(state.fail)) {
			process.exitCode = 1;
			return console.log("ERROR PUBLIC_HEALTH_FAILED");
		}
		return console.log("PROBE_OK https://example.trycloudflare.com");
	}
	if (args.at(-2) === "off") return console.log("OFF_OK");
	assert.equal(args.at(-1), "stop");
	if (
		state.fail === "busy" ||
		(state.fail === "probe-busy" && state.running.includes("ingress"))
	) {
		process.exitCode = 3;
		return console.log('BLOCKED {"LiveChannel":1}');
	}
	const { createInterface } = await import("node:readline");
	const commands = createInterface({ input: process.stdin });
	console.log("FENCE_READY");
	for await (const line of commands) {
		if (line === "RELEASE_AND_RESCAN") {
			record("rescan");
			if (state.fail === "rescan") {
				process.exitCode = 3;
				console.log('BLOCKED {"EncodingJob":1}');
			} else console.log("RESCAN_OK");
			process.stdin.destroy();
			return;
		}
		assert.equal(line, "VERIFY");
		if (
			state.fail === "lock-lost" &&
			!JSON.parse(readFileSync("state")).running.includes("web")
		) {
			console.log("LOCK_LOST");
			process.exitCode = 1;
			process.stdin.destroy();
			return;
		}
		console.log("VERIFIED");
	}
}

const shell =
	process.platform === "win32"
		? null
		: spawnSync("which", ["pwsh"], { encoding: "utf8" }).stdout?.trim();
const options = { skip: !shell && "requires pwsh and a POSIX mock executable" };
function fixture(t) {
	const dir = mkdtempSync(join(import.meta.dirname, ".env.cli test "));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = (p) => join(dir, p);
	mkdirSync(file("scripts"));
	copyFileSync(
		join(import.meta.dirname, "../../scripts/local-cpu.ps1"),
		file("scripts/local-cpu.ps1"),
	);
	copyFileSync(join(import.meta.dirname, "config.mjs"), file("config.mjs"));
	writeFileSync(
		file("docker"),
		`#!/usr/bin/env node\n(${mockDocker.toString()})();\n`,
		{ mode: 0o700 },
	);
	symlinkSync(process.execPath, file("node"));
	const read = (p) => readFileSync(file(p), "utf8");
	let state = { running: [] };
	function run(command, status = 0, fail = "") {
		writeFileSync(file("state"), JSON.stringify({ ...state, fail }));
		writeFileSync(file("events"), "");
		const result = spawnSync(
			shell,
			[
				"-NoProfile",
				"-NonInteractive",
				"-File",
				file("scripts/local-cpu.ps1"),
				...command.split(" "),
			],
			{
				cwd: dirname(dir),
				env: {
					PATH: dir,
					HOME: dir,
					COMPOSE_PROFILES: "quick-tunnel",
					PUBLIC_BASE_URL: "http://wrong",
					BITOVP_LOCAL_GPU_ENABLED: "true",
					AUTH_MODE: "none",
					DOCKER_HOST: "tcp://invalid",
				},
				encoding: "utf8",
				timeout: 30000,
			},
		);
		assert.equal(result.status, status, result.stderr);
		state = JSON.parse(read("state"));
		return {
			stdout: result.stdout,
			stderr: result.stderr,
			events: read("events").trim().split("\n"),
		};
	}
	return { run, read, file, active: () => state.running };
}
test(
	"PowerShell 7 isolates settings, rolls back failed switches and gates down on clean exits and a final rescan",
	options,
	(t) => {
		const { run, file, read, active } = fixture(t);
		run("init --port 3750");
		const original = read(".env");
		assert.ok(/^PUBLIC_BASE_URL=http:\/\/localhost:3750$/m.test(original));
		for (const name of [".env", ".env.migrate"]) {
			assert.equal(statSync(file(name)).mode & 0o777, 0o600);
			assert.doesNotMatch(read(name), /\r|\uFEFF/);
		}
		run("init", 1);
		writeFileSync(file(".env"), `${original}COMPOSE_PROFILES=quick-tunnel\n`);
		run("doctor", 1);
		writeFileSync(file(".env"), original);
		mkdirSync(file(".env.local-cpu.lock"));
		run("up", 1);
		rmSync(file(".env.local-cpu.lock"), { recursive: true });
		assert.deepEqual(run("up -Build").events, ["remove ingress", "up local"]);
		assert.equal(run("setup-code").stdout.trim(), "example");
		run("webhook enable", 1, "probe");
		assert.ok(read(".env") === original);
		assert.deepEqual(active(), ["postgres", "redis", "web", "worker"]);
		run("webhook enable");
		assert.deepEqual(run("webhook enable").events, [""]);
		assert.deepEqual(run("down", 3, "busy").events, [""]);
		assert.deepEqual(run("down", 1, "lock-lost").events, [
			"stop web",
			"restore",
		]);
		assert.deepEqual(run("down", 1, "exit").events, [
			"stop web",
			"stop worker",
			"restore",
		]);
		assert.deepEqual(run("down", 3, "rescan").events, [
			"stop web",
			"stop worker",
			"stop ingress",
			"rescan",
			"restore",
		]);
		assert.deepEqual(run("webhook disable").events, [
			"stop web",
			"stop worker",
			"stop ingress",
			"rescan",
			"remove ingress",
			"up local",
		]);
		assert.deepEqual(run("down").events, [
			"stop web",
			"stop worker",
			"rescan",
			"down",
		]);
		run("up");
		run("webhook enable", 3, "probe-busy");
		assert.ok(read(".env.local-cpu.recovery") === original);
		assert.ok(active().includes("ingress"));
		run("webhook recover", 3, "busy");
		assert.ok(read(".env.local-cpu.recovery") === original);
		const tunnel = read(".env");
		writeFileSync(file(".env.local-cpu.recovery"), tunnel);
		run("webhook recover", 1, "probe");
		assert.equal(read(".env.local-cpu.recovery"), tunnel);
		run("webhook recover --disable");
		assert.ok(!active().includes("ingress"));
		assert.ok(read(".env") === original);
		assert.equal(existsSync(file(".env.local-cpu.recovery")), false);
		run("webhook disable");
	},
);

test(
	"PowerShell 7 refuses an unprotected checkout before publishing credentials or using existing files",
	options,
	(t) => {
		const { run, file, read } = fixture(t);
		const script = file("scripts/local-cpu.ps1");
		const original = read("scripts/local-cpu.ps1");
		// Simulate a filesystem where chmod reports success without enforcing 0600.
		writeFileSync(script, original.replace("@('600', $tmp)", "@('644', $tmp)"));
		assert.match(run("init", 1).stderr, /600/);
		assert.ok(!existsSync(file(".env")) && !existsSync(file(".env.migrate")));
		// Keep all writes in the fixture. Only pass the simulated path to the guard.
		writeFileSync(
			script,
			original.replace(
				"Assert-ProjectPath $Platform $Root",
				"Assert-ProjectPath 'wsl' '/mnt/C/project'",
			),
		);
		assert.match(run("init", 1).stderr, /WSL home/);
		assert.ok(!existsSync(file(".env")) && !existsSync(file(".env.migrate")));
		writeFileSync(script, original);
		run("init");
		for (const name of [".env", ".env.migrate"]) {
			chmodSync(file(name), 0o640);
			assert.match(run("up", 1).stderr, /600/);
			chmodSync(file(name), 0o600);
		}
	},
);
test(
	"PowerShell 7 guards unhealthy services but lets a restarting tunnel be stopped, rolled back or disabled",
	options,
	(t) => {
		const { run, active } = fixture(t);
		run("init");
		run("up");
		for (const fail of [
			"unhealthy-web",
			"unhealthy-worker",
			"worker-restart",
		]) {
			assert.deepEqual(run("webhook enable", 1, fail).events, [""]);
		}
		assert.deepEqual(
			run("webhook enable", 1, "restart-probe").events.slice(-3),
			["rescan", "remove ingress", "up local"],
		);
		run("webhook enable");
		for (const fail of ["wrong-project", "wrong-id"]) {
			assert.deepEqual(run("down", 1, fail).events, [""]);
		}
		assert.ok(
			run("webhook disable", 0, "restart").events.includes("stop ingress"),
		);
		run("webhook enable");
		assert.ok(run("down", 0, "restart").events.includes("stop ingress"));
		assert.deepEqual(active(), []);
		const incomplete = run("up", 1, "wait-unhealthy");
		assert.deepEqual(incomplete.events, ["up quick"]);
		run("down", 0, "restart");
		assert.deepEqual(run("up", 1, "wait-missing").events, [
			"up quick",
			"stop web",
			"stop worker",
			"rescan",
			"remove ingress",
			"up local",
		]);
		run("webhook enable");
		run("down");
		assert.deepEqual(run("up", 1, "wait").events, [
			"up quick",
			"stop web",
			"stop worker",
			"stop ingress",
			"rescan",
			"remove ingress",
			"up local",
		]);
		assert.deepEqual(active(), ["postgres", "redis", "web", "worker"]);
	},
);
