import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

// Executed as a separate CLI. Each invocation sees the current project and
// fixture state, including the FIFO conversation with the long-lived helper.
async function docker() {
	const assert = (await import("node:assert/strict")).default;
	const fs = await import("node:fs");
	const { setTimeout: pause } = await import("node:timers/promises");
	const args = process.argv.slice(2);
	const flag = (name) => args[args.indexOf(name) + 1];
	const record = (event) => fs.appendFileSync("events", `${event}\n`);
	const read = (file) => fs.readFileSync(file, "utf8");
	const events = () => read("events").trim().split("\n");
	const { fail, running } = JSON.parse(read("scenario"));
	const save = (services) => {
		fs.writeFileSync("next", JSON.stringify({ fail, running: services }));
		fs.renameSync("next", "scenario");
	};
	const services = [
		"postgres",
		"redis",
		"web",
		"worker",
		"ingress",
		"lan-gateway",
	];
	const id = (name) => String(services.indexOf(name) + 1).repeat(64);
	const service = services.find((name) => id(name) === args.at(-1));
	for (const key of Object.keys(JSON.parse(read("poison")))) {
		assert.ok(!(key in process.env), `unexpected inherited key ${key}`);
	}
	if (args[0] === "context") return console.log("unix:///no-socket");
	if (args[0] === "info")
		return console.log(
			JSON.stringify({
				OperatingSystem: "Docker Desktop",
				OSType: "linux",
				Architecture: "arm64",
				SecurityOptions: [],
				ServerVersion: "28.0.0",
				MemTotal: 8 * 1024 ** 3,
			}),
		);
	if (args[0] === "run") {
		assert.equal(flag("--network"), "none");
		assert.ok(args.includes("--read-only"));
		const config = "deploy/local-cpu-eval/config.mjs";
		const start = args.indexOf(config);
		assert.ok(start > 0);
		if (args[start + 1] === "init") record("config init");
		// Never access any real key path, not even on a failed preflight.
		if (args[start + 1] === "cert") return record("config cert");
		const { run } = await import(`../${config}`);
		try {
			process.stdout.write(run(args.slice(start + 1)));
		} catch {
			console.error("Invalid configuration");
			process.exitCode = 2;
		}
		return;
	}
	if (args[0] === "compose" && args[1] === "version")
		return console.log("2.35.0");
	const env = read(".env");
	const project = /^COMPOSE_PROJECT_NAME=(.+)$/m.exec(env)[1];
	const quick = env.includes("INGRESS_MODE=quick-tunnel\n");
	if (args[0] === "volume") return record("volume");
	if (args[0] === "ps") {
		assert.ok(args.includes(`label=com.docker.compose.project=${project}`));
		const target = services.find((s) =>
			args.includes(`label=com.docker.compose.service=${s}`),
		);
		if (!target) {
			assert.ok(
				!args.some((a) => a.startsWith("label=com.docker.compose.service=")),
			);
			for (const s of running) console.log(id(s));
			if (
				fail === "extra" ||
				(fail === "extra-late" && events().includes("rescan"))
			)
				console.log("f".repeat(64));
			return;
		}
		if (
			(fail === `ps-error-${target}` || fail === `ps-many-${target}`) &&
			!events().includes(`ps ${target}`)
		) {
			record(`ps ${target}`);
			if (fail.startsWith("ps-error-")) process.exitCode = 1;
			else console.log(`${id(target)}\n${"f".repeat(64)}`);
			return;
		}
		if (running.includes(target)) console.log(id(target));
		return;
	}
	if (args[0] === "logs") {
		assert.equal(service, "web");
		return console.log(
			"private-log-line\n[auth] setup-code: example (valid 60 minutes; enter it at /setup)",
		);
	}
	if (args[0] === "stop") {
		assert.ok(running.includes(service));
		assert.ok(!["postgres", "redis"].includes(service));
		if (service === "worker") assert.equal(flag("-t"), "120");
		record(`stop ${service}`);
		if (service === "worker" && fail === "lost") {
			// Keep Docker stop in flight until the wrapper sees LOCK_LOST.
			for (let i = 0; i < 600 && !events().includes("lost"); i++)
				await pause(10);
			record("settled");
		}
		return save(running.filter((s) => s !== service));
	}
	if (args[0] === "inspect") {
		assert.ok(service);
		if (args.some((arg) => arg.includes("State.Running"))) {
			if (service === "ingress" && fail === "ingress-restarting") {
				record("wait for restarting ingress");
				return console.log("stopped");
			}
			assert.ok(running.includes(service));
			return console.log(service === "ingress" ? "running" : "healthy");
		}
		assert.ok(!running.includes(service));
		if (service === "worker") {
			if (fail === "oom") return console.log("exited true 0");
			if (["1", "137"].includes(fail))
				return console.log(`exited false ${fail}`);
		}
		return console.log(
			service === "web" ? "exited false 143" : "exited false 0",
		);
	}
	if (args[0] === "start") {
		assert.ok(service && !running.includes(service));
		record(`start ${service}`);
		return save([...running, service]);
	}
	assert.equal(args[0], "compose");
	assert.match(project, /^bitovp-local-[a-f0-9]{8}$/);
	assert.equal(flag("-p"), project);
	assert.equal(flag("--project-directory"), process.cwd());
	assert.equal(flag("--env-file"), `${process.cwd()}/.env`);
	assert.ok(
		args.includes("deploy/local-cpu-eval/docker-compose.local-cpu.yml"),
	);
	assert.ok(!args.includes("-v") && !args.includes("--volumes"));
	if (args.includes("config")) {
		assert.ok(args.includes("--quiet"));
		return;
	}
	if (args.includes("ps")) return;
	if (args.includes("build")) return record("build");
	if (args.includes("down")) {
		record("down");
		return save([]);
	}
	if (args.includes("rm")) {
		assert.ok(args.includes("ingress") && args.includes("quick-tunnel"));
		record("remove ingress");
		return save(running.filter((s) => s !== "ingress"));
	}
	if (args.includes("up")) {
		assert.equal(args.includes("quick-tunnel"), quick);
		assert.ok(args.includes("--wait"));
		record(quick ? "up tunnel" : "up local");
		const selected = services.slice(0, quick ? 5 : 4);
		const lan = env.includes("LOCAL_CPU_PROFILE=lan-tls\n");
		assert.equal(
			args.includes("deploy/local-cpu-eval/docker-compose.lan-tls.yml"),
			lan,
		);
		if (lan) selected.push("lan-gateway");
		if (quick && fail.startsWith("startup-")) {
			process.exitCode = 1;
			if (fail === "startup-no-tunnel")
				return save(selected.filter((s) => s !== "ingress"));
			return save(selected.filter((s) => s !== "worker"));
		}
		return save(selected);
	}
	assert.ok(
		args.includes("run") && args.includes("--no-deps") && args.includes("-T"),
	);
	assert.equal(flag("--pull"), "never");
	assert.equal(flag("--workdir"), "/app/apps/worker");
	const helper = args.indexOf(
		"/app/deploy/local-cpu-eval/local-safe-stop-helper.mjs",
	);
	assert.ok(helper > 0);
	assert.deepEqual(args.slice(helper - 4, helper), [
		"worker",
		"node",
		"--import",
		"tsx",
	]);
	const mode = args[helper + 1];
	if (mode === "status") return console.log('{"registrations":{"ACTIVE":1}}');
	if (mode === "probe" || mode === "off") {
		assert.equal(quick, mode === "probe");
		assert.match(args.at(-1), /^\d+$/);
		record(mode);
		if (mode === "probe" && fail.startsWith("probe")) {
			process.exitCode = 1;
			return console.log("ERROR PUBLIC_HEALTH_FAILED");
		}
		return console.log(
			quick ? "PROBE_OK https://test.trycloudflare.com" : "OFF_OK",
		);
	}
	assert.equal(mode, "stop");
	const rollback = events().includes("probe");
	if (fail === "busy" || (rollback && fail === "probe-busy")) {
		record("blocked");
		process.exitCode = 3;
		return console.log('BLOCKED {"LiveChannel":1}');
	}
	const { createInterface } = await import("node:readline");
	const input = createInterface({ input: process.stdin });
	record("fence");
	console.log("FENCE_READY");
	for await (const line of input) {
		if (line === "RELEASE_AND_RESCAN") {
			record("rescan");
			if (fail === "late" || (rollback && fail === "probe-late")) {
				process.exitCode = 3;
				console.log('BLOCKED {"EncodingJob":1}');
			} else console.log("RESCAN_OK");
			process.stdin.destroy();
			return;
		}
		if (line === "ABORT") {
			process.exitCode = 1;
			console.log("LOCK_LOST");
			process.stdin.destroy();
			return;
		}
		assert.equal(line, "VERIFY");
		if (fail === "lost" && events().includes("stop worker")) {
			record("lost");
			process.exitCode = 1;
			console.log("LOCK_LOST");
			process.stdin.destroy();
			return;
		}
		console.log("VERIFIED");
	}
	process.exitCode = 1;
}

