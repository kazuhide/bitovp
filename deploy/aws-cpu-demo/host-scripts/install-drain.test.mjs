import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	ensureStores,
	quiesceCandidate,
	transition,
} from "./install-drain.mjs";
import { drainFile, safeStop } from "./safe-stop.mjs";

const prepared = () =>
	Object.fromEntries(
		["worker", "web", "gateway", "postgres", "redis"].map((id) => [
			id,
			{ id, status: "created", startedAt: "never" },
		]),
	);

function fixture(fail) {
	const events = [];
	const containers = prepared();
	const step = (name) => {
		events.push(name);
		if (name === fail) throw new Error(name);
	};
	let scans = 0;
	return {
		events,
		containers,
		inventory: async () => structuredClone(containers),
		ensureStores: async () => step("stores"),
		healthy: async () => step("healthy"),
		reconcile: async () => step("sync"),
		blockers: async () => {
			step("scan");
			return ++scans === fail ? ["active work"] : [];
		},
		fence: async () => {
			step("lock");
			return {
				verify: async () => step("verify"),
				release: async () => step("unlock"),
			};
		},
		stop: async (name, verify, id) => {
			assert.equal(id, containers[name].id);
			await verify();
			step(name);
			containers[name].status = "exited";
			return {
				Status: "exited",
				ExitCode: fail === "abnormal" ? 137 : 0,
				OOMKilled: false,
			};
		},
	};
}

test("only recorded database and queue containers may be restarted for inspection", async () => {
	const before = prepared();
	const observed = structuredClone(before);
	observed.postgres.status = "exited";
	observed.redis.status = "running";
	const calls = [];
	const run = async (file, args) => {
		calls.push([file, args[0], args.at(-1)]);
		return { stdout: "healthy" };
	};
	await assert.rejects(
		ensureStores(
			before,
			{ ...observed, redis: { id: "missing", status: "running" } },
			run,
		),
		/STORE_CHANGED/,
	);
	assert.deepEqual(calls, []);
	await ensureStores(before, observed, run);
	assert.deepEqual(calls, [
		["docker", "start", "postgres"],
		["docker", "inspect", "postgres"],
		["docker", "inspect", "redis"],
	]);
});

test("an interrupted deployment handoff can resume only its recorded drain", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "bitovp-install-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const path = join(dir, "journal.json");
	const drain = drainFile(dir);
	await drain.write({ state: "draining", ownerRunId: "old" });
	const io = Object.assign(fixture(), { drain });
	await assert.rejects(
		transition(
			{
				...io,
				drain: {
					...drain,
					write: async () => {
						throw new Error("interrupted");
					},
				},
			},
			"stopped",
			path,
		),
		/interrupted/,
	);
	await drain.write({ state: "draining", ownerRunId: "other" });
	await assert.rejects(transition(io, "retry", path), /DRAIN_CHANGED/);
	await drain.write({ state: "draining", ownerRunId: "old" });
	await transition(io, "retry", path);
	assert.equal((await drain.read()).state, "deploying");
	assert.equal(JSON.parse(await readFile(path, "utf8")).phase, "prepared");
});

test("replacing an unstarted migration needs no schema, but checks any possible application launch", async () => {
	const record = { phase: "starting", before: prepared() };
	const idle = fixture("lock");
	await quiesceCandidate(idle, record);
	assert.deepEqual(idle.events, []);
	for (const observed of [
		null,
		{ id: "different" },
		{ startedAt: "new", status: "exited" },
	]) {
		const io = fixture();
		if (observed) Object.assign(io.containers.worker, observed);
		else delete io.containers.worker;
		await quiesceCandidate(io, record);
		assert.deepEqual(
			io.events.filter((e) => e !== "verify"),
			["stores", "sync", "lock", "scan", "unlock", "sync", "scan"],
		);
	}
});

test("partial startup must retain the gate through lost leases, late work, unavailable dependencies and bad exits", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "bitovp-install-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const path = join(dir, "journal.json");
	const drain = drainFile(dir);
	for (const fail of [
		1,
		2,
		"stores",
		"lock",
		"sync",
		"scan",
		"abnormal",
		"verify",
	]) {
		const io = Object.assign(fixture(fail), { drain });
		await drain.write({ state: "draining", ownerRunId: "old" });
		await transition(io, "stopped", path);
		await transition(io, "start", path);
		io.containers.worker = {
			id: "worker",
			status: "running",
			startedAt: "later",
		};
		delete io.containers.gateway;
		await assert.rejects(transition(io, "retry", path));
		assert.equal((await drain.read()).state, "deploying");
		assert.equal(JSON.parse(await readFile(path, "utf8")).phase, "starting");
		assert.equal(
			io.events.includes("worker"),
			fail === 2 || fail === "abnormal",
		);
		assert(!io.events.includes("healthy"));
	}
});

