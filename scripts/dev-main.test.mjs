import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseEnv } from "node:util";
import {
	devSmokeAllowsRequest,
	devSmokeDatabaseUrl,
	routeDevSmokeRequest,
} from "./dev-authenticated-smoke.mjs";
import {
	applyCutover,
	assertPrivateDevFile,
	atomic,
	authenticatedSmokePending,
	devSmokeBrowserCache,
	devSmokeSandboxArgs,
	inspectPublication,
	observeWorkerStartup,
	readDevIntegrationEnv,
	recoverCutover,
	restoreAndFetchMain,
	restoreLocalStack,
	restoreStableStack,
	retirementPlan,
	retryDeferred,
	selectRuntimePassword,
	stableLaunchSlot,
	startWebAfterWorker,
	startWorkerWithReadiness,
	unitFiles,
	verifyDevMedia,
	workerReadinessMatches,
} from "./dev-main.mjs";

const previous = `${"a".repeat(40)}-10000000aa`;
const candidate = `${"b".repeat(40)}-20000000bb`;

test("dev candidates require matching native LGPL media tools and measurement filters", () => {
	const tools = new Set();
	const deployed = "n8.1.3-34-ga35157abb9-fileqc14";
	const intermediate = "n9.1-0-g74e4393595-fileqc15";
	const current = "n9.1-0-g74e4393595-fileqc17";
	const check = (
		config = "",
		{
			mismatch,
			old,
			missing,
			gpl,
			build = current,
			shadowFilters = build === current ? "videoqc audioqc" : "",
			area = "activeareadetect",
			legacyLogging = false,
			missingOption,
		} = {},
	) => {
		verifyDevMedia(config, (path, args) => {
			tools.add(path);
			if (args.includes("-filters"))
				return missing ? "libvmaf" : `${area} libvmaf ${shadowFilters}`;
			if (args.includes("-L"))
				return gpl ? "General Public License" : "Lesser General Public License";
			if (args.includes("-h")) {
				const filter = args.at(-1).replace("filter=", "");
				if (filter === missingOption) return "  missing <boolean>";
				const option = {
					ebur128: legacyLogging ? "framelog_qc" : "log_measurements",
					astats: legacyLogging ? "log_qc" : "log_instance",
					ametadata: legacyLogging ? "log_qc" : "log_instance",
					metadata: legacyLogging ? "log_qc" : "log_instance",
					blackdetect: "log_pts",
					freezedetect: "log_pts",
					tpad: "quiet_missing_end",
				}[filter];
				return `Filter ${filter}\n   ${option}    <boolean>\n`;
			}
			const program = path.split("/").at(-1);
			const revision =
				mismatch && program === "ffprobe" ? "v2-fileqc17" : build;
			return `${program} version ${revision}${old ? "" : "-lgpl1"} Copyright`;
		});
	};
	check();
	assert.deepEqual(
		[...tools],
		["/opt/bitovp/ffmpeg/bin/ffmpeg", "/opt/bitovp/ffmpeg/bin/ffprobe"],
	);
	tools.clear();
	check("FFMPEG_PATH=/opt/a/ffmpeg\nFFPROBE_PATH=/opt/a/ffprobe");
	assert.deepEqual([...tools], ["/opt/a/ffmpeg", "/opt/a/ffprobe"]);
	check("", {
		build: deployed,
		area: "bitovp_active_area",
		legacyLogging: true,
	});
	check("", { build: intermediate, legacyLogging: true });
	check("", { build: "n9.1-0-g74e4393595-fileqc16", missingOption: "tpad" });
	for (const shadowFilters of ["audioqc", "videoqc"])
		assert.throws(
			() => check("", { shadowFilters }),
			/shadow measurement filters/,
		);
	assert.throws(() => check("", { build: deployed }), /measurement filters/);
	assert.throws(
		() => check("", { build: intermediate }),
		/ebur128.framelog_qc/,
	);
	assert.throws(
		() => check("", { legacyLogging: true }),
		/ebur128.log_measurements/,
	);
	assert.throws(
		() => check("", { build: "other-fileqc15", legacyLogging: true }),
		/ebur128.log_measurements/,
	);
	for (const missingOption of [
		"ebur128",
		"metadata",
		"ametadata",
		"astats",
		"blackdetect",
		"freezedetect",
		"tpad",
	])
		assert.throws(() => check("", { missingOption }), /native FFmpeg option/);
	assert.throws(
		() => check("", { area: "bitovp_active_area" }),
		/measurement filters/,
	);
	for (const issue of ["mismatch", "old", "missing", "gpl"])
		assert.throws(() => check("", { [issue]: true }), /native/);
	assert.throws(() => check("FFMPEG_PATH=ffmpeg"), /absolute/);
});