const options = {
	skip: process.platform === "win32" && "requires POSIX Bash and FIFOs",
};
const source = resolve(import.meta.dirname, "../..");
const local = ["postgres", "redis", "web", "worker"];
const quick = [...local, "ingress"];

function project(t, profile = "local", badStat = false) {
	const temporary = realpathSync(mkdtempSync(join(tmpdir(), "bitovp bash ")));
	t.after(() => rmSync(temporary, { recursive: true, force: true }));
	const dir = join(temporary, "checkout");
	mkdirSync(dir);
	const file = (p) => join(dir, p);
	const read = (p) => readFileSync(file(p), "utf8");
	const write = (p, text) => writeFileSync(file(p), text);
	mkdirSync(file("scripts"));
	mkdirSync(file("deploy/local-cpu-eval"), { recursive: true });
	for (const name of [
		"scripts/local-cpu.sh",
		"deploy/local-cpu-eval/config.mjs",
	])
		copyFileSync(join(source, name), file(name));
	write("SOURCE_REVISION", `${"7".repeat(40)}\n`);
	const poison = {
		COMPOSE_PROFILES: "quick-tunnel",
		COMPOSE_FILE: "old.yml",
		COMPOSE_PROJECT_NAME: "old",
		COMPOSE_DATABASE_URL: "wrong",
		BITOVP_LOCAL_GPU_ENABLED: "true",
		AUTH_MODE: "none",
		INGRESS_MODE: "static",
		DOCKER_HOST: "tcp://wrong",
		DOCKER_CONTEXT: "remote",
		PUBLIC_BASE_URL: "http://wrong",
	};
	write("poison", JSON.stringify(poison));
	// Allow only the fake CLI, Node and the shell utilities used by the wrapper.
	// No installed Docker CLI can be found even if the fixture breaks.
	mkdirSync(file("bin"));
	for (const command of "bash dirname basename env grep sed stat uname awk mkfifo mkdir chmod ln cat tr rm rmdir cp mv date tail sort paste wc".split(
		" ",
	)) {
		if (command === "stat" && badStat) {
			writeFileSync(
				file("bin/stat"),
				`#!/bin/sh
case "$1 $2" in "-f %Lp"|"-c %a") ;; *) exit 2 ;; esac
[ ! -d "$3" ] || { echo 700; exit; }
echo stat >>events
[ -f "$3" ] && [ ! -s "$3" ] || { echo nonempty >>events; exit 2; }
${badStat === "error" ? "exit 1" : "echo 666"}
`,
				{ mode: 0o700 },
			);
			continue;
		}
		const path = ["/usr/bin", "/bin"]
			.map((p) => join(p, command))
			.find(existsSync);
		symlinkSync(path, file(`bin/${command}`));
	}
	symlinkSync(process.execPath, file("bin/node"));
	writeFileSync(
		file("bin/docker"),
		`#!/usr/bin/env node\n(${docker.toString()})();\n`,
		{ mode: 0o700 },
	);
	// Keep the real background stop process and pipe I/O, shorten only the poll.
	writeFileSync(file("bin/sleep"), "#!/bin/sh\n/bin/sleep 0.03\n", {
		mode: 0o700,
	});
	let running = [];
	let secrets = [];
	function run(command, fail = "") {
		if (fail === "ingress-missing")
			running = running.filter((s) => s !== "ingress");
		if (fail === "gateway-missing")
			running = running.filter((s) => s !== "lan-gateway");
		write("scenario", JSON.stringify({ running, fail }));
		write("events", "");
		const result = spawnSync(
			"/bin/bash",
			[file("scripts/local-cpu.sh"), ...command.split(" ")],
			{
				cwd: dir,
				env: { PATH: file("bin"), HOME: dir, ...poison },
				encoding: "utf8",
				timeout: 30000,
			},
		);
		assert.equal(
			result.signal,
			null,
			`shell timeout on ${command} (${fail}) events ${read("events")}`,
		);
		if (!secrets.length && existsSync(file(".env"))) {
			secrets = Array.from(
				(read(".env") + read(".env.migrate")).matchAll(
					/^(?:MASTER_KEY|AUTH_SESSION_SECRET|POSTGRES_PASSWORD|RUNTIME_DATABASE_PASSWORD)=(.*)$/gm,
				),
				(m) => m[1],
			);
			assert.equal(secrets.length, 4);
		}
		const output = result.stdout + result.stderr;
		for (const value of secrets)
			assert.ok(!output.includes(value), "secret exposed");
		assert.doesNotMatch(output, /private-log-line/);
		assert.ok(!existsSync(file(".env.local-cpu.lock")), "stale lock");
		running = JSON.parse(read("scenario")).running;
		return {
			output,
			events: read("events").trim().split("\n").filter(Boolean),
			running: [...running].sort(),
			code: result.status,
		};
	}
	if (badStat) return { run, file };
	const lan = profile === "lan-tls";
	if (lan) {
		for (const [name, line] of [
			["ifconfig", "inet 192.168.1.40 netmask 0xffffff00"],
			["ip", "1: eth0 inet 192.168.1.40/24"],
		]) {
			writeFileSync(file(`bin/${name}`), `#!/bin/sh\necho '${line}'\n`, {
				mode: 0o700,
			});
		}
	}
	const init = run(
		lan
			? "init --profile lan-tls --lan-host bitovp.lan --lan-bind-ip 192.168.1.40 --lan-cidrs 192.168.1.0/24 --host-fw-confirmed --webhook"
			: `init --port 3750 --profile ${profile}`,
	);
	assert.equal(init.code, 0, init.output);
	return { file, read, write, run, original: read(".env") };
}