test("a failed activation can be redeployed without starting the broken release or clearing another gate", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "bitovp-install-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const path = join(dir, "journal.json");
	const drain = drainFile(dir);
	const io = Object.assign(fixture("healthy"), { drain });
	await assert.rejects(transition(io, "fresh", path), /DRAIN_CHANGED/);
	await drain.write({ state: "draining", ownerRunId: "old" });
	await transition(io, "stopped", path);
	await transition(io, "start", path);
	io.containers.worker = {
		id: "worker",
		status: "restarting",
		startedAt: "later",
	};
	await assert.rejects(transition(io, "activate", path), /healthy/);
	const marker = await drain.read();
	assert.equal((await safeStop(io, "--resume")).code, "DRAIN_CHANGED");
	await drain.write({ ...marker, ownerRunId: "unrelated" });
	await assert.rejects(transition(io, "retry", path), /DRAIN_CHANGED/);
	await assert.rejects(transition(io, "activate", path), /DRAIN_CHANGED/);
	assert.equal((await drain.read()).ownerRunId, "unrelated");
	await drain.write(marker);
	await transition(io, "retry", path);
	assert.deepEqual(
		io.events.filter((e) => e !== "verify"),
		[
			"healthy",
			"stores",
			"sync",
			"lock",
			"scan",
			"worker",
			"unlock",
			"sync",
			"scan",
		],
	);
	assert.deepEqual(await drain.read(), marker);
	Object.assign(io.containers, prepared());
	await transition(io, "start", path);
	io.healthy = async () => io.events.push("ready");
	await transition(io, "activate", path);
	assert.equal(io.events.at(-1), "ready");
	assert.equal(await drain.read(), null);
});

// Run the installer itself with private paths and stand-ins for all host,
// cloud, Docker, ownership and lifecycle operations. Simulate the CLI's
// unconditional deletion of the incoming directory after every invocation.
test("the old release and image pins survive the CLI EXIT trap until five-service health", async (t) => {
	const host = await realpath(
		await mkdtemp(join(tmpdir(), "bitovp-install-host-")),
	);
	t.after(() => rm(host, { recursive: true, force: true }));
	const root = join(host, "opt/bitovp");
	const scripts = "deploy/aws-cpu-demo/host-scripts";
	for (const dir of [
		"opt",
		"run/bitovp-gateway",
		"etc/systemd/system",
		"etc/tmpfiles.d",
		"var/lib",
	])
		await mkdir(join(host, dir), { recursive: true });
	await writeFile(join(host, "var/lib/bitovp-bootstrap-ready"), "");
	async function release(path, label) {
		for (const dir of [scripts, "packages", "scripts"])
			await mkdir(join(path, dir), { recursive: true });
		for (const file of [
			"docker-compose.yml",
			"tsconfig.base.json",
			"package.json",
			"packages/label",
		])
			await writeFile(join(path, file), label);
		for (const file of [
			"bitovp-aws-safe-stop.sh",
			"wait-healthy.sh",
			"bitovp-compose.service",
			"bitovp-watch-route-sync.socket",
			"idle.timer",
		])
			await writeFile(join(path, scripts, file), "#!/bin/bash\nexit 0\n", {
				mode: 0o755,
			});
	}
	await release(root, "old");
	for (const file of [".env.migrate", ".env.gateway"])
		await writeFile(join(root, file), "untouched");
	await writeFile(
		join(root, ".env"),
		"BITOVP_WEB_IMAGE=old\nBITOVP_WORKER_IMAGE=old\n",
	);
	const install = (
		await readFile(new URL("./install.sh", import.meta.url), "utf8")
	)
		.replace(/\/(opt|run|etc|var)\/(?=[^/])/g, `${host}/$1/`)
		.replace("$EUID == 0", "1 == 1");
	const mocks = [
		"set -eu",
		"uname() { echo aarch64; }",
		"npm() { :; }",
		"flock() { :; }",
		"docker() { [[ $* != *' down '* && $* != *'volume'* ]]; }",
		"install() {",
		'  if [[ $1 == -d ]]; then while [[ $# -gt 1 ]]; do shift; done; mkdir -p "$1"; return; fi',
		'  shift 2; cp "$@"',
		"}",
		"systemctl() {",
		"  if [[ $1 == show ]]; then echo failed; fi",
		"  if [[ $1 == start && $FAIL == start ]]; then return 1; fi",
		"}",
		"node() {",
		"  if [[ $1 == --import ]]; then return; fi",
		"  if [[ $2 == */safe-stop.mjs ]]; then [[ $(cat packages/label) == old ]]; return; fi",
		"  [[ $(cat .deploy-pending/previous/packages/label) == old ]]",
		"  case $3 in",
		'    stopped) touch .deploy-pending/journal.json "$HOST/run/bitovp-gateway/draining";;',
		'    retry) [[ $2 == "$STAGE/"* ]];;',
		'    activate) [[ $FAIL != health ]] || return 1; rm "$HOST/run/bitovp-gateway/draining";;',
		"  esac",
		"}",
	].join("\n");
	for (const failure of ["start", "health", "none"]) {
		const stage = join(host, "opt", `bitovp-incoming.${failure}`);
		await release(stage, failure);
		const result = spawnSync(
			"/bin/bash",
			["-c", [mocks, install].join("\n"), "install.sh", "unknown"],
			{
				cwd: stage,
				env: { PATH: "/usr/bin:/bin", HOST: host, STAGE: stage, FAIL: failure },
				encoding: "utf8",
			},
		);
		await rm(stage, { recursive: true, force: true });
		assert.equal(result.status, failure === "none" ? 0 : 1, result.stderr);
		assert.equal(await readFile(join(root, "packages/label"), "utf8"), failure);
		assert.equal(
			await readFile(join(root, ".env.migrate"), "utf8"),
			"untouched",
		);
		const backup = join(root, ".deploy-pending/previous");
		if (failure === "none") {
			assert.match(result.stdout, /Five services healthy/);
			await assert.rejects(readFile(join(backup, ".env")), { code: "ENOENT" });
		} else {
			assert.equal(
				await readFile(join(backup, "packages/label"), "utf8"),
				"old",
			);
			assert.match(
				await readFile(join(backup, ".env"), "utf8"),
				/BITOVP_WORKER_IMAGE=old/,
			);
		}
	}
});