test("dev integrations override media defaults without replacing dev identity", () => {
	const directory = realpathSync(
		mkdtempSync(join(tmpdir(), "dev-integrations-")),
	);
	try {
		const file = join(directory, "integrations.env");
		assert.equal(readDevIntegrationEnv(file), "");
		writeFileSync(
			file,
			"FFMPEG_PATH=/opt/ffmpeg/bin/ffmpeg\nBITOVP_LOCAL_SEMANTIC_PROFILE=amd\n",
			{ mode: 0o600 },
		);
		const defaults = "FFMPEG_PATH=/usr/bin/ffmpeg\nPORT=3185\n";
		assert.deepEqual(
			{ ...parseEnv(defaults + readDevIntegrationEnv(file)) },
			{
				FFMPEG_PATH: "/opt/ffmpeg/bin/ffmpeg",
				PORT: "3185",
				BITOVP_LOCAL_SEMANTIC_PROFILE: "amd",
			},
		);
		const alias = join(directory, "linked.env");
		symlinkSync(file, alias);
		assert.throws(() => readDevIntegrationEnv(alias), /private regular file/);
		writeFileSync(file, "DATABASE_URL=unrelated\n");
		assert.throws(() => readDevIntegrationEnv(file), /unsupported key/);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("an authenticated smoke configuration must be private before the bind mount", () => {
	const directory = realpathSync(
		mkdtempSync(join(tmpdir(), "dev-smoke-config-")),
	);
	try {
		const file = join(directory, "fixture.json");
		const alias = join(directory, "authenticated-smoke.json");
		writeFileSync(file, "{}", { mode: 0o600 });
		symlinkSync(file, alias);
		assert.doesNotThrow(() => assertPrivateDevFile(file));
		assert.throws(() => assertPrivateDevFile(alias), /private regular file/);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("a deployment needs its own authenticated browser result", () => {
	const expected = { revision: "b".repeat(40), buildId: "current" };
	assert.equal(authenticatedSmokePending(null, expected), true);
	assert.equal(
		authenticatedSmokePending({ ...expected, status: "failed" }, expected),
		true,
	);
	assert.equal(
		authenticatedSmokePending(
			{ ...expected, status: "passed", buildId: "prior" },
			expected,
		),
		true,
	);
	assert.equal(
		authenticatedSmokePending({ ...expected, status: "passed" }, expected),
		false,
	);
});

test("the dev browser allows only local reads and its own login", () => {
	assert(devSmokeAllowsRequest("http://127.0.0.1:3185/vod/jobs", "GET"));
	assert(devSmokeAllowsRequest("http://127.0.0.1:3185/api/auth/login", "POST"));
	assert(
		!devSmokeAllowsRequest("http://127.0.0.1:3185/api/live-channels", "POST"),
	);
	assert(
		!devSmokeAllowsRequest("https://bitovp.stream/api/auth/login", "POST"),
	);
	assert(!devSmokeAllowsRequest("http://127.0.0.1:3186/vod/jobs", "GET"));
});

test("the smoke browser has a separate process namespace and a private writable profile", () => {
	const args = devSmokeSandboxArgs({
		node: "/opt/bitovp/node/bin/node",
		base: "/private/dev",
		slot: "candidate",
		profile: "/private/dev/profile",
		uid: 1000,
		gid: 1001,
	});
	assert.equal(args[0], "/usr/bin/bwrap");
	assert(args.includes("--unshare-pid"));
	assert(args.includes("--disable-userns"));
	assert(args.includes("--die-with-parent"));
	assert.deepEqual(
		args.slice(args.indexOf("--uid"), args.indexOf("--uid") + 4),
		["--uid", "1000", "--gid", "1001"],
	);
	assert.deepEqual(
		args.slice(args.indexOf("--bind"), args.indexOf("--bind") + 3),
		["--bind", "/private/dev/profile", "/private/dev/profile"],
	);
	assert.equal(args.filter((arg) => arg === "--bind").length, 1);
	const mounts = args.flatMap((arg, index) =>
		arg === "--ro-bind" ? [args[index + 1]] : [],
	);
	assert(mounts.includes("/private/dev/authenticated-smoke.json"));
	assert(mounts.includes("/private/dev/releases/candidate/source"));
	assert(mounts.includes("/private/dev/smoke-browser"));
	assert(!mounts.includes("/private/dev"));
});

test("the smoke login sends a single request and does not follow redirects", async () => {
	for (const status of [200, 307, 308]) {
		const calls = [];
		const response = {
			status: () => status,
			dispose: () => calls.push("dispose"),
		};
		await routeDevSmokeRequest({
			request: () => ({
				url: () => "http://127.0.0.1:3185/api/auth/login",
				method: () => "POST",
			}),
			fetch: (options) => {
				assert.equal(options.maxRedirects, 0);
				calls.push("fetch");
				return response;
			},
			abort: () => calls.push("abort"),
			fulfill: (options) => {
				assert.equal(options.response, response);
				calls.push("fulfill");
			},
			continue: () => assert.fail("unsafe redirect following"),
		});
		assert.deepEqual(calls, [
			"fetch",
			status === 200 ? "fulfill" : "abort",
			"dispose",
		]);
	}
});

test("closing the context does not leak a route rejection", async () => {
	await routeDevSmokeRequest({
		request: () => ({
			url: () => "http://127.0.0.1:3185/vod/jobs",
			method: () => "GET",
		}),
		fetch: async () => {
			throw new Error("Target closed");
		},
		abort: async () => {
			throw new Error("Target closed");
		},
	});
});

test("the browser cache cannot write through a symlink", () => {
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), "bitovp-dev-browser-cache-")),
	);
	try {
		const cache = devSmokeBrowserCache(root);
		assert.equal(cache, join(root, "smoke-browser"));
		rmSync(cache, { recursive: true });
		symlinkSync(tmpdir(), cache);
		assert.throws(() => devSmokeBrowserCache(root), /private browser cache/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the smoke fixture writer uses the database of the exact dev slot", () => {
	const url = `postgresql://bitovp_dev_admin:fixture@127.0.0.1:15485/dev_${"b".repeat(16)}_20000000bb`;
	assert.equal(devSmokeDatabaseUrl(url, candidate), url);
	assert.throws(() => devSmokeDatabaseUrl(url, previous));
	assert.throws(() =>
		devSmokeDatabaseUrl(url.replace("15485", "5432"), candidate),
	);
	assert.throws(() =>
		devSmokeDatabaseUrl(url.replace("bitovp_dev_admin", "postgres"), candidate),
	);
});

function fixture(fail) {
	const calls = [];
	let selected = previous;
	let journal;
	let published;
	const action = (name) => {
		calls.push(name);
		if (name === fail) throw new Error(name);
	};
	const ops = {
		writeJournal(value) {
			action(`journal ${value.phase}`);
			journal = value;
		},
		readJournal: () => journal ?? null,
		clearJournal() {
			action("clear");
			journal = undefined;
		},
		pause() {
			action("pause");
		},
		prepare(slot, old) {
			assert.equal(slot, candidate);
			assert.equal(old, previous);
			action("copy-and-migrate");
		},
		stage(slot) {
			assert.equal(slot, candidate);
			action("stage");
		},
		syncCandidate(slot) {
			assert.equal(slot, candidate);
			action("sync candidate");
		},
		select(value) {
			action(`select ${value}`);
			selected = value;
		},
		start(slot) {
			action(`start ${slot}`);
		},
		restore(slot) {
			action(`restore ${slot}`);
		},
		publish(slot) {
			action("publish");
			published = slot;
		},
		current() {
			return selected;
		},
		published(slot) {
			return published === slot;
		},
	};
	return { calls, ops, selected: () => selected, journal: () => journal };
}

test("the prepared candidate commits durably before the selector and any stable writer start", async () => {
	const { calls, ops, selected, journal } = fixture();
	await applyCutover(ops, { previous, candidate });
	assert.equal(selected(), candidate);
	assert.equal(journal(), undefined);
	assert.deepEqual(calls, [
		"journal preparing",
		"pause",
		"copy-and-migrate",
		"stage",
		"sync candidate",
		"journal committed",
		`select ${candidate}`,
		`start ${candidate}`,
		"publish",
		"clear",
	]);
});

test("a precommit Redis snapshot failure resumes the previous writers without a second snapshot", async () => {
	const { calls, ops, selected, journal } = fixture("pause");
	await assert.rejects(applyCutover(ops, { previous, candidate }), /pause/);
	assert.equal(selected(), previous);
	assert.equal(journal(), undefined);
	assert.deepEqual(calls, [
		"journal preparing",
		"pause",
		"clear",
		`restore ${previous}`,
	]);
});

test("a failed commit refuses candidate startup and preserves the previous slot", async () => {
	const { calls, ops, selected, journal } = fixture("journal committed");
	await assert.rejects(
		applyCutover(ops, { previous, candidate }),
		/journal committed/,
	);
	assert.equal(selected(), previous);
	assert.equal(journal(), undefined);
	assert(!calls.includes(`start ${candidate}`));
});

test("a candidate filesystem sync failure restores the previous slot before commit", async () => {
	const { calls, ops, selected, journal } = fixture("sync candidate");
	await assert.rejects(
		applyCutover(ops, { previous, candidate }),
		/sync candidate/,
	);
	assert.equal(selected(), previous);
	assert.equal(journal(), undefined);
	assert.deepEqual(calls.slice(-3), [
		"sync candidate",
		"clear",
		`restore ${previous}`,
	]);
	assert(!calls.includes("journal committed"));
});

test("an uncertain durable commit never starts or rolls back a writer in the failing invocation", async () => {
	const { calls, ops, selected, journal } = fixture();
	await assert.rejects(
		applyCutover(
			{
				...ops,
				writeJournal(value) {
					ops.writeJournal(value);
					if (value.phase === "committed")
						throw new Error("directory sync failed");
				},
			},
			{ previous, candidate },
		),
		/directory sync failed/,
	);
	assert.equal(selected(), previous);
	assert(!calls.some((call) => /^(?:start|restore) /.test(call)));
	assert.deepEqual(journal(), { phase: "committed", previous, candidate });
	assert.equal(await restoreLocalStack(ops), candidate);
});

test("a postcommit failure leaves the candidate and its writes available for replay", async () => {
	const { calls, ops, selected, journal } = fixture("publish");
	await assert.rejects(applyCutover(ops, { previous, candidate }), /publish/);
	assert.equal(selected(), candidate);
	assert.deepEqual(journal(), { phase: "committed", previous, candidate });
	assert(!calls.includes(`restore ${previous}`));

	await restoreLocalStack({
		...ops,
		publish(slot) {
			assert.equal(slot, candidate);
			calls.push("publish retry");
		},
	});
	assert.deepEqual(calls.slice(-4), [
		"journal committed",
		`start ${candidate}`,
		"publish retry",
		"clear",
	]);
	assert.equal(calls.filter((entry) => entry === "copy-and-migrate").length, 1);
	assert.equal(calls.filter((entry) => entry === "pause").length, 1);
});

for (const checkpoint of ["prepare", "writer"]) {
	test(`fresh process recovers the durable journal after SIGKILL at ${checkpoint}`, async () => {
		const directory = mkdtempSync(join(tmpdir(), "bitovp-dev-cutover-"));
		const path = (name) => join(directory, name);
		const save = (name, value) => atomic(path(name), JSON.stringify(value));
		const load = (name) => JSON.parse(readFileSync(path(name), "utf8"));
		try {
			save("selector", previous);
			const command = [
				`import { applyCutover, atomic } from ${JSON.stringify(new URL("./dev-main.mjs", import.meta.url).href)};`,
				"import { readFileSync } from 'node:fs';",
				"import { join } from 'node:path';",
				"const [dir, previous, candidate, checkpoint] = process.argv.slice(1);",
				"const path = (name) => join(dir, name);",
				"const save = (name, value) => atomic(path(name), JSON.stringify(value));",
				"const load = (name) => JSON.parse(readFileSync(path(name), 'utf8'));",
				"const kill = () => process.kill(process.pid, 'SIGKILL');",
				"await applyCutover({",
				"  current: () => load('selector'),",
				"  writeJournal: (value) => save('journal', value),",
				"  pause() {},",
				"  prepare() { if (checkpoint === 'prepare') kill(); },",
				"  stage() {},",
				"  syncCandidate() { save('candidate synced', true); },",
				"  select: (slot) => save('selector', slot),",
				"  published: () => false,",
				"  start: (slot) => { save('writer', slot); kill(); },",
				"}, { previous, candidate });",
			].join("\n");
			const interrupted = spawnSync(
				process.execPath,
				[
					"--input-type=module",
					"--eval",
					command,
					directory,
					previous,
					candidate,
					checkpoint,
				],
				{ encoding: "utf8", timeout: 5_000 },
			);
			assert.equal(interrupted.signal, "SIGKILL", interrupted.stderr);
			const committed = checkpoint === "writer";
			assert.equal(
				load("journal").phase,
				committed ? "committed" : "preparing",
			);
			const calls = [];
			const restored = await restoreLocalStack({
				readJournal: () => load("journal"),
				writeJournal: (value) => save("journal", value),
				clearJournal: () => unlinkSync(path("journal")),
				current: () => load("selector"),
				published: () => false,
				select: () => assert.fail("Recovery unexpectedly changed the selector"),
				pause: () => assert.fail("Recovery unexpectedly took another snapshot"),
				prepare: () => assert.fail("Recovery unexpectedly copied the database"),
				restore: (slot) => calls.push(["restore", slot]),
				start: (slot) => calls.push(["start", slot]),
				publish: (slot) => calls.push(["publish", slot]),
			});
			assert.equal(restored, committed ? candidate : previous);
			assert.deepEqual(
				calls,
				committed
					? [
							["start", candidate],
							["publish", candidate],
						]
					: [["restore", previous]],
			);
			assert.equal(existsSync(path("journal")), false);
			if (committed) {
				assert.equal(load("candidate synced"), true);
				assert.equal(load("writer"), candidate);
			} else assert.equal(existsSync(path("writer")), false);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
}

test("fresh recovery rolls forward a committed cutover interrupted before the selector moved", async () => {
	const { calls, ops, selected } = fixture();
	await recoverCutover(ops, { phase: "committed", previous, candidate });
	assert.equal(selected(), candidate);
	assert.deepEqual(calls, [
		"journal committed",
		`select ${candidate}`,
		`start ${candidate}`,
		"publish",
		"clear",
	]);
});

test("a legacy journal follows the selected slot and rejects a different source", async () => {
	const { calls, ops, selected } = fixture();
	ops.select(candidate);
	await recoverCutover(ops, { previous, candidate });
	assert.equal(selected(), candidate);
	assert(calls.includes(`start ${candidate}`));
	assert(!calls.includes(`restore ${previous}`));
	await assert.rejects(
		recoverCutover(
			{ ...ops, current: () => "unrelated" },
			{ previous, candidate },
		),
		/unexpected/,
	);
});

test("recovery validates an already published slot without repeating its publication", async () => {
	const { calls, ops } = fixture();
	ops.select(candidate);
	ops.publish(candidate);
	await recoverCutover(ops, { phase: "committed", previous, candidate });
	assert.deepEqual(calls, [
		`select ${candidate}`,
		"publish",
		"journal committed",
		`restore ${candidate}`,
		"clear",
	]);
});

test("boot uses the selected local slot before a new source is needed", async () => {
	const { ops, calls } = fixture();
	assert.equal(await restoreLocalStack(ops), previous);
	assert.deepEqual(calls, [`restore ${previous}`]);
});

test("local boot waits for the replacement Worker when it restarts during the Web probe", async () => {
	const { ops } = fixture();
	const calls = [];
	const web = Promise.withResolvers();
	const waiting = Promise.withResolvers();
	const queues = Promise.withResolvers();
	let invocation = "initial";
	const stack = {
		isActive: () => true,
		start: () => assert.fail("An active stack should be checked in place"),
		runtimePassword: () => calls.push("verify PostgreSQL role"),
		sameRedis: () => true,
		waitForWorker: async (slot) => {
			assert.equal(slot, previous);
			calls.push(`wait for ${invocation} Worker`);
			if (invocation === "replacement") {
				waiting.resolve();
				await queues.promise;
			}
		},
		webReady: () => {
			calls.push("verify Web");
			return web.promise;
		},
	};
	const boot = restoreAndFetchMain(
		{
			...ops,
			restore: (slot) => restoreStableStack(slot, stack),
		},
		() => {
			calls.push("fetch main");
			return "main revision";
		},
	);
	assert.deepEqual(calls, ["verify PostgreSQL role", "verify Web"]);
	invocation = "replacement";
	web.resolve();
	await waiting.promise;
	assert.deepEqual(calls, [
		"verify PostgreSQL role",
		"verify Web",
		"wait for replacement Worker",
	]);
	queues.resolve();
	assert.deepEqual(await boot, { previous, revision: "main revision" });
	assert.deepEqual(calls, [
		"verify PostgreSQL role",
		"verify Web",
		"wait for replacement Worker",
		"fetch main",
	]);
});

test("new Web waits for Worker before binding and rechecks a replacement before publication", async () => {
	const { ops, journal } = fixture();
	const calls = [];
	let invocation = "initial";
	let published = false;
	const waiting = Promise.withResolvers();
	const queues = Promise.withResolvers();
	const health = { observedIdentity: true };
	const cutover = applyCutover(
		{
			...ops,
			start: () =>
				startWebAfterWorker({
					waitForWorker: async () => {
						calls.push(`wait for ${invocation} Worker`);
						if (invocation === "replacement") {
							waiting.resolve();
							await queues.promise;
						}
					},
					startWeb: () => calls.push("bind Web"),
					webReady: () => {
						calls.push("verify Web");
						invocation = "replacement";
						return health;
					},
				}),
			publish: (slot, replacing, receipt) => {
				assert.equal(slot, candidate);
				assert.equal(replacing, previous);
				assert.deepEqual(receipt, health);
				published = true;
			},
		},
		{ previous, candidate },
	);
	await waiting.promise;
	assert.deepEqual(calls, [
		"wait for initial Worker",
		"bind Web",
		"verify Web",
		"wait for replacement Worker",
	]);
	assert.equal(journal().phase, "committed");
	assert.equal(published, false);
	queues.resolve();
	assert.equal(await cutover, candidate);
	assert.equal(published, true);
});

test("Worker startup records only complete queue evidence for the current invocation", () => {
	const invocation = "a".repeat(32);
	const receipts = [];
	const observe = observeWorkerStartup(invocation, (receipt) =>
		receipts.push(receipt),
	);
	const mark = (queue) => `[worker:${queue}] listening on "example"\n`;
	const ready = [
		"usageStatistics",
		"orchestrator",
		"liveChannel",
		"vmafRunner",
		"feederManager",
		"storageInspect",
		"notify",
		"startupProbe",
	];
	observe(Buffer.from(`${"x".repeat(120_000)}${mark("slateNormalize")}`));
	for (const key of ready) observe(Buffer.from(mark(key)));
	observe(Buffer.from(mark("notify")));
	observe(Buffer.from("[worker:slate"));
	assert.equal(receipts.length, 0);
	observe(Buffer.from('Normalize] listening on "example"'));
	assert.equal(receipts.length, 0);
	observe(Buffer.from("\n"));
	observe(Buffer.from(mark("slateNormalize")));
	assert.equal(receipts.length, 1);
	assert(workerReadinessMatches(receipts[0], invocation));
	assert(!workerReadinessMatches(receipts[0], "b".repeat(32)));
	assert(!workerReadinessMatches(null, invocation));
});

test("an active legacy Worker without current proof gets one bounded restart", async () => {
	const calls = [];
	let restored = false;
	const ops = {
		start: () => calls.push("start"),
		restart: () => {
			calls.push("restart");
			restored = true;
		},
		wait: () => {
			calls.push("wait");
			if (!restored) throw new Error("missing Worker startup proof");
		},
	};
	await startWorkerWithReadiness(ops);
	assert.deepEqual(calls, ["start", "wait", "restart", "wait"]);

	calls.length = 0;
	await assert.rejects(
		startWorkerWithReadiness({
			...ops,
			wait: () => {
				calls.push("wait");
				throw new Error("missing proof after restart");
			},
		}),
		/missing proof after restart/,
	);
	assert.deepEqual(calls, ["start", "wait", "restart", "wait"]);
});

test("stable services honor the cutover fence before and after commit", () => {
	assert.equal(stableLaunchSlot(previous, null), previous);
	assert.throws(
		() =>
			stableLaunchSlot(previous, { phase: "preparing", previous, candidate }),
		/cutover/,
	);
	assert.throws(
		() =>
			stableLaunchSlot(previous, { phase: "committed", previous, candidate }),
		/cutover/,
	);
	assert.equal(
		stableLaunchSlot(candidate, { phase: "committed", previous, candidate }),
		candidate,
	);
});

test("a legacy slot initializes the private runtime password without invalidating its database URL", () => {
	const password = "existing-dev-runtime-password";
	const url = `postgresql://bitovp_dev_runtime:${password}@127.0.0.1:15485/dev_aaaaaaaaaaaaaaaa_10000000aa`;
	assert.equal(selectRuntimePassword(undefined, previous, url), password);
	assert.equal(selectRuntimePassword(password, previous, url), password);
	assert.throws(
		() => selectRuntimePassword("distinct-runtime-password", previous, url),
		/credential/,
	);
	assert.throws(
		() =>
			selectRuntimePassword(undefined, previous, url.replace("15485", "5432")),
		/credential/,
	);
	assert.equal(selectRuntimePassword(password), password);
	assert.match(selectRuntimePassword(undefined), /^[A-Za-z0-9_-]{43}$/);
});

test("publication observations require health and reject a stale response", () => {
	const info = {
		status: "ok",
		service: "bitovp-web",
		commit: "a".repeat(40),
		buildId: "candidate",
	};
	assert.equal(
		inspectPublication(info, "a".repeat(40), "candidate").observedIdentity,
		true,
	);
	assert.throws(
		() => inspectPublication(info, "b".repeat(40), "candidate"),
		/revision/,
	);
	assert.throws(
		() => inspectPublication(info, "a".repeat(40), "other"),
		/build/,
	);
	assert.throws(
		() =>
			inspectPublication({ status: "degraded" }, "a".repeat(40), "candidate"),
		/health/,
	);
	const legacy = { status: "ok", service: "bitovp-web" };
	assert.throws(
		() => inspectPublication(legacy, "a".repeat(40), "candidate"),
		/revision/,
	);
	assert.deepEqual(
		inspectPublication(
			legacy,
			"bd9b4a6bd4c690238150046a2038eef6937391db",
			"candidate",
		),
		{ observedIdentity: false },
	);
});

test("all deployment units stay under the dev namespace and user script", () => {
	const units = unitFiles(
		"/home/operator/.local/share/bitovp-dev",
		"/opt/bitovp/node/bin/node",
	);
	assert.equal(Object.keys(units).length, 6);
	for (const [name, content] of Object.entries(units)) {
		assert.match(name, /^bitovp-dev-main-/);
		assert.doesNotMatch(
			content,
			/\bsudo\b|bitovp-worker\.service|bitovp-web\.service/,
		);
	}
	assert.match(units["bitovp-dev-main-update.timer"], /OnUnitInactiveSec=120s/);
	assert.match(units["bitovp-dev-main-update.service"], /flock/);
});

test("only marked owned slots may retire and current, rollback and cutover slots are preserved", () => {
	const owner = "f".repeat(32);
	const pending = `${"c".repeat(40)}-30000000cc`;
	const retired = `${"d".repeat(40)}-40000000dd`;
	const foreign = `${"e".repeat(40)}-50000000ee`;
	const records = [
		...[previous, candidate, pending, retired].map((slot) => ({
			slot,
			marker: { owner, slot },
		})),
		{ slot: foreign, marker: { owner: "e".repeat(32), slot: foreign } },
		{ slot: "published", marker: { owner, slot: "published" } },
		{ slot: `${"0".repeat(40)}-0000000000`, marker: { owner, slot: retired } },
	];
	assert.deepEqual(
		retirementPlan(records, owner, [previous, candidate, pending]),
		[retired],
	);
});

test("a failed revision backs off without holding up a newly merged commit", () => {
	const failure = { revision: "a".repeat(40), failedAt: 1_000_000 };
	assert(retryDeferred(failure, failure.revision, failure.failedAt + 1_000));
	assert(!retryDeferred(failure, "b".repeat(40), failure.failedAt + 1_000));
	assert(
		!retryDeferred(failure, failure.revision, failure.failedAt + 10 * 60_000),
	);
});