test(
	"Bash isolates the parent environment and rejects unsafe settings before starting services",
	options,
	(t) => {
		const { run, file, read, write, original } = project(t);
		assert.ok(original.includes("PUBLIC_BASE_URL=http://localhost:3750\n"));
		assert.ok(
			original.includes("AUTH_MODE=users\n") &&
				!original.includes("COMPOSE_PROFILES"),
		);
		assert.ok(original.includes("BITOVP_LOCAL_GPU_ENABLED=false\n"));
		for (const name of [".env", ".env.migrate"])
			assert.equal(statSync(file(name)).mode & 0o777, 0o600);
		const admin = read(".env.migrate");
		assert.notEqual(run("init").code, 0);
		assert.ok(read(".env") === original && read(".env.migrate") === admin);
		for (const [name, body] of [
			[".env", `${original}COMPOSE_PROFILES=quick-tunnel\n`],
			[".env", original.replace("INGRESS_MODE=none", "INGRESS_MODE=static")],
			[".env", original.replaceAll("\n", "\r\n")],
			[".env", `${original}WEB_PORT=3101\n`],
			[
				".env",
				original.replace(
					/^LOCAL_CPU_DIRECTORY=.+/m,
					"LOCAL_CPU_DIRECTORY=other",
				),
			],
			[".env.migrate", admin.replace(/^MIGRATION_DATABASE_URL=.+\n/m, "")],
			[
				".env.migrate",
				admin.replace(
					/^RUNTIME_DATABASE_PASSWORD=.+/m,
					`RUNTIME_DATABASE_PASSWORD=${"0".repeat(64)}`,
				),
			],
		]) {
			write(name, body);
			const result = run("up --build");
			assert.notEqual(result.code, 0);
			assert.deepEqual(result.events, []);
			write(name, name === ".env" ? original : admin);
		}
		chmodSync(file(".env"), 0o644);
		assert.notEqual(run("doctor").code, 0);
		chmodSync(file(".env"), 0o600);
		assert.equal(run("doctor").code, 0);
		const up = run("up --build");
		assert.equal(up.code, 0, up.output);
		assert.deepEqual(up.events, ["remove ingress", "build", "up local"]);
		assert.equal(run("setup-code").output.trim(), "example");
	},
);

