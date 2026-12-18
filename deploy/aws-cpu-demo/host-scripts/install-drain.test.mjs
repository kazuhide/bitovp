import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import {
	cp,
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
	appRestartPolicy,
	ensureStores,
	quiesceCandidate,
	repairWatchServer,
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
		appRestartPolicy: async () => {},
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
		stop: async (name, { verify }, id) => {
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
			"refresh-origin.sh",
			"bitovp-compose.service",
			"bitovp-watch-route-sync.socket",
			"idle.timer",
		])
			await writeFile(join(path, scripts, file), "#!/bin/bash\nexit 0\n", {
				mode: 0o755,
			});
	}
	await release(root, "old");
	const sync = (
		await readFile(new URL("./sync-public-url.sh", import.meta.url), "utf8")
	).replace("cd /opt/bitovp", 'cd "$HOST/opt/bitovp"');
	await writeFile(
		join(host, "aws"),
		`#!/bin/sh
echo '"https://d123.cloudfront.net"'
`,
		{ mode: 0o755 },
	);
	for (const file of [".env.migrate", ".env.gateway"])
		await writeFile(join(root, file), "untouched");
	await writeFile(
		join(root, ".env"),
		"BITOVP_WEB_IMAGE=old\nBITOVP_WORKER_IMAGE=old\nTENANT_CODE=dev01\nDOMAIN_MODE=cloudfront",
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
		"  if [[ $* == 'enable --now bitovp-watch-route-sync.socket' ]]; then",
		"    grep -Fxq PUBLIC_HOST=d123.cloudfront.net .env || exit 59",
		"    grep -Fxq PUBLIC_BASE_URL=https://d123.cloudfront.net .env || exit 60",
		"  fi",
		"  if [[ $1 == show ]]; then echo failed; fi",
		"  if [[ $1 == start ]]; then",
		'    [[ -f "$HOST/run/bitovp-install-start" && -f "$STAGE/recorded" ]] || exit 51',
		'    grep -Fx "ConditionPathExists=|$HOST/run/bitovp-install-start" "$dropin/bitovp-deploy.conf" || exit 52',
		'    grep -Fx "ConditionPathExists=|!$HOST/opt/bitovp/.deploy-pending/journal.json" "$dropin/bitovp-deploy.conf" || exit 53',
		'    grep -F -- "--no-recreate" "$dropin/bitovp-deploy.conf" || exit 54',
		'    [[ ! -f "$HOST/etc/systemd/system/bitovp-watch-route-sync.service.d/bitovp-deploy.conf" ]] || exit 55',
		"    if [[ $FAIL == start ]]; then return 1; fi",
		"  fi",
		"}",
		"node() {",
		"  if [[ $1 == --import ]]; then return; fi",
		'  if [[ $# -ge 3 && $3 == upgrade ]]; then [[ $2 == "$STAGE/"* && $(cat packages/label) == old ]] || exit 57; touch "$STAGE/upgraded"; return; fi',
		"  if [[ $2 == */safe-stop.mjs ]]; then [[ $(cat packages/label) == old ]]; return; fi",
		"  [[ $(cat .deploy-pending/previous/packages/label) == old ]]",
		"  case $3 in",
		'    stopped) [[ -e "$STAGE/upgraded" ]] || exit 58; touch .deploy-pending/journal.json "$HOST/run/bitovp-gateway/draining";;',
		'    retry) [[ $2 == "$STAGE/"* ]]; mkdir -p "$HOST/etc/systemd/system/bitovp-watch-route-sync.service.d"; touch "$HOST/etc/systemd/system/bitovp-watch-route-sync.service.d/bitovp-deploy.conf";;',
		'    start) [[ ! -e "$HOST/run/bitovp-install-start" ]] || exit 56; touch "$STAGE/recorded";;',
		'    activate) [[ $FAIL != health ]] || return 1; rm "$HOST/run/bitovp-gateway/draining";;',
		"  esac",
		"}",
	].join("\n");
	for (const failure of ["start", "health", "none"]) {
		const stage = join(host, "opt", `bitovp-incoming.${failure}`);
		await release(stage, failure);
		await writeFile(join(stage, scripts, "sync-public-url.sh"), sync, {
			mode: 0o755,
		});
		const result = spawnSync(
			"/bin/bash",
			["-c", [mocks, install].join("\n"), "install.sh", "unknown"],
			{
				cwd: stage,
				env: {
					PATH: `${host}:/usr/bin:/bin`,
					HOST: host,
					STAGE: stage,
					FAIL: failure,
					EXPECTED_PUBLIC_BASE_URL: "https://d123.cloudfront.net",
				},
				encoding: "utf8",
			},
		);
		await rm(stage, { recursive: true, force: true });
		assert.equal(result.status, failure === "none" ? 0 : 1, result.stderr);
		await assert.rejects(readFile(join(host, "run/bitovp-install-start")), {
			code: "ENOENT",
		});
		const condition = join(
			host,
			"etc/systemd/system/bitovp-compose.service.d/bitovp-deploy.conf",
		);
		if (failure === "none")
			await assert.rejects(readFile(condition), { code: "ENOENT" });
		else assert.match(await readFile(condition, "utf8"), /Restart=no/);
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

test("a reboot during the initial handoff requires identical inventory before recreating the missing drain", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "bitovp-claim-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const path = join(dir, "journal.json");
	const drain = drainFile(join(dir, "run"));
	const io = Object.assign(fixture(), { drain });
	await drain.write({ state: "draining", ownerRunId: "old" });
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
	await rm(join(dir, "run"), { recursive: true });
	io.containers.worker.id = "foreign";
	await assert.rejects(transition(io, "retry", path), /DRAIN_CHANGED/);
	io.containers.worker.id = "worker";
	await transition(io, "retry", path);
	assert.equal((await drain.read()).state, "deploying");
	assert.deepEqual(
		JSON.parse(await readFile(join(dir, "draining"), "utf8")),
		await drain.read(),
	);
});

