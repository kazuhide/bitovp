import { strict as assert } from "node:assert";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { test } from "node:test";
import fc from "fast-check";
import { queueBlocked, queues } from "./queues.mjs";
import { drainFile, safeStop, supervisedStop } from "./safe-stop.mjs";

function host(failAt, broken = false) {
	const calls = [];
	let gate = null,
		count = 0;
	const call = async (name) => {
		calls.push(name);
		if (name === failAt || (broken && name === "healthy"))
			throw new Error(name);
	};
	const drain = {
		read: async () => gate,
		write: async (record) => {
			gate = record;
			await call(record.state);
		},
		clear: async (id, state) => {
			assert.equal(gate.ownerRunId, id);
			assert.equal(gate.state, state);
			gate = null;
			await call("clear");
		},
	};
	return {
		calls,
		drain,
		up: () => call("up"),
		healthy: () => call("healthy"),
		alert: () => call("alert"),
		fence: async () => {
			await call("lock");
			return { verify: () => call("verify"), release: () => call("unlock") };
		},
		blockers: async () => {
			await call(++count === 1 ? "scan" : "quiet");
			return failAt === "busy" || (failAt === "late" && count === 2)
				? ["work"]
				: [];
		},
		stop: async (name) => {
			await call(name);
			return {
				Status: "exited",
				ExitCode: name === "worker" ? Number(failAt) || 0 : 143,
				OOMKilled: failAt === "oom" && name === "worker",
			};
		},
		close: () => call("close"),
		stopStack: () => call("stopStack"),
		poweroff: () => call("poweroff"),
	};
}
test("locks through web, worker and gateway then rescans before poweroff", async () => {
	const io = host();
	const receipt = await safeStop(io, "--poweroff");
	assert.deepEqual(receipt, {
		ok: true,
		poweroff: true,
		blockers: [],
		stopProtocol: 1,
	});
	assert.equal((await safeStop(host(), "--status")).stopProtocol, 1);
	assert.deepEqual(io.calls, [
		"draining",
		"lock",
		"scan",
		"verify",
		"web",
		"verify",
		"verify",
		"worker",
		"verify",
		"verify",
		"gateway",
		"verify",
		"unlock",
		"quiet",
		"close",
		"stopStack",
		"poweroff",
	]);
	assert.equal((await io.drain.read()).state, "draining");
	assert.equal((await safeStop(io, "--resume")).resumed, true);
	assert.deepEqual(io.calls.slice(-4), [
		"recovery_pending",
		"up",
		"healthy",
		"clear",
	]);
});
test("contention or unavailable database only releases own gate", async () => {
	for (const failure of ["lock", "verify", "scan", "busy"]) {
		const io = host(failure);
		assert.equal((await safeStop(io, "--poweroff")).ok, false);
		assert.equal(await io.drain.read(), null);
		assert(!io.calls.includes("web"));
	}
});
test("exit 1/137/OOM, lock and rescan errors recover or preserve recovery_pending", async () => {
	for (const failure of [
		"web",
		"worker",
		"gateway",
		"1",
		"137",
		"oom",
		"quiet",
		"late",
		"stopStack",
	]) {
		for (const broken of [true, false]) {
			const io = host(failure, broken);
			assert.equal((await safeStop(io, "--poweroff")).ok, false);
			assert(!io.calls.includes("poweroff"));
			if (broken) {
				const old = await io.drain.read();
				assert.equal(old.state, "recovery_pending");
				assert.equal(
					(await safeStop(io, "--poweroff")).code,
					"RECOVERY_PENDING",
				);
				assert.deepEqual(await io.drain.read(), old);
				assert(!io.calls.includes("clear"));
			} else assert.deepEqual(io.calls.slice(-3), ["up", "healthy", "clear"]);
		}
	}
});
test("arbitrary abnormal exit may not authorize shutdown", async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 0, max: 255 }), async (code) => {
			const io = host(String(code));
			await safeStop(io, "--poweroff");
			assert.equal(io.calls.includes("poweroff"), code === 0 || code === 143);
		}),
		{ seed: 708, numRuns: 512 },
	);
});
test("lost fence while waiting for docker: await stop, never race restore", async () => {
	const stopped = Promise.withResolvers();
	let exited = false;
	await assert.rejects(
		supervisedStop(
			async () => {
				await stopped.promise;
				exited = true;
			},
			async () => {
				stopped.resolve();
				throw new Error("lost");
			},
			1,
		),
		/LOCK_LOST/,
	);
	assert(exited);
});
test("another invocation cannot clear a durable recovery marker", async () => {
	const dir = await mkdtemp(`${tmpdir()}/bitovp-drain-`);
	try {
		const first = drainFile(dir),
			second = drainFile(dir);
		await first.write({ ownerRunId: "a", state: "recovery_pending" });
		await assert.rejects(second.clear("a", "draining"));
		await assert.rejects(second.clear("b", "recovery_pending"));
		assert.equal((await second.read()).state, "recovery_pending");
		await second.clear("a", "recovery_pending");
		assert.equal(await first.read(), null);
	} finally {
		await rm(dir, { recursive: true });
	}
});
test("BullMQ queue contract catches incomplete lists and resource leases", async () => {
	const source = await readFile(
		new URL("../../../packages/core/src/queues.ts", import.meta.url),
		"utf8",
	);
	const names = Array.from(
		source
			.split("export const QUEUE_NAMES = {")[1]
			.split("} as const")[0]
			.matchAll(/^\s*\w+: "([^"]+)",/gm),
		(m) => m[1],
	);
	assert.deepEqual(names.sort(), [...queues].sort());
	const idle = {
		complete: true,
		unknownQueues: [],
		resourceOwners: 0,
		queues: queues.map((name) => ({
			name,
			pending: [{ controlPending: true }],
		})),
	};
	assert(!queueBlocked(idle));
	for (const override of [
		{ complete: false },
		{ unknownQueues: ["other"] },
		{ resourceOwners: 1 },
		{ queues: idle.queues.slice(1) },
	])
		assert(queueBlocked({ ...idle, ...override }));
	for (const item of [
		{ active: 1 },
		{ stalled: 1 },
		{ paused: 1 },
		{ pending: [{ controlPending: false }] },
	])
		assert(
			queueBlocked({
				...idle,
				queues: idle.queues.map((q, i) => (i ? q : { ...q, ...item })),
			}),
		);
});
test("a failed watch reconciliation prevents poweroff before and after shutdown", async () => {
	for (const failure of [1, 2]) {
		const io = host();
		let attempts = 0;
		io.reconcile = async () => {
			if (++attempts === failure) throw new Error("SSM offline");
		};
		const result = await safeStop(io, "--poweroff");
		assert.equal(result.ok, false);
		assert(!io.calls.includes("poweroff"));
		assert.equal(io.calls.includes("up"), failure === 2);
		assert.equal(await io.drain.read(), null);
	}
});