test(
	"busy stop and Webhook switch leave the old settings and every running container alone",
	options,
	(t) => {
		const { run, read, original } = project(t, "quick-tunnel");
		const up = run("up");
		assert.equal(up.code, 0, up.output);
		for (const command of ["down", "webhook disable"]) {
			const result = run(command, "busy");
			assert.equal(result.code, 3, result.output);
			assert.match(result.output, /BLOCKED .*LiveChannel/);
			assert.deepEqual(result.events, ["blocked"]);
			assert.deepEqual(
				result.running,
				[...quick].sort(),
				`${result.output} events ${result.events.join(",")}`,
			);
			assert.ok(read(".env") === original);
		}
	},
);

test(
	"shutdown restores just the interrupted services on bad exit, OOM, lost fence or late work",
	options,
	(t) => {
		const { run } = project(t, "quick-tunnel");
		const up = run("up");
		assert.equal(up.code, 0, up.output);
		const extra = run("down", "extra");
		assert.notEqual(extra.code, 0);
		assert.deepEqual(extra.events, []);
		assert.deepEqual(extra.running, [...quick].sort());
		for (const fail of ["1", "137", "oom", "lost", "late", "extra-late"]) {
			const result = run("down", fail);
			assert.equal(result.code, fail === "late" ? 3 : 1, result.output);
			assert.deepEqual(
				result.running,
				[...quick].sort(),
				`${result.output} events ${result.events.join(",")}`,
			);
			assert.deepEqual(result.events, [
				"fence",
				"stop web",
				"stop worker",
				...(fail === "lost" ? ["lost", "settled"] : []),
				...(fail.endsWith("late")
					? ["stop ingress", "rescan", "start ingress"]
					: []),
				"start worker",
				"start web",
			]);
		}
		const down = run("down");
		assert.equal(down.code, 0, down.output);
		assert.deepEqual(down.events, [
			"fence",
			"stop web",
			"stop worker",
			"stop ingress",
			"rescan",
			"down",
		]);
		assert.deepEqual(down.running, []);
	},
);