test("auto-restart is disabled on exact app IDs before start and restored only after verified activation", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "bitovp-policy-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const path = join(dir, "journal.json");
	const drain = drainFile(join(dir, "run"));
	const changes = [];
	const io = Object.assign(fixture(), {
		drain,
		appRestartPolicy: (services, policy) =>
			appRestartPolicy(services, policy, async (executable, args) => {
				changes.push([executable, ...args]);
			}),
	});
	for (const [index, name] of [
		"web",
		"worker",
		"gateway",
		"postgres",
		"redis",
	].entries()) {
		io.containers[name].id = String(index).repeat(64);
	}
	const ids = ["0", "1", "2"].map((digit) => digit.repeat(64));
	await drain.write({ state: "draining", ownerRunId: "prior" });
	await transition(io, "stopped", path);
	await assert.rejects(
		transition(
			{
				...io,
				appRestartPolicy: async () => {
					throw new Error("cannot disable restart");
				},
			},
			"start",
			path,
		),
		/cannot disable restart/,
	);
	assert.equal(JSON.parse(await readFile(path, "utf8")).phase, "prepared");
	await transition(io, "start", path);
	assert.deepEqual(changes, [["docker", "update", "--restart=no", ...ids]]);
	await assert.rejects(
		transition(
			{
				...io,
				healthy: async () => {
					throw new Error("unhealthy");
				},
			},
			"activate",
			path,
		),
		/unhealthy/,
	);
	io.containers.web.id = "f".repeat(64);
	await assert.rejects(transition(io, "activate", path), /DEPLOYMENT_CHANGED/);
	assert.equal(changes.length, 1);
	assert.equal((await drain.read()).state, "deploying");
	io.containers.web.id = ids[0];
	await transition(io, "activate", path);
	assert.deepEqual(changes[1], [
		"docker",
		"update",
		"--restart=unless-stopped",
		...ids,
	]);
	assert.equal(await drain.read(), null);
});

test("retry repairs the single Watch socket server from a private staged copy before both strict scans", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "bitovp-sync-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const path = join(dir, "journal.json");
	const source = join(dir, "incoming");
	const units = join(dir, "units");
	const service = "bitovp-watch-route-sync.service";
	await mkdir(join(source, "node_modules"), { recursive: true });
	for (const file of [
		"bitovp-watch-route-sync.mjs",
		"route-sync.mjs",
		"node_modules/server",
	])
		await writeFile(join(source, file), "corrected");
	const calls = [];
	let staged;
	const run = async (file, args) => {
		if (file === "cp") {
			for (const src of args.slice(1, -1))
				await cp(src, join(args.at(-1), src.split("/").at(-1)), {
					recursive: true,
				});
			return;
		}
		assert.equal(file, "systemctl");
		calls.push(args);
		if (args[0] === "restart") {
			const config = await readFile(
				join(units, `${service}.d`, "bitovp-deploy.conf"),
				"utf8",
			);
			const match =
				/^\[Service\]\nExecStart=\nExecStart=\/usr\/bin\/node (.+)\/bitovp-watch-route-sync\.mjs\n$/.exec(
					config,
				);
			assert.ok(match);
			staged = match[1];
			await rm(source, { recursive: true });
		}
	};
	const drain = drainFile(join(dir, "run"));
	let strict = 0;
	const io = Object.assign(fixture(), {
		drain,
		repairWatch: () => repairWatchServer({ run, source, pending: dir, units }),
		reconcile: async () => {
			if (!staged) throw new Error("old server broken");
			for (const file of [
				"bitovp-watch-route-sync.mjs",
				"route-sync.mjs",
				"node_modules/server",
			])
				assert.equal(await readFile(join(staged, file), "utf8"), "corrected");
			strict++;
		},
	});
	await drain.write({ state: "draining", ownerRunId: "old" });
	await transition(io, "stopped", path);
	await transition(io, "start", path);
	io.containers.worker.status = "running";
	const marker = await drain.read();
	await drain.write({ ...marker, ownerRunId: "another" });
	await assert.rejects(transition(io, "retry", path), /DRAIN_CHANGED/);
	assert.deepEqual(calls, []);
	await drain.write(marker);
	await assert.rejects(
		transition(
			{
				...io,
				repairWatch: async () => {
					throw new Error("repair refused");
				},
			},
			"retry",
			path,
		),
		/repair refused/,
	);
	assert.equal(strict, 0);
	assert.equal(io.containers.worker.status, "running");
	assert.deepEqual(await drain.read(), marker);
	await transition(io, "retry", path);
	assert.equal(strict, 2);
	assert.deepEqual(calls, [
		["daemon-reload"],
		["reset-failed", service],
		["restart", service],
	]);
	assert.equal((await drain.read()).state, "deploying");
});

