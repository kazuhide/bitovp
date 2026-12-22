// Run once in the Worker image. The host owns Compose and the project lock.
// stdout is a line protocol. Never forward driver errors, Redis keys or registration URLs.
import { execFile } from "node:child_process";
import { createRequire, registerHooks } from "node:module";
import { isIPv4 } from "node:net";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
	queueBlocked,
	queueSnapshot,
} from "../aws-cpu-demo/host-scripts/queues.mjs";
import {
	aisaBlocked,
	checkLiveInventory,
	databaseBlockers,
	fence,
} from "../aws-cpu-demo/host-scripts/workload.mjs";
import {
	ingressStatus,
	initialDnsWaitMs,
	probeIngress,
	startTime,
} from "./local-ingress.mjs";

const worker = new URL("../../apps/worker/", import.meta.url);
const workerPackage = new URL("package.json", worker);
const fromWorker = createRequire(workerPackage);
const fromDatabase = createRequire(
	new URL("../../packages/db/package.json", import.meta.url),
);
const workload = new URL(
	"../aws-cpu-demo/host-scripts/workload.mjs",
	import.meta.url,
);

// The Worker-only pnpm install includes tsx under apps/worker, not under
// deploy/. Redirect only the lazy AISA parser import from workload.mjs.
export function runtimeModules() {
	const { Pool } = fromDatabase("pg");
	const { Redis } = fromWorker("ioredis");
	const hook = registerHooks({
		resolve(name, context, resolve) {
			if (name === "tsx/cjs/api" && context.parentURL === workload.href)
				return resolve(name, { ...context, parentURL: workerPackage.href });
			return resolve(name, context);
		},
	});
	return { Pool, Redis, aisaBlocked, close: () => hook.deregister() };
}

export function liveInventory(run = promisify(execFile)) {
	return checkLiveInventory(async (...args) => {
		// Reuse the AWS script, arguments and receipt validation. We already
		// run in the image, so discard just the outer Compose invocation.
		const index = args.indexOf("node");
		if (index < 0) throw new Error("Missing inventory command");
		const { stdout } = await run(process.execPath, args.slice(index + 1), {
			cwd: worker,
			timeout: 30000,
			killSignal: "SIGKILL",
			maxBuffer: 65536,
		});
		return stdout;
	});
}

export function runtimeUrl(env) {
	const url = env.DATABASE_URL;
	if (
		!/^postgresql:\/\/bitovp_runtime:[a-f0-9]{64}@postgres:5432\/bitovp$/.test(
			url,
		) ||
		env.COMPOSE_DATABASE_URL !== url ||
		env.REDIS_URL !== "redis://redis:6379"
	)
		throw new Error("Invalid runtime environment");
	return url;
}

export async function workloadCounts(pool, redis, inspectLive = liveInventory) {
	const counts = {};
	const blockers = await databaseBlockers(pool, counts, inspectLive);
	const busy = Object.fromEntries(blockers.map((name) => [name, counts[name]]));
	const state = await queueSnapshot(redis);
	if (queueBlocked(state)) {
		const queues = state.queues.filter(
			(q) =>
				q.active ||
				q.stalled ||
				q.paused ||
				q.pending.some((j) => !j.controlPending),
		).length;
		if (queues) busy.REDIS_BUSY_QUEUES = queues;
		if (state.resourceOwners) busy.REDIS_OWNERS = state.resourceOwners;
		if (state.unknownQueues.length)
			busy.REDIS_UNKNOWN_QUEUES = state.unknownQueues.length;
		if (!queues && !state.resourceOwners && !state.unknownQueues.length)
			throw new Error("Incomplete queue inspection");
	}
	return busy;
}

async function* commands(input) {
	let buffer = "";
	for await (const chunk of input) {
		buffer += chunk.toString();
		let end = buffer.indexOf("\n");
		while (end >= 0) {
			yield buffer.slice(0, end).replace(/\r$/, "");
			buffer = buffer.slice(end + 1);
			end = buffer.indexOf("\n");
		}
		if (buffer.length > 128) throw new Error("Invalid input");
	}
	// EOF does not commit an incomplete RELEASE_AND_RESCAN.
	throw new Error("Host disconnected");
}

async function nextCommand(lines, held, heartbeat, idleMs) {
	const pending = lines.next();
	const end = performance.now() + idleMs;
	for (;;) {
		let timer;
		const tick = new Promise((resolve) => {
			timer = setTimeout(resolve, Math.min(heartbeat, end - performance.now()));
		});
		let result;
		try {
			result = await Promise.race([pending, tick]);
		} finally {
			clearTimeout(timer);
		}
		if (performance.now() >= end) throw new Error("Host timeout");
		await held.verify();
		if (result) return result.value;
	}
}

