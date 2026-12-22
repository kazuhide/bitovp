import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { queueBlocked, queueSnapshot } from "./queues.mjs";
import { checkLiveInventory, databaseBlockers, fence } from "./workload.mjs";

export function drainFile(dir) {
	const path = `${dir}/draining`;
	return {
		async read() {
			try {
				return JSON.parse(await readFile(path, "utf8"));
			} catch (e) {
				if (e.code === "ENOENT") return null;
				throw e;
			}
		},
		async write(meta) {
			await mkdir(dir, { recursive: true, mode: 0o755 });
			const tmp = `${path}.${randomUUID()}`;
			await writeFile(tmp, JSON.stringify(meta), { mode: 0o644, flag: "wx" });
			await rename(tmp, path);
		},
		async clear(ownerRunId, expectedState) {
			const meta = await this.read();
			if (
				!ownerRunId ||
				meta?.ownerRunId !== ownerRunId ||
				meta.state !== expectedState
			)
				throw new Error("DRAIN_CHANGED");
			await unlink(path);
		},
	};
}
export function cleanExit(service, state) {
	return (
		state?.Status === "exited" &&
		state.OOMKilled === false &&
		(service === "gateway" || state.ExitCode === 0 || state.ExitCode === 143)
	);
}
const failure = (code, blockers = []) => ({ ok: false, code, blockers });

// Revision 1 includes pending reset cleanup, exact provider receipts,
// managed route reconciliation and a post-quiescence rescan.
const stopProtocol = 1;
export async function safeStop(io, mode) {
	const retire = mode === "--retire";
	const poweroff = retire || mode === "--poweroff";
	const drain = io.drain;
	let stage = "PREFLIGHT";
	const mine = {
		ownerRunId: randomUUID(),
		state: "draining",
		startedAt: new Date().toISOString(),
	};
	let held,
		stopping = false,
		blockers = [];
	async function recover(record) {
		const pending = { ...record, state: "recovery_pending" };
		await drain.write(pending);
		await io.up();
		await io.healthy();
		await drain.clear(record.ownerRunId, pending.state);
	}
	try {
		const existing = await drain.read();
		if (mode === "--status") {
			const healthy = await io.healthy(true).then(
				() => true,
				() => false,
			);
			const counts = {};
			return {
				ok: true,
				stopProtocol,
				retirementProtocol: 1,
				healthy,
				counts,
				blockers: [
					...(existing ? ["DRAIN_ACTIVE"] : []),
					...(await io.blockers(counts)),
				],
			};
		}
		if (existing) {
			// Never adopt someone else's gate for a new shutdown. A failed recovery
			// leaves its original owner and gate in place for the next operator.
			if (
				!existing.ownerRunId ||
				!["draining", "recovery_pending"].includes(existing.state)
			)
				return failure("DRAIN_CHANGED");
			if (
				existing.state === "draining" &&
				mode !== "--resume" &&
				Date.now() - Date.parse(existing.startedAt) < 300000
			)
				return failure("DRAIN_ACTIVE");
			try {
				await recover(existing);
			} catch {
				await io.alert("RECOVERY_PENDING");
				return failure("RECOVERY_PENDING");
			}
			return mode === "--resume"
				? { ok: true, resumed: true }
				: failure("RECOVERED_RETRY");
		}
		if (mode === "--resume") {
			await io.up();
			await io.healthy();
			return { ok: true, resumed: true };
		}
		await drain.write(mine);
		stage = "WATCH_ROUTE_SYNC_FAILED";
		await io.reconcile?.();
		stage = "LOCK_BUSY";
		held = await io.fence(retire);
		stage = "WORKLOAD_CHECK_FAILED";
		blockers = await io.blockers(undefined, retire);
		if (blockers.length) {
			stage = "ACTIVE_WORK";
			throw new Error(stage);
		}
		for (const service of ["web", "worker", "gateway"]) {
			stage = "LOCK_LOST";
			await held.verify();
			stopping = true;
			stage = "SERVICE_STOP_FAILED";
			const state = await io.stop(service, held);
			if (!cleanExit(service, state)) {
				blockers = [service];
				throw new Error(stage);
			}
			stage = "LOCK_LOST";
			await held.verify();
		}
		const lock = held;
		held = null;
		await lock.release();
		stage = "WATCH_ROUTE_SYNC_FAILED";
		await io.reconcile?.();
		stage = "QUIESCENCE_FAILED";
		blockers = await io.blockers(undefined, retire);
		if (blockers.length) throw new Error(stage);
		await io.close();
		stage = "COMPOSE_STOP_FAILED";
		await io.stopStack();
		if (poweroff) {
			stage = "POWEROFF_FAILED";
			await io.poweroff();
		}
		return {
			ok: true,
			stopProtocol,
			poweroff,
			...(retire ? { retirementProtocol: 1 } : {}),
			blockers: [],
		};
	} catch {
		if (held) await held.release().catch(() => {});
		if (stopping) {
			await io.alert(stage);
			try {
				await recover(mine);
			} catch {
				await io.alert("RECOVERY_PENDING");
				return failure("RECOVERY_PENDING", blockers);
			}
		} else if (stage !== "PREFLIGHT") {
			await drain.clear(mine.ownerRunId, "draining");
		}
		return failure(stage, blockers);
	}
}
const exec = promisify(execFile);
const run = async (file, args, timeout = 180000) =>
	(await exec(file, args, { timeout, maxBuffer: 256 * 1024 })).stdout.trim();
const compose = (...args) =>
	run("docker", [
		"compose",
		"-f",
		"docker-compose.yml",
		"-f",
		"deploy/aws-cpu-demo/docker-compose.aws.yml",
		...args,
	]);