test(
	"a failed tunnel probe restores the exact old settings and services under a fresh fence",
	options,
	(t) => {
		const { run, read, original } = project(t);
		assert.equal(run("up").code, 0);
		const result = run("webhook enable", "probe");
		assert.notEqual(result.code, 0);
		assert.ok(read(".env") === original, "old settings were not restored");
		assert.deepEqual(result.running, [...local].sort());
		assert.deepEqual(result.events, [
			"fence",
			"stop web",
			"stop worker",
			"rescan",
			"up tunnel",
			"probe",
			"fence",
			"stop web",
			"stop worker",
			"stop ingress",
			"rescan",
			"remove ingress",
			"up local",
			"off",
		]);
		assert.equal(run("webhook enable").code, 0);
		const disabled = run("webhook disable");
		assert.equal(disabled.code, 0, disabled.output);
		assert.ok(disabled.events.includes("remove ingress"));
		assert.match(disabled.output, /Settings > Webhooks/);
		assert.ok(read(".env") === original);
	},
);

test(
	"rollback defers on new work without losing the running services or the original configuration",
	options,
	(t) => {
		for (const fail of ["probe-busy", "probe-late"]) {
			const { run, file, read, write, original } = project(t);
			assert.equal(run("up").code, 0);
			const result = run("webhook enable", fail);
			assert.notEqual(result.code, 0);
			assert.ok(existsSync(file(".env.local-cpu.recovery")));
			assert.ok(read(".env.local-cpu.recovery") === original);
			assert.equal(
				statSync(file(".env.local-cpu.recovery")).mode & 0o777,
				0o600,
			);
			const retry = run("webhook disable");
			assert.notEqual(retry.code, 0);
			assert.deepEqual(retry.events, []);
			assert.ok(read(".env.local-cpu.recovery") === original);
			assert.ok(read(".env").includes("INGRESS_MODE=quick-tunnel"));
			assert.deepEqual(
				result.running,
				[...quick].sort(),
				`${result.output} events ${result.events.join(",")}`,
			);
			assert.ok(!result.events.includes("down"));
			const backup = ".env.local-cpu.recovery";
			const interrupted = read(".env");
			write(backup, original + "UNEXPECTED_CONFIG=1\n");
			const corrupt = run("webhook recover");
			assert.notEqual(corrupt.code, 0);
			assert.deepEqual(corrupt.events, []);
			write(backup, original);
			assert.equal(run("webhook recover", "busy").code, 3);
			assert.equal(read(".env"), interrupted);
			assert.equal(read(backup), original);
			// A previous tunnel may no longer be reachable. Keep the snapshot
			// through another failed probe, then explicitly recover to L1.
			if (fail === "probe-late") {
				write(backup, interrupted);
				assert.notEqual(run("webhook recover", "probe").code, 0);
				assert.equal(read(backup), interrupted);
			}
			const restored = run(
				fail === "probe-late" ? "webhook recover --disable" : "webhook recover",
			);
			assert.equal(restored.code, 0, restored.output);
			assert.equal(read(".env"), original);
			assert.deepEqual(restored.events.slice(-4), [
				"rescan",
				"remove ingress",
				"up local",
				"off",
			]);
			assert.equal(existsSync(file(backup)), false);
			assert.equal(run("webhook disable").code, 0);
			const rollback = result.events.slice(result.events.indexOf("probe") + 1);
			assert.deepEqual(
				rollback,
				fail === "probe-busy"
					? ["blocked"]
					: [
							"fence",
							"stop web",
							"stop worker",
							"stop ingress",
							"rescan",
							"start ingress",
							"start worker",
							"start web",
						],
			);
		}
	},
);