test("only the verified Worker waiting at disconnect may interrupt a fenced maintenance sweep", async () => {
	const { monitorStop } = await import("./safe-stop.mjs");
	const id = "a".repeat(64);
	const state = id + " bitovp worker running 172.30.0.5";
	const start = "[worker] SIGTERM received, closing workers…";
	const pending = "[worker] shutdown pending disconnect after 10002ms";
	for (const [service, inspect, logs, expected] of [
		["worker", state, start + "\n" + pending, true],
		["web", state, start + "\n" + pending, false],
		["gateway", state, start + "\n" + pending, false],
		["worker", state, pending, false],
		["worker", state, start, false],
		["worker", state, pending + "\n" + start, false],
		[
			"worker",
			state.replace(id, "b".repeat(64)),
			start + "\n" + pending,
			false,
		],
		["worker", state.replace("bitovp", "other"), start + "\n" + pending, false],
		[
			"worker",
			state.replace("running", "restarting"),
			start + "\n" + pending,
			false,
		],
		["worker", state.replace("worker", "web"), start + "\n" + pending, false],
		[
			"worker",
			state.replace("172.30.0.5", "127.0.0.1"),
			start + "\n" + pending,
			false,
		],
		["worker", state + " 172.30.0.8", start + "\n" + pending, false],
	]) {
		let clock = Date.parse("2026-01-01T00:00:00Z");
		const reads = [],
			canceled = [];
		const held = {
			verify: async () => {},
			cancelPreviewSweep: async (addr) => canceled.push(addr),
		};
		const check = monitorStop(
			service,
			id,
			held,
			async (file, args) => {
				assert.equal(file, "docker");
				assert.equal(args.at(-1), id);
				reads.push(args[0]);
				if (args[0] === "logs") {
					assert.ok(args.includes("2026-01-01T00:00:00.000Z"));
					return logs;
				}
				return inspect;
			},
			() => clock,
		);
		await check();
		assert.deepEqual(reads, []);
		clock += 12000;
		await check();
		assert.deepEqual(canceled, expected ? ["172.30.0.5"] : []);
		if (service !== "worker") assert.deepEqual(reads, []);
		held.verify = async () => {
			throw new Error("lost");
		};
		if (service === "worker") {
			await assert.rejects(check(), /lost/);
			assert.equal(canceled.length, expected ? 1 : 0);
		}
	}
});

test("retirement explicitly locks and checks subscriptions both before and after stopping", async () => {
	for (const fail of [1, 2, 0]) {
		const io = host();
		let scanned = 0;
		io.fence = async (retire) => {
			assert.equal(retire, true);
			return { verify: async () => {}, release: async () => {} };
		};
		io.blockers = async (_counts, retire) => {
			assert.equal(retire, true);
			return ++scanned === fail ? ["WebhookRegistration"] : [];
		};
		const result = await safeStop(io, "--retire");
		assert.equal(scanned, fail || 2);
		assert.equal(io.calls.includes("poweroff"), !fail);
		if (fail) {
			assert.equal(result.ok, false);
			assert.deepEqual(result.blockers, ["WebhookRegistration"]);
			if (fail === 2) assert.ok(io.calls.includes("up"));
		} else {
			assert.equal(result.retirementProtocol, 1);
			assert.equal(result.poweroff, true);
		}
	}
});