// Bound the entire multi-tenant scan as well as individual driver calls.
// The scan uses independent read-only connections. Any timeout must release
// the dedicated fence even if a reader is still waiting for its driver.
async function inspect(scan, timeout) {
	let timer;
	try {
		return await Promise.race([
			scan(),
			new Promise((_, reject) => {
				timer = setTimeout(() => reject(new Error("Scan timeout")), timeout);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

export async function stopSession(
	mode,
	{
		acquire,
		scan,
		input,
		write,
		heartbeat = 500,
		idleMs = 210000,
		scanMs = 60000,
	},
) {
	let held;
	let failure = "ERROR LOCK_FAILED";
	let reply;
	let code = 1;
	try {
		held = await acquire();
		failure = "ERROR CHECK_FAILED";
		let busy = await inspect(scan, scanMs);
		failure = "LOCK_LOST";
		await held.verify();
		if (!Object.keys(busy).length && mode === "stop") {
			const lines = commands(input);
			write("FENCE_READY");
			for (;;) {
				const command = await nextCommand(lines, held, heartbeat, idleMs);
				if (command === "RELEASE_AND_RESCAN") break;
				if (command !== "VERIFY") {
					const address = /^STOPPING_WORKER ([\d.]+)$/.exec(command)?.[1];
					if (!isIPv4(address) || /^(0|127)\./.test(address))
						throw new Error("Invalid command");
					// The host checks the stopping Worker's ID and disconnect
					// logs. The DB additionally checks the exact blocked UPDATE.
					await held.cancelPreviewSweep(address);
				}
				write("VERIFIED");
			}
		}
		const lock = held;
		held = null;
		await lock.release();
		if (!Object.keys(busy).length && mode === "stop") {
			failure = "ERROR RESCAN_FAILED";
			busy = await inspect(scan, scanMs);
		}
		if (Object.keys(busy).length) {
			reply = `BLOCKED ${JSON.stringify(busy)}`;
			code = 3;
		} else {
			reply = mode === "check" ? "CLEAR" : "RESCAN_OK";
			code = 0;
		}
	} catch (error) {
		if (held) await held.release().catch(() => {});
		reply =
			error?.code === "55P03" && failure === "ERROR LOCK_FAILED"
				? "ERROR LOCK_BUSY"
				: failure;
	}
	write(reply);
	return code;
}

const probeErrors = new Set([
	"TUNNEL_UNAVAILABLE",
	"INGRESS_NOT_READY",
	"PUBLIC_HEALTH_FAILED",
	"PUBLIC_UI_NOT_BLOCKED",
]);

export async function main(
	[mode = "stop", since, ...extra],
	env,
	input,
	write,
) {
	if (
		extra.length ||
		!["stop", "check", "status", "probe", "off"].includes(mode) ||
		(since !== undefined && !["probe", "off"].includes(mode))
	)
		throw new Error("Invalid mode");
	const startedAt = startTime(since);
	const url = runtimeUrl(env);
	if (["probe", "off", "status"].includes(mode)) {
		const { createPrismaClient, readIngressSnapshot } =
			fromWorker("@bitovp/db");
		const db = createPrismaClient(url);
		const snapshot = () => readIngressSnapshot(db);
		try {
			const result =
				mode === "status"
					? JSON.stringify(await ingressStatus(db, await snapshot()))
					: await probeIngress(mode, startedAt, snapshot);
			write(result);
			return 0;
		} finally {
			await db.$disconnect();
		}
	}
	const modules = runtimeModules();
	const pool = new modules.Pool({
		connectionString: url,
		max: 3,
		connectionTimeoutMillis: 5000,
		statement_timeout: 10000,
		query_timeout: 12000,
	});
	pool.on("error", () => {});
	const redis = new modules.Redis(env.REDIS_URL, {
		lazyConnect: true,
		retryStrategy: () => null,
		maxRetriesPerRequest: 0,
		connectTimeout: 3000,
		commandTimeout: 5000,
	});
	redis.on("error", () => {});
	try {
		const { rowCount } = await pool.query(
			"SELECT 1 FROM pg_roles WHERE rolname = current_user AND rolname = 'bitovp_runtime' AND NOT rolsuper AND NOT rolbypassrls",
		);
		if (rowCount !== 1) throw new Error("Invalid runtime role");
		return await stopSession(mode, {
			acquire: () => fence(pool),
			scan: () => workloadCounts(pool, redis),
			input,
			write,
		});
	} finally {
		redis.disconnect();
		await pool.end();
		modules.close();
	}
}

if (
	process.argv[1] &&
	pathToFileURL(process.argv[1]).href === import.meta.url
) {
	const write = (line) => process.stdout.write(`${line}\n`);
	// Last resort if a driver cannot settle. Closing the process also tears
	// down the dedicated database connection and rolls the transaction back.
	// In addition to initial DNS, allow 30s for the tunnel, 45s for the
	// snapshot, 20s for HTTP and 15s for final identity and isolation checks.
	const probe = initialDnsWaitMs + 110_000;
	const timeout = setTimeout(() => {
		write("ERROR TIMEOUT");
		process.exit(1);
	}, { status: 30000, off: 50000, probe, check: 60000 }[process.argv[2]] ??
		540000);
	try {
		process.exitCode = await main(
			process.argv.slice(2),
			process.env,
			process.stdin,
			write,
		);
	} catch (error) {
		write(
			`ERROR ${probeErrors.has(error?.message) ? error.message : "HELPER_FAILED"}`,
		);
		process.exitCode = 1;
	} finally {
		clearTimeout(timeout);
		process.stdin.destroy();
	}
}