test(
	"LAN and tunnel stay up on a busy scan and stop only after the application on a clean run",
	options,
	(t) => {
		const { run } = project(t, "lan-tls");
		const up = run("up");
		assert.equal(up.code, 0, up.output);
		const blocked = run("down", "busy");
		assert.equal(blocked.code, 3, blocked.output);
		assert.deepEqual(blocked.running, [...quick, "lan-gateway"].sort());
		assert.deepEqual(blocked.events, ["blocked"]);
		const down = run("down");
		assert.equal(down.code, 0, down.output);
		assert.deepEqual(down.events, [
			"fence",
			"stop web",
			"stop worker",
			"stop lan-gateway",
			"stop ingress",
			"rescan",
			"down",
		]);
		assert.deepEqual(down.running, []);
	},
);

test(
	"Bash rejects a failed or ambiguous service lookup before building or replacing certificates",
	options,
	(t) => {
		for (const service of ["worker", "lan-gateway"]) {
			const lan = service === "lan-gateway";
			const { run, read, write, original } = project(
				t,
				lan ? "lan-tls" : "local",
			);
			if (lan) {
				write("../chain.pem", "synthetic certificate");
				write("../key.pem", "synthetic key");
			}
			for (const problem of ["error", "many"]) {
				const command = lan
					? "lan-cert import ../chain.pem ../key.pem"
					: "up --build";
				const result = run(command, `ps-${problem}-${service}`);
				assert.notEqual(result.code, 0);
				assert.deepEqual(result.events, [`ps ${service}`]);
				assert.deepEqual(result.running, []);
				assert.ok(read(".env") === original);
			}
		}
	},
);