export async function supervisedStop(stop, verify, period = 400) {
	let completed = false,
		failed = false,
		lost = false;
	const task = stop()
		.catch(() => {
			failed = true;
		})
		.finally(() => {
			completed = true;
		});
	// Wait for a command already sent to Docker to settle before attempting
	// recovery. A late STOP must never race the recovery's compose up.
	while (!completed) {
		await Promise.race([task, sleep(period)]);
		if (!completed && !lost)
			try {
				await verify();
			} catch {
				lost = true;
			}
	}
	if (failed || lost) throw new Error(lost ? "LOCK_LOST" : "STOP_FAILED");
}
// A preview sweep or retirement-time tombstone prune can start after admission closes.
// Only the stopping Worker's own disconnect stall permits a targeted cancel.
// The fence and both workload scans remain mandatory, even after cancellation.
export function monitorStop(service, id, held, execute = run, now = Date.now) {
	if (service !== "worker") return held.verify;
	const started = now();
	let nextProbe = started + 10000;
	return async () => {
		await held.verify();
		if (now() < nextProbe) return;
		nextProbe = now() + 2000;
		const logs = await execute(
			"docker",
			["logs", "--since", new Date(started).toISOString(), "--tail", "200", id],
			3000,
		);
		const signal = logs.lastIndexOf(
			"[worker] SIGTERM received, closing workers",
		);
		if (
			signal < 0 ||
			!/^\[worker\] shutdown pending disconnect after \d+ms$/m.test(
				logs.slice(signal),
			)
		)
			return;
		const identity = await execute(
			"docker",
			[
				"inspect",
				"--format",
				'{{.Id}} {{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}} {{.State.Status}} {{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}',
				id,
			],
			3000,
		);
		const worker =
			/^([a-f0-9]{64}) bitovp worker running (172\.30\.0\.\d{1,3})$/.exec(
				identity,
			);
		if (!worker?.[1].startsWith(id) || !isIPv4(worker[2])) return;
		await held.cancelPreviewSweep(worker[2]);
	};
}

export async function runtime() {
	const { Pool } = await import("pg");
	const { Redis } = await import("ioredis");
	const pool = new Pool({
		connectionString: process.env.DATABASE_URL,
		connectionTimeoutMillis: 5000,
		statement_timeout: 10000,
		query_timeout: 12000,
		max: 3,
	});
	pool.on("error", () => {});
	const redis = new Redis(process.env.REDIS_URL, {
		lazyConnect: true,
		retryStrategy: () => null,
		maxRetriesPerRequest: 0,
		connectTimeout: 3000,
		commandTimeout: 5000,
	});
	redis.on("error", () => {});
	let closed = false;
	return {
		drain: drainFile("/run/bitovp-gateway"),
		async blockers(counts, retire) {
			const db = await databaseBlockers(
				pool,
				counts,
				() => checkLiveInventory(compose),
				retire,
			);
			if (queueBlocked(await queueSnapshot(redis)))
				db.push("QUEUE_ACTIVE_WORK");
			return db;
		},
		async reconcile() {
			if (process.env.BITOVP_AWS_WATCH_SYNC_SOCKET)
				await run(
					process.execPath,
					[
						fileURLToPath(
							new URL("./bitovp-watch-route-sync.mjs", import.meta.url),
						),
						"--reconcile",
						"--for-stop",
					],
					70000,
				);
		},
		fence: (retire) => fence(pool, retire),
		async stop(service, held, candidateId) {
			// During a failed deployment, Compose ps may omit restarting
			// containers. Stop the exact ID from the checked project inventory.
			const id = candidateId ?? (await compose("ps", "-q", service));
			if (!/^[0-9a-f]{12,64}$/.test(id)) throw new Error("CONTAINER_MISSING");
			await held.verify();
			await supervisedStop(
				() =>
					candidateId ? run("docker", ["stop", id]) : compose("stop", service),
				monitorStop(service, id, held),
			);
			return JSON.parse(
				await run("docker", ["inspect", "--format", "{{json .State}}", id]),
			);
		},
		stopStack: () => run("systemctl", ["stop", "bitovp-compose.service"]),
		async up() {
			await run("systemctl", ["start", "bitovp-compose.service"], 330000);
			await compose("up", "-d");
		},
		healthy: (quick) =>
			run(
				"deploy/aws-cpu-demo/host-scripts/wait-healthy.sh",
				[],
				quick ? 8000 : 250000,
			),
		poweroff: () =>
			run("systemd-run", ["--on-active=3s", "/usr/sbin/poweroff"]),
		async close() {
			if (!closed) {
				closed = true;
				redis.disconnect();
				await pool.end();
			}
		},
		async alert(code) {
			console.error("bitovp safe stop", code);
			if (process.env.ALERT_TOPIC_ARN)
				await run(
					"aws",
					[
						"sns",
						"publish",
						"--topic-arn",
						process.env.ALERT_TOPIC_ARN,
						"--message",
						`bitovp safe stop ${code}`,
					],
					10000,
				).catch(() => {});
		},
	};
}
if (
	process.argv[1] &&
	pathToFileURL(process.argv[1]).href === import.meta.url
) {
	let io;
	try {
		const mode = process.argv[2] ?? "";
		if (
			!["", "--resume", "--status", "--poweroff", "--retire"].includes(mode) ||
			process.argv.length > 3
		)
			throw new Error("Invalid option");
		io = await runtime();
		const result = await safeStop(io, mode);
		console.log(JSON.stringify(result));
		if (!result.ok) process.exitCode = 1;
	} catch {
		console.log(JSON.stringify(failure("SAFE_STOP_FAILED")));
		process.exitCode = 1;
	} finally {
		await io?.close();
	}
}
