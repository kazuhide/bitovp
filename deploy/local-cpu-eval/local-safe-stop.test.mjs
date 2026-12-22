import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { PassThrough, Readable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { queues } from "../aws-cpu-demo/host-scripts/queues.mjs";
import { conditions, fence } from "../aws-cpu-demo/host-scripts/workload.mjs";
import { ingressStatus, probeIngress, startTime } from "./local-ingress.mjs";
import {
	liveInventory,
	runtimeModules,
	runtimeUrl,
	stopSession,
	workloadCounts,
} from "./local-safe-stop-helper.mjs";

const worker = new URL("../../apps/worker/", import.meta.url);
const dbUrl = `postgresql://bitovp_runtime:${"7".repeat(64)}@postgres:5432/bitovp`;
const env = {
	DATABASE_URL: dbUrl,
	COMPOSE_DATABASE_URL: dbUrl,
	REDIS_URL: "redis://redis:6379",
};

test("only local runtime credentials reach PostgreSQL and Redis", () => {
	assert.equal(runtimeUrl(env), dbUrl);
	for (const overrides of [
		{ DATABASE_URL: dbUrl.replace("bitovp_runtime", "bitovp") },
		{ DATABASE_URL: `${dbUrl}?user=bitovp` },
		{ COMPOSE_DATABASE_URL: "other" },
		{ REDIS_URL: "redis://localhost:6379" },
		{ DATABASE_URL: undefined },
	]) {
		assert.throws(
			() => runtimeUrl({ ...env, ...overrides }),
			/^Error: Invalid runtime environment$/,
		);
	}
});

test("Worker-only dependency resolution for PG, Redis, AISA, live inventory and ingress", async () => {
	const modules = runtimeModules();
	try {
		assert.equal(typeof modules.Pool, "function");
		assert.equal(typeof modules.Redis, "function");
		assert.equal(
			await modules.aisaBlocked({ aisaAnalysisId: "pending" }, {}),
			true,
		);
	} finally {
		modules.close();
	}
	const result = await liveInventory(async (node, args, options) => {
		assert.equal(node, process.execPath);
		assert.deepEqual(args.slice(0, 4), [
			"--import",
			"tsx",
			"--input-type=module",
			"--eval",
		]);
		assert.equal(
			args[4],
			readFileSync(
				new URL(
					"../aws-cpu-demo/host-scripts/live-inventory.mjs",
					import.meta.url,
				),
				"utf8",
			),
		);
		assert.equal(fileURLToPath(options.cwd), fileURLToPath(worker));
		assert.ok(options.timeout > 0);
		// Prove the evaluation context actually resolves Worker dependencies.
		// Never connect to the developer's database or run live inventory here.
		const probe = `
			import {createRequire} from "node:module";
			const db = createRequire(import.meta.url)("@bitovp/db");
			for (const name of ["createPrismaClient","readResetRtmpArchives","readIngressSnapshot"])
				if (typeof db[name] !== "function") process.exit(1);
			console.log(JSON.stringify({remaining: 9}));
		`;
		return promisify(execFile)(node, [...args.slice(0, 4), probe], {
			...options,
			env: { PATH: process.env.PATH },
		});
	});
	assert.equal(result, 9);
	for (const value of [null, -1, "1", 0.5]) {
		await assert.rejects(
			liveInventory(async () => ({
				stdout: JSON.stringify({ remaining: value }),
			})),
			/Invalid live inventory/,
		);
	}
});

test("exact AWS table locks and all-tenant RLS scans include AISA, Live and queue owners", async () => {
	const tables = Object.keys(conditions).sort();
	assert.equal(tables.length, 23);
	const trace = [];
	let tenant;
	const client = {
		async query(sql, args) {
			if (sql.startsWith("LOCK TABLE")) {
				assert.equal(
					sql,
					"LOCK TABLE " +
						tables.map((t) => `ONLY public."${t}"`).join(", ") +
						" IN EXCLUSIVE MODE NOWAIT",
				);
				trace.push("LOCK");
			} else if (sql.includes("FROM pg_locks")) {
				assert.deepEqual(args, [tables]);
				return { rows: [{ n: tables.length }] };
			} else if (sql.includes('FROM public."Organization"')) {
				return { rows: [{ id: "first" }, { id: "second" }] };
			} else if (sql.startsWith("SELECT set_config")) {
				tenant = args[0];
				trace.push(tenant);
			} else if (sql.includes(" AS blocker")) {
				return {
					rows: tables.map((blocker) => {
						assert.ok(
							sql.includes(
								`FROM public."${blocker}" j WHERE ${conditions[blocker]}`,
							),
						);
						return {
							blocker,
							n: blocker === "EncodingJob" && tenant === "second" ? 2 : 0,
						};
					}),
				};
			} else if (sql.includes('SELECT 1 FROM public."LiveChannel"')) {
				return { rowCount: tenant === "second" ? 1 : 0 };
			} else if (sql.includes("to_jsonb")) {
				return {
					rows:
						tenant === "second"
							? [{ run: { aisaAnalysisId: "pending" }, channel: {} }]
							: [],
				};
			} else trace.push(sql);
			return { rows: [] };
		},
		on() {},
		off() {},
		release() {},
	};
	const pool = { connect: async () => client };
	const redis = {
		scan: async () => ["0", ["bull:private-key:1"]],
		eval: async () => [
			1,
			queues.map((q, i) => [q, i === 0 ? 1 : 0, 0, 0, i === 1 ? 1 : 0]),
		],
	};
	const runtime = runtimeModules();
	const held = await fence(pool);
	try {
		const counts = await workloadCounts(pool, redis, async () => 5);
		assert.deepEqual(counts, {
			EncodingJob: 2,
			AISA: 1,
			LiveEncoderHistory: 5,
			REDIS_OWNERS: 1,
			REDIS_BUSY_QUEUES: 2,
			REDIS_UNKNOWN_QUEUES: 1,
		});
	} finally {
		await held.release();
		runtime.close();
	}
	assert.deepEqual(trace, [
		"BEGIN",
		"LOCK",
		"BEGIN READ ONLY",
		"first",
		"COMMIT",
		"BEGIN READ ONLY",
		"second",
		"COMMIT",
		"ROLLBACK",
	]);
});

function session({
	scans = [{}, {}],
	commands = [],
	verifyFailure,
	cancelFailure,
	releaseFailure,
} = {}) {
	const trace = [];
	const output = [];
	const calls = (event) => trace.push(event);
	let verifies = 0,
		locked = false;
	const io = {
		input: Readable.from(commands),
		write(line) {
			output.push(line);
			calls(line);
		},
		async acquire() {
			locked = true;
			calls("lock");
			return {
				async verify() {
					assert.equal(locked, true);
					calls("verify");
					if (++verifies === verifyFailure) throw new Error("private");
				},
				async cancelPreviewSweep(addr) {
					assert.equal(locked, true);
					calls(`cancel ${addr}`);
					if (cancelFailure) throw new Error("private");
				},
				async release() {
					assert.equal(locked, true);
					calls("unlock");
					locked = false;
					if (releaseFailure) throw new Error("private");
				},
			};
		},
		async scan() {
			calls(locked ? "fenced" : "rescan");
			const counts = scans.shift();
			if (!counts) throw new Error("private");
			return counts;
		},
	};
	return { trace, output, io };
}

test("stop checks each line, targets only the requested Worker, then unlocks before the second scan", async () => {
	const { trace, io } = session({
		commands: [
			"VERIFY\r\nSTOPPING_",
			"WORKER 172.31.0.13\nVERIFY\nRELEASE_AND_RESCAN\n",
		],
	});
	assert.equal(await stopSession("stop", io), 0);
	assert.deepEqual(trace, [
		"lock",
		"fenced",
		"verify",
		"FENCE_READY",
		"verify",
		"VERIFIED",
		"verify",
		"cancel 172.31.0.13",
		"VERIFIED",
		"verify",
		"VERIFIED",
		"verify",
		"unlock",
		"rescan",
		"RESCAN_OK",
	]);
});

test("check releases the fence without starting a shutdown; initial and late work block shutdown", async () => {
	const clear = session();
	assert.equal(await stopSession("check", clear.io), 0);
	assert.deepEqual(clear.trace, [
		"lock",
		"fenced",
		"verify",
		"unlock",
		"CLEAR",
	]);
	for (const mode of ["stop", "check"]) {
		const busy = session({ scans: [{ LiveChannel: 2 }] });
		assert.equal(await stopSession(mode, busy.io), 3);
		assert.deepEqual(busy.trace, [
			"lock",
			"fenced",
			"verify",
			"unlock",
			'BLOCKED {"LiveChannel":2}',
		]);
	}
	const late = session({
		scans: [{}, { EncodingJob: 1 }],
		commands: ["RELEASE_AND_RESCAN\n"],
	});
	assert.equal(await stopSession("stop", late.io), 3);
	assert.deepEqual(late.output, ["FENCE_READY", 'BLOCKED {"EncodingJob":1}']);
	assert.ok(late.trace.indexOf("unlock") < late.trace.indexOf("rescan"));
});

test("lost fence, input failure and inspection errors cannot grant shutdown", async () => {
	for (const opts of [
		{}, // EOF
		{ commands: ["RELEASE_AND_RESCAN"] }, // partial frame followed by EOF
		{ commands: ["STOPPING_WORKER 127.0.0.1\n"] },
		{ commands: ["STOPPING_WORKER 172.30.0.256\n"] },
		{ commands: ["STOPPING_WORKER 172.30.0.4 extra\n"] },
		{ commands: ["WRONG\n"] },
		{ commands: ["VERIFY\n"], verifyFailure: 2 },
		{ commands: ["STOPPING_WORKER 172.30.0.3\n"], cancelFailure: true },
		{ commands: ["RELEASE_AND_RESCAN\n"], verifyFailure: 2 },
		{ commands: ["RELEASE_AND_RESCAN\n"], releaseFailure: true },
		{ commands: ["RELEASE_AND_RESCAN\n"], scans: [{}] },
		{ scans: [] },
	]) {
		const { trace, io, output } = session(opts);
		assert.equal(await stopSession("stop", io), 1);
		assert.match(
			output.at(-1),
			/^(LOCK_LOST|ERROR (RE)?CHECK_FAILED|ERROR RESCAN_FAILED)$/,
		);
		assert.equal(trace.filter((x) => x === "unlock").length, 1);
		if (!opts.cancelFailure)
			assert.ok(!trace.some((x) => x.startsWith("cancel")));
		assert.ok(!output.includes("RESCAN_OK"));
	}
});

test("idle heartbeat catches a lost lock or stalled host without another command", async () => {
	for (const verifyFailure of [2, undefined]) {
		const { trace, io, output } = session({ verifyFailure });
		io.input = new PassThrough();
		try {
			assert.equal(
				await stopSession("stop", { ...io, heartbeat: 5, idleMs: 50 }),
				1,
			);
			assert.deepEqual(output, ["FENCE_READY", "LOCK_LOST"]);
			assert.equal(trace.filter((x) => x === "unlock").length, 1);
		} finally {
			io.input.destroy();
		}
	}
});

const start = Date.parse("2026-12-18T00:00:00Z");
const hostname = "test-host.trycloudflare.com";
const baseUrl = `https://${hostname}`;
const metrics = "http://ingress:20241/quicktunnel";
const healthUrl = `${baseUrl}/api/health`;
const uiUrl = `${baseUrl}/`;
const blocked = { error: "This host serves only the webhook receiver" };
const ready = { status: "ok", service: "bitovp-web" };
const snapshot = {
	mode: "quick-tunnel",
	current: {
		baseUrl,
		source: "cloudflared-quicktunnel",
		observedAt: new Date(start - 360000).toISOString(),
	},
	checkedAt: new Date(start).toISOString(),
};

function probeIO(override) {
	const calls = [];
	let now = start;
	const io = {
		now: () => now,
		pause: async (ms) => {
			now += ms;
		},
		request: async (url, options) => {
			calls.push({ url, options });
			const result = override?.(url, now);
			if (result) return result;
			if (url === metrics) return new Response(JSON.stringify({ hostname }));
			if (url === healthUrl) return Response.json(ready);
			if (url === uiUrl) return Response.json(blocked, { status: 403 });
			throw new Error("Unexpected URL");
		},
	};
	return { calls, io };
}

test("probes wait for a matching fresh checkedAt even on a stable tunnel, retry stale Web caches, then demand an isolated UI", async () => {
	assert.equal(startTime(String(start), start), start);
	assert.equal(startTime(String(start / 1000), start), start);
	assert.equal(startTime(new Date(start).toISOString(), start), start);
	assert.equal(startTime(undefined, start), start);
	assert.throws(() => startTime("malformed", start));
	const order = [];
	let tries = 0;
	const { io, calls } = probeIO((url) => {
		order.push(url);
		if (url === healthUrl && ++tries <= 5)
			return Response.json({ error: "Host is not allowed" }, { status: 403 });
	});
	const rows = [
		null,
		{
			...snapshot,
			current: {
				...snapshot.current,
				baseUrl: "https://wrong.trycloudflare.com",
			},
		},
		{ ...snapshot, checkedAt: new Date(start - 1000).toISOString() },
		snapshot,
	];
	const result = await probeIngress(
		"probe",
		start,
		async () => {
			order.push("db");
			return rows.shift();
		},
		io,
	);
	assert.equal(result, `PROBE_OK ${baseUrl}`);
	assert.equal(io.now(), start + 18000);
	assert.deepEqual(order, [
		metrics,
		"db",
		"db",
		"db",
		"db",
		...Array(6).fill(healthUrl),
		uiUrl,
	]);
	for (const { options } of calls) {
		assert.equal(options.redirect, "error");
		assert.equal(options.method, "GET");
		assert.equal(options.cache, "no-store");
		assert.deepEqual(options.headers, { accept: "application/json" });
		assert.ok(options.signal instanceof AbortSignal);
	}
});

test("the tunnel probe never follows a supplied origin or contacts a stale snapshot", async () => {
	for (const invalid of [
		"",
		"evil.example",
		"host.trycloudflare.com.example",
		"one.two.trycloudflare.com",
		"localhost@host.trycloudflare.com",
		"host.trycloudflare.com/token",
		"host.trycloudflare.com:443",
		"127.0.0.1",
	]) {
		const { calls, io } = probeIO(() => Response.json({ hostname: invalid }));
		await assert.rejects(
			probeIngress("probe", start, () => snapshot, io),
			/TUNNEL_UNAVAILABLE/,
		);
		assert.ok(calls.every(({ url }) => url === metrics));
		assert.equal(io.now(), start + 30000);
	}
	for (const value of [
		null,
		{ ...snapshot, checkedAt: new Date(start - 1).toISOString() },
		{ ...snapshot, mode: "static" },
		{
			...snapshot,
			current: { ...snapshot.current, source: "PUBLIC_BASE_URL" },
		},
		{
			...snapshot,
			current: {
				...snapshot.current,
				baseUrl: "https://other.trycloudflare.com",
			},
		},
	]) {
		const { calls, io } = probeIO();
		await assert.rejects(
			probeIngress("probe", start, () => value, io),
			/INGRESS_NOT_READY/,
		);
		assert.deepEqual(
			calls.map(({ url }) => url),
			[metrics],
		);
		assert.equal(io.now(), start + 45000);
	}
});

test("public checks require the exact health and UI status, JSON content type and payload", async () => {
	for (const [target, status, body, type] of [
		[healthUrl, 503, ready],
		[healthUrl, 200, { ...ready, status: "degraded" }],
		[healthUrl, 200, { ...ready, service: "wrong" }],
		[healthUrl, 200, ready, "text/html"],
		[uiUrl, 200, blocked],
		[uiUrl, 403, { error: "access denied" }],
		[uiUrl, 403, blocked, "text/html"],
	]) {
		const { calls, io } = probeIO(
			(url) =>
				url === target &&
				new Response(JSON.stringify(body), {
					status,
					headers: {
						"content-type": type ?? "application/json; charset=utf-8",
					},
				}),
		);
		await assert.rejects(
			probeIngress("probe", start, () => snapshot, io),
			target === healthUrl ? /PUBLIC_HEALTH_FAILED/ : /PUBLIC_UI_NOT_BLOCKED/,
		);
		if (target === healthUrl) {
			assert.ok(!calls.some((c) => c.url === uiUrl));
			assert.equal(io.now(), start + 20000);
		}
	}
});

function networkFailure(code) {
	return new TypeError("private network details", { cause: { code } });
}

function freshSnapshot(io) {
	return { ...snapshot, checkedAt: new Date(io.now()).toISOString() };
}

test("initial DNS propagation can recover from a cached negative answer just before ten minutes", async () => {
	for (const code of ["ENOTFOUND", "EAI_AGAIN"]) {
		const { io, calls } = probeIO((url, now) => {
			if (url === healthUrl && now < start + 595_000)
				throw networkFailure(code);
		});
		assert.equal(
			await probeIngress("probe", start, () => freshSnapshot(io), io),
			`PROBE_OK ${baseUrl}`,
		);
		assert.equal(io.now(), start + 597_000);
		assert.equal(calls.at(-1).url, uiUrl);
		assert.ok(
			calls.every(
				({ url, options }) =>
					[metrics, healthUrl, uiUrl].includes(url) &&
					options.redirect === "error",
			),
		);
	}
});

test("only an uninterrupted initial DNS failure has a ten-minute allowance", async () => {
	for (const [failure, elapsed] of [
		["dns", 600_000],
		["refused", 20_000],
		["dns after HTTP", 20_000],
		["DNS then HTTP", 617_000],
		["DNS then reset", 617_000],
	]) {
		const { io, calls } = probeIO((url, now) => {
			if (url !== healthUrl) return;
			if (failure === "refused") throw networkFailure("ECONNREFUSED");
			if (failure === "dns after HTTP" && now === start)
				return Response.json({}, { status: 503 });
			if (now >= start + 597_000) {
				if (failure === "DNS then HTTP")
					return Response.json({}, { status: 503 });
				if (failure === "DNS then reset") throw networkFailure("ECONNRESET");
			}
			throw networkFailure("ENOTFOUND");
		});
		await assert.rejects(
			probeIngress("probe", start, () => freshSnapshot(io), io),
			{ message: "PUBLIC_HEALTH_FAILED" },
		);
		assert.equal(io.now(), start + elapsed, failure);
		assert.ok(!calls.some(({ url }) => url === uiUrl));
	}
});

test("a DNS retry revalidates the same live tunnel and fresh DB snapshot before public access", async () => {
	for (const change of ["metrics", "snapshot", "stale"]) {
		const { io, calls } = probeIO((url, now) => {
			if (url === metrics && change === "metrics" && now >= start + 510_000)
				return Response.json({ hostname: "replaced.trycloudflare.com" });
			if (url === healthUrl && now < start + 510_000)
				throw networkFailure("ENOTFOUND");
		});
		const read = () => {
			if (io.now() < start + 510_000 || change === "metrics")
				return freshSnapshot(io);
			if (change === "stale") return snapshot;
			return {
				...freshSnapshot(io),
				current: {
					...snapshot.current,
					baseUrl: "https://replaced.trycloudflare.com",
				},
			};
		};
		await assert.rejects(probeIngress("probe", start, read, io), {
			message:
				change === "metrics" ? "TUNNEL_UNAVAILABLE" : "INGRESS_NOT_READY",
		});
		assert.equal(io.now(), start + 510_000);
		assert.equal(calls.at(-1).url, metrics);
		assert.ok(
			!calls.some(({ url }) => url === uiUrl || url.includes("replaced")),
		);
	}
});

test("DNS recovery still requires the receiver-only 403 and rejects a swap before the root check", async () => {
	for (const swap of [true, false]) {
		let recovered = false;
		const { io, calls } = probeIO((url, now) => {
			if (url === healthUrl) {
				if (now < start + 150_000) throw networkFailure("EAI_AGAIN");
				recovered = true;
			}
			if (url === uiUrl) return Response.json(blocked);
		});
		const read = () =>
			recovered && swap
				? { ...freshSnapshot(io), mode: "none", current: null }
				: freshSnapshot(io);
		await assert.rejects(probeIngress("probe", start, read, io), {
			message: swap ? "INGRESS_NOT_READY" : "PUBLIC_UI_NOT_BLOCKED",
		});
		assert.equal(io.now(), start + 150_000);
		assert.equal(
			calls.some(({ url }) => url === uiUrl),
			!swap,
		);
	}
});

test("off waits for a fresh none snapshot and never opens the tunnel", async () => {
	const { calls, io } = probeIO();
	const off = { mode: "none", current: null, checkedAt: snapshot.checkedAt };
	const rows = [
		snapshot,
		{ ...off, checkedAt: new Date(start - 1).toISOString() },
		off,
	];
	assert.equal(
		await probeIngress("off", start, () => rows.shift(), io),
		"OFF_OK",
	);
	assert.equal(io.now(), start + 2000);
	assert.deepEqual(calls, []);
});

test("status only reports public origin and aggregate registration counts, never paths, IDs or notes", async () => {
	const reads = [];
	const db = {
		organization: { findMany: async () => [{ id: "first" }, { id: "second" }] },
		$transaction: async (callback) =>
			callback({
				$executeRaw: async ([sql]) => {
					assert.equal(sql, "SET TRANSACTION READ ONLY");
				},
				$queryRaw: async ([sql], id) => {
					assert.match(sql, /bitovp.organization_id/);
					reads.push(id);
				},
				webhookRegistration: {
					groupBy: async (args) => {
						assert.deepEqual(args, { by: ["status"], _count: { _all: true } });
						return [
							{ status: "ACTIVE", _count: { _all: 2 }, note: "sensitive" },
						];
					},
				},
			}),
	};
	assert.deepEqual(await ingressStatus(db, snapshot), {
		mode: "quick-tunnel",
		baseUrl,
		checkedAt: snapshot.checkedAt,
		registrations: { ACTIVE: 4, SKIPPED: 0, FAILED: 0, DELETED: 0 },
	});
	assert.deepEqual(reads, ["first", "second"]);
	assert.equal(
		(
			await ingressStatus(db, {
				...snapshot,
				current: { ...snapshot.current, baseUrl: `${baseUrl}/secret` },
			})
		).baseUrl,
		null,
	);
});

test("a timed out scan releases the fence and a contended lock cannot report clear", async () => {
	const hanging = session();
	assert.equal(
		await stopSession("stop", {
			...hanging.io,
			scanMs: 5,
			scan: () => new Promise(() => {}),
		}),
		1,
	);
	assert.deepEqual(hanging.trace, ["lock", "unlock", "ERROR CHECK_FAILED"]);
	const busy = session();
	assert.equal(
		await stopSession("check", {
			...busy.io,
			acquire: async () => {
				throw Object.assign(new Error("private"), { code: "55P03" });
			},
		}),
		1,
	);
	assert.deepEqual(busy.trace, ["ERROR LOCK_BUSY"]);
});

test("the helper rejects an admin URL before attempting any connection and redacts driver inputs", async () => {
	const script = fileURLToPath(
		new URL("./local-safe-stop-helper.mjs", import.meta.url),
	);
	const malformed = dbUrl.replace("bitovp_runtime", "bitovp");
	await assert.rejects(
		promisify(execFile)(
			process.execPath,
			["--import", "tsx", script, "status"],
			{
				cwd: worker,
				env: {
					...env,
					PATH: process.env.PATH,
					DATABASE_URL: malformed,
					COMPOSE_DATABASE_URL: malformed,
				},
			},
		),
		(error) => {
			assert.equal(error.code, 1);
			assert.equal(error.stdout, "ERROR HELPER_FAILED\n");
			assert.ok(!error.stderr.includes(malformed));
			return true;
		},
	);
});