test(
	"Bash requires a successful 0600 check on an empty file before generating secrets",
	options,
	(t) => {
		for (const badStat of ["mode", "error"]) {
			const { run, file } = project(t, "local", badStat);
			const result = run("init");
			assert.notEqual(result.code, 0);
			assert.deepEqual(result.events, ["stat"]);
			assert.ok(!existsSync(file(".env")));
			assert.ok(!existsSync(file(".env.migrate")));
		}
	},
);

test(
	"an unavailable LAN gateway prevents switching even if the tunnel is running",
	options,
	(t) => {
		const { run, read, original } = project(t, "lan-tls");
		assert.equal(run("up").code, 0);
		const result = run("webhook disable", "gateway-missing");
		assert.equal(result.code, 1, result.output);
		assert.ok(read(".env") === original);
		assert.deepEqual(result.events, []);
		assert.deepEqual(result.running, [...quick].sort());
	},
);

test(
	"one failed or ambiguous lookup cannot disable a working tunnel after startup",
	options,
	(t) => {
		for (const state of ["ps-error-ingress", "ps-many-ingress"]) {
			const { run, read, original } = project(t, "quick-tunnel");
			const result = run("up", state);
			assert.equal(result.code, 1, result.output);
			assert.deepEqual(result.events, ["build", "up tunnel", "ps ingress"]);
			assert.ok(read(".env") === original);
			assert.deepEqual(result.running, [...quick].sort());
		}
	},
);

test(
	"initial Compose failure falls back to polling only for an isolated tunnel failure",
	options,
	(t) => {
		for (const state of ["startup-no-tunnel", "startup-no-worker"]) {
			const { run, read, original } = project(t, "quick-tunnel");
			const result = run("up --build", state);
			assert.equal(result.code, 1, result.output);
			if (state === "startup-no-worker") {
				assert.deepEqual(result.events, ["build", "up tunnel"]);
				assert.ok(read(".env") === original);
				continue;
			}
			assert.deepEqual(result.events, [
				"build",
				"up tunnel",
				"fence",
				"stop web",
				"stop worker",
				"rescan",
				"up local",
				"remove ingress",
				"off",
			]);
			assert.deepEqual(result.running, [...local].sort());
			assert.match(result.output, /Using polling/);
			assert.ok(read(".env").includes("INGRESS_MODE=none\n"));
		}
	},
);

test(
	"Webhook disable fences an otherwise healthy installation when the tunnel has exited or is restarting",
	options,
	(t) => {
		for (const state of ["ingress-missing", "ingress-restarting"]) {
			const { run, read } = project(t, "quick-tunnel");
			assert.equal(run("up").code, 0);
			const result = run("webhook disable", state);
			assert.equal(result.code, 0, result.output);
			assert.deepEqual(result.events, [
				"fence",
				"stop web",
				"stop worker",
				...(state === "ingress-restarting" ? ["stop ingress"] : []),
				"rescan",
				"up local",
				"remove ingress",
				"off",
			]);
			assert.deepEqual(result.running, [...local].sort());
			assert.ok(read(".env").includes("INGRESS_MODE=none\n"));
		}
	},
);