test("a pre-journal deployment requires explicit proof and two fresh scans even when fully stopped", async (t) => {
	const ownerRunId = "1888db77-1377-44cb-b2db-f1eaa0ee551d";
	const postgres = "a".repeat(64);
	const redis = "b".repeat(64);
	for (const fault of [
		"owner",
		"store",
		"missing",
		"lock",
		1,
		2,
		"changed",
		null,
	]) {
		const dir = await mkdtemp(join(tmpdir(), "bitovp-legacy-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const path = join(dir, "journal.json");
		const drain = drainFile(join(dir, "run"));
		const io = Object.assign(fixture(fault), { drain });
		const marker = { state: "recovery_pending", ownerRunId };
		await drain.write(marker);
		for (const [name, id] of Object.entries({ postgres, redis }))
			io.containers[name] = { id, status: "exited", startedAt: "earlier" };
		if (fault !== "missing")
			await writeFile(
				join(dir, "legacy.json"),
				JSON.stringify({
					ownerRunId: fault === "owner" ? "unrelated" : ownerRunId,
					postgres,
					redis: fault === "store" ? "c".repeat(64) : redis,
				}),
			);
		const check = io.blockers;
		io.blockers = async () => {
			if (fault === "changed")
				await drain.write({ ...marker, ownerRunId: "another" });
			return check();
		};
		if (fault) {
			await assert.rejects(transition(io, "legacy", path));
			if (["owner", "store", "missing"].includes(fault)) {
				await assert.rejects(readFile(path), { code: "ENOENT" });
				assert.deepEqual(await drain.read(), marker);
				assert.deepEqual(io.events, []);
				continue;
			}
			assert.equal(JSON.parse(await readFile(path, "utf8")).phase, "legacy");
			if (fault === "changed") {
				await assert.rejects(transition(io, "retry", path), /DRAIN_CHANGED/);
				continue;
			}
			const durable = JSON.parse(await readFile(join(dir, "draining"), "utf8"));
			assert.equal(durable.state, "deploying");
			assert.deepEqual(durable, await drain.read());
			// Simulate tmpfiles restoring the marker on reboot with no running apps.
			await rm(join(dir, "run"), { recursive: true });
			await drain.write(durable);
			const retry = Object.assign(fixture(), { drain });
			await assert.rejects(transition(retry, "retry", path), /STORE_CHANGED/);
			Object.assign(retry.containers, io.containers);
			await transition(retry, "retry", path);
			assert.equal(retry.events.filter((e) => e === "scan").length, 2);
			assert.equal(JSON.parse(await readFile(path, "utf8")).phase, "prepared");
		} else {
			// Force the first journal publication to fail between atomic renames.
			// A reboot must restore the operator-approved gate in this case.
			await mkdir(path);
			await assert.rejects(transition(io, "legacy", path), { code: "EISDIR" });
			await rm(path, { recursive: true });
			const restored = JSON.parse(
				await readFile(join(dir, "draining"), "utf8"),
			);
			assert.deepEqual(restored, marker);
			assert.deepEqual(io.events, []);
			await drain.write(restored);
			await transition(io, "legacy", path);
			assert.deepEqual(
				io.events.filter((e) => e !== "verify"),
				["stores", "sync", "lock", "scan", "unlock", "sync", "scan"],
			);
			assert.equal((await drain.read()).state, "deploying");
			assert.equal((await drain.read()).ownerRunId, ownerRunId);
			assert.equal(JSON.parse(await readFile(path, "utf8")).phase, "prepared");
		}
	}
});

test("a running pre-journal host replaces its older socket server under drain before strict reconciliation", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "bitovp-upgrade-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const drain = drainFile(join(dir, "run"));
	const path = join(dir, "journal.json");
	const io = Object.assign(fixture(), { drain });
	for (const service of ["web", "worker", "gateway"])
		io.containers[service].status = "running";
	let installed = 0,
		scans = 0;
	io.repairWatch = async () => {
		assert.equal((await drain.read()).state, "draining");
		installed++;
	};
	io.reconcile = async () => {
		if (!installed) throw new Error("old socket rejects reconcileForStop");
		scans++;
	};
	const stop = io.stop;
	io.stop = (service, held) => stop(service, held, service);
	io.close = async () => {};
	io.stopStack = async () => {};
	await transition(io, "upgrade", path);
	assert.equal(installed, 1);
	assert.equal(scans, 2);
	assert.equal((await drain.read()).state, "draining");
	await assert.rejects(transition(io, "upgrade", path), /DRAIN_CHANGED/);
	assert.equal(installed, 1);
});
