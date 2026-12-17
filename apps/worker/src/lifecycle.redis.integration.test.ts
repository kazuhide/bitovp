import { randomUUID } from "node:crypto";
import { incrementWebhookCounter, webhookCounterWindow } from "@bitovp/core";
import { Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import { expect, it, vi } from "vitest";
import { handleFailedQueueJob } from "./failed-queue-job";
import { createShutdown, createWorkDrain } from "./lifecycle";
import type { LiveChannelDeps } from "./orchestrator/live-processor";
import { createTenantConsumer } from "./tenant/consumer";

function dedicatedRedis() {
	const url = process.env.VOD_REDELIVERY_TEST_REDIS_URL;
	if (url !== "redis://127.0.0.1:16380")
		throw new Error("Only the dedicated redelivery test Redis is allowed");
	return url;
}
const testRedis = it.skipIf(!process.env.VOD_REDELIVERY_TEST_REDIS_URL);

testRedis(
	"an active heartbeat can enqueue its follow-up even when SIGTERM starts during dispatch",
	async () => {
		const connection = { url: dedicatedRedis() };
		const input = new Queue(`dispatch-${randomUUID()}`, { connection });
		const output = new Queue(`verified-${randomUUID()}`, { connection });
		const readback = new Queue(output.name, { connection });
		const close = vi.spyOn(output, "close");
		let finish = () => {};
		const gate = new Promise<void>((resolve) => {
			finish = resolve;
		});
		let active = false;
		const worker = new Worker(
			input.name,
			async () => {
				active = true;
				await gate;
				await output.add("silence", { synthetic: true }, { jobId: "check" });
			},
			{ connection },
		);
		const exit = vi.fn();
		const shutdown = createShutdown({
			stopFeeders: () => [],
			drains: [],
			closables: [worker],
			producers: [output],
			disconnect: async () => {},
			exit,
			log: () => {},
		});
		try {
			await worker.waitUntilReady();
			const job = await input.add("heartbeat", { synthetic: true });
			await vi.waitFor(() => expect(active).toBe(true), { timeout: 3000 });
			const closing = shutdown("SIGTERM");
			await vi.waitFor(() => expect(worker.closing).toBeDefined());
			expect(close).not.toHaveBeenCalled();
			finish();
			await closing;
			expect(await job.getState()).toBe("completed");
			expect(await readback.getJob("check")).toMatchObject({ name: "silence" });
			expect(close).toHaveBeenCalledOnce();
			expect(exit).toHaveBeenCalledExactlyOnceWith(0);
		} finally {
			finish();
			await worker.close();
			await output.close();
			await Promise.all([input.obliterate(), readback.obliterate()]);
			await Promise.all([input.close(), readback.close()]);
		}
	},
	10_000,
);

testRedis(
	"atomic webhook outcome counts expire and stay separate by organization and UTC hour",
	async () => {
		const redis = new Redis(dedicatedRedis());
		const org = randomUUID(),
			second = randomUUID();
		const now = Date.UTC(2026, 0, 1, 23, 59, 59, 999);
		const keys = [
			webhookCounterWindow(org, now).key,
			webhookCounterWindow(second, now).key,
			webhookCounterWindow(org, now + 1).key,
		] as const;
		try {
			await Promise.all([
				...Array.from({ length: 32 }, () =>
					incrementWebhookCounter(redis, org, "accepted", now),
				),
				incrementWebhookCounter(redis, org, "duplicates", now),
				incrementWebhookCounter(redis, second, "processingFailures", now),
				incrementWebhookCounter(redis, org, "limited", now + 1),
			]);
			expect(await redis.hgetall(keys[0])).toEqual({
				accepted: "32",
				duplicates: "1",
			});
			expect(await redis.hgetall(keys[1])).toEqual({ processingFailures: "1" });
			expect(await redis.hgetall(keys[2])).toEqual({ limited: "1" });
			for (const key of keys) {
				const ttl = await redis.ttl(key);
				expect(ttl).toBeGreaterThan(7_180);
				expect(ttl).toBeLessThanOrEqual(7_200);
			}
		} finally {
			await redis.del(...keys);
			redis.disconnect();
		}
	},
);

testRedis(
	"live-to-VOD can still read its terminal BullMQ state after SIGTERM during tenant resolution",
	async () => {
		const connection = { url: dedicatedRedis() };
		const queue = new Queue(`live-${randomUUID()}`, { connection });
		const queueJobId = randomUUID();
		const payload = {
			action: "live-to-vod",
			liveChannelId: randomUUID(),
			liveChannelRunId: randomUUID(),
			encodingId: randomUUID(),
			attemptId: randomUUID(),
		};
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const findFirst = vi.fn(async () => {
			await gate;
			return { id: payload.liveChannelId };
		});
		const write = vi.fn(async () => ({ count: 1 }));
		const tx = {
			liveChannel: { updateMany: write },
			liveChannelRun: { updateMany: write },
		};
		const deps = {
			prisma: {
				liveChannel: {
					findFirst,
					findUnique: async () => ({
						bitmovinEncodingId: payload.encodingId,
						liveToVod: {
							status: "RUNNING",
							revision: 1,
							manifests: [],
							liveChannelRunId: payload.liveChannelRunId,
							attemptId: payload.attemptId,
							queueJobId,
							families: [{ type: "DASH", status: "PENDING" }],
						},
					}),
				},
				liveChannelRun: {
					findFirst: async () => ({ id: payload.liveChannelRunId }),
				},
				$transaction: (run: (client: typeof tx) => Promise<void>) => run(tx),
			},
		} as unknown as LiveChannelDeps;
		const handle = createTenantConsumer({
			prisma: deps.prisma,
			forEachOrganization: async () => {},
		})(
			"liveChannel",
			(job) => handleFailedQueueJob(deps, "liveChannel", job, "test failure"),
			{ reserveFeederStopSlot: false, enforceActive: false },
		);
		const callbacks = createWorkDrain();
		const worker = new Worker(
			queue.name,
			async () => {
				throw new Error("test failure");
			},
			{ connection },
		);
		worker.on("failed", (job) => {
			if (job) callbacks.track(handle(job));
		});
		const paused = vi.fn();
		worker.once("paused", paused);
		const exit = vi.fn();
		const shutdown = createShutdown({
			stopFeeders: () => [],
			drains: [],
			closables: [worker],
			drainCallbacks: callbacks.drain,
			disconnect: async () => {},
			exit,
			log: () => {},
		});
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			await worker.waitUntilReady();
			const job = await queue.add(
				"live-channel",
				{
					organizationId: randomUUID(),
					payload,
				},
				{ jobId: queueJobId },
			);
			await vi.waitFor(() => expect(findFirst).toHaveBeenCalledOnce(), {
				timeout: 3_000,
			});
			const closing = shutdown("SIGTERM");
			await vi.waitFor(() => expect(paused).toHaveBeenCalledOnce());
			expect(worker.closing).toBeUndefined();
			release();
			await closing;
			expect(await job.getState()).toBe("failed");
			expect(write).toHaveBeenCalledTimes(2);
			expect(write).toHaveBeenCalledWith(
				expect.objectContaining({
					data: {
						liveToVod: expect.objectContaining({
							status: "ERROR",
							errorCode: "L2V_JOB_DIED",
							attemptId: payload.attemptId,
							revision: 2,
						}),
					},
				}),
			);
			expect(exit).toHaveBeenCalledExactlyOnceWith(0);
		} finally {
			release();
			errors.mockRestore();
			await worker.close();
			await queue.obliterate();
			await queue.close();
		}
	},
	10_000,
);
