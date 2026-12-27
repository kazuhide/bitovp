import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { handOffInspection, QUEUE_NAMES } from "@bitovp/core";
import {
	createPrismaClient,
	createTenantPrismaClient,
	readCheckedSlate,
	slateReceipt,
} from "@bitovp/db";
import { Queue, Worker } from "bullmq";
import { expect, it, vi } from "vitest";
import type { ProcessRunner } from "../feeder/supervisor";
import { createTenantConsumer } from "../tenant/consumer";
import { tenantQueue } from "../tenant/queue";
import { runInOrganization } from "../tenant/scope";
import { createPendingDeliverySweep } from "./pending-delivery";
import { createStorageInspectProcessor } from "./processor";

// Keep real BullMQ, the tenant facade, the worker claim and the result write.
// Only the remote media and ffprobe are substituted.
vi.mock("@bitovp/storage", async (original) => ({
	...(await original<typeof import("@bitovp/storage")>()),
	createBrowserForCredential: () => ({
		headObject: async () => ({ size: 4, versionId: "one" }),
		getObject: async () => Readable.from([Buffer.from("test")]),
	}),
}));

const redisUrl = process.env.TENANT_TEST_REDIS_URL;
const configPath = process.env.TENANT_TEST_DB_FILE;
const integration = it.skipIf(!redisUrl || !configPath);

function barrier() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

async function fixture(live = false) {
	if (redisUrl !== "redis://127.0.0.1:16379" || !configPath)
		throw Error("Use the dedicated tenant integration fixture");
	const { adminUrl, runtimeUrl } = JSON.parse(
		await readFile(configPath, "utf8"),
	) as { adminUrl: string; runtimeUrl: string };
	const admin = createPrismaClient(adminUrl);
	const app = createPrismaClient(runtimeUrl);
	const organizationId = randomUUID();
	const prisma = createTenantPrismaClient(app, organizationId);
	const name = live ? QUEUE_NAMES.vmafRunner : QUEUE_NAMES.storageInspect;
	const options = {
		connection: { url: redisUrl },
		prefix: `handoff-${randomUUID()}`,
	};
	const raw = new Queue(name, options);
	const queue = tenantQueue(raw);
	const scope = <T>(run: () => T) => runInOrganization(organizationId, run);
	const where = { organizationId };
	const close = async () => {
		await raw.obliterate({ force: true });
		await raw.close();
		await admin.createRequest.deleteMany({ where });
		await admin.vmafJob.deleteMany({ where });
		await admin.credential.deleteMany({ where });
		await admin.organization.deleteMany({ where: { id: organizationId } });
		await Promise.all([admin.$disconnect(), app.$disconnect()]);
	};
	try {
		await admin.organization.create({
			data: {
				id: organizationId,
				slug: `handoff-${organizationId}`,
				name: "Inspection handoff",
			},
		});
		const credential = await prisma.credential.create({
			data: { label: "fixture", provider: "AWS_S3", encryptedSecret: "mock" },
		});
		const source = {
			credentialId: credential.id,
			bucket: "bucket",
			key: "clip.ts",
		};
		const create = (slate = false) =>
			prisma.storageInspection.create({
				data: {
					credentialId: credential.id,
					bucket: source.bucket,
					objectKey: source.key,
					createdAt: new Date(Date.now() - 600_000),
					handoffKind: slate ? "SLATE" : "STORAGE",
					...(slate && { slateSourceIdentity: { size: 4, versionId: "one" } }),
				},
			});
		return {
			prisma,
			queue,
			scope,
			close,
			name,
			options,
			create,
			source,
			organizationId,
		};
	} catch (error) {
		await close();
		throw error;
	}
}

integration(
	"lost add replies before claim, during processing and after commit preserve one result",
	async () => {
		const { prisma, queue, scope, close, name, options, create, source } =
			await fixture();
		const workDir = await mkdtemp(join(tmpdir(), "handoff-"));
		const worker = new Worker(name, null, { ...options, autorun: false });
		const consume = createTenantConsumer({
			prisma,
			forEachOrganization: async () => {},
			isOrganizationActive: async () => true,
		});
		try {
			for (const stage of ["before", "running", "finished"]) {
				const row = await create(true);
				const id = row.id;
				const where = { id };
				const entered = barrier();
				const release = barrier();
				const run = vi.fn(async () => {
					entered.resolve();
					await release.promise;
					return {
						code: 0,
						stdout: JSON.stringify({
							streams: [{ codec_type: "video", codec_name: "h264" }],
						}),
						stderr: "",
					};
				});
				const processJob = createStorageInspectProcessor({
					prisma,
					runner: { run } as unknown as ProcessRunner,
					workDir,
					ffprobePath: "mock",
					now: () => new Date().toISOString(),
					resolveCredential: async () => ({
						provider: "AWS_S3",
						config: {},
						secret: {},
					}),
				});
				const consumeOne = async () => {
					const token = randomUUID();
					const job = await worker.getNextJob(token, { block: false });
					if (!job) throw Error("Redis did not retain the inspection");
					const result = await consume("storageInspect", (job) =>
						processJob(job.data),
					)(job);
					await job.moveToCompleted(result, token, false);
					return result;
				};
				let started: ReturnType<typeof consumeOne> | undefined;
				const response = await scope(() =>
					handOffInspection(
						row,
						async () => {
							await queue.add(
								"storage-inspect",
								{ storageInspectionId: id },
								{ jobId: id },
							);
							if (stage !== "before") {
								started = consumeOne();
								await Promise.race([entered.promise, started]);
								if (stage === "finished") {
									release.resolve();
									await started;
								}
							}
							throw new Error("Redis reply lost");
						},
						() => prisma.storageInspection.findUnique({ where }),
					),
				);
				release.resolve();
				expect(response.row.id).toBe(id);
				expect(response.status).toBe(stage === "before" ? 202 : 200);
				expect(response.row.status).toBe(
					stage === "before"
						? "PENDING"
						: stage === "running"
							? "RUNNING"
							: "FINISHED",
				);
				await (started ?? consumeOne());
				await processJob({ storageInspectionId: id });
				expect(run).toHaveBeenCalledTimes(1);
				const result = await prisma.storageInspection.findUniqueOrThrow({
					where,
				});
				expect(result).toMatchObject({
					status: "FINISHED",
					error: null,
					bytesRead: 4,
					probe: { streams: [{ codec_name: "h264" }] },
				});
				const receipt = slateReceipt(id, result);
				await prisma.createRequest.create({ data: receipt });
				expect(await readCheckedSlate(prisma, source, receipt)).toMatchObject({
					id,
					status: "FINISHED",
				});
				await prisma.storageInspection.delete({ where });
				expect(await readCheckedSlate(prisma, source, receipt)).toBeNull();
				expect(
					await prisma.createRequest.findFirst({ where: receipt }),
				).toBeTruthy();
			}
		} finally {
			await worker.close();
			await rm(workDir, { recursive: true, force: true });
			await close();
		}
	},
	30000,
);

integration(
	"a dead producer, a late claimant and competing recovery owners never submit replacement work",
	async () => {
		const { prisma, queue, scope, close, create } = await fixture();
		try {
			const missing = await create();
			const arrived = await create();
			const claimed = await create();
			const legacy = await create();
			await prisma.storageInspection.update({
				where: { id: legacy.id },
				data: { handoffKind: null },
			});
			const sweep = createPendingDeliverySweep({ prisma, queue, live: false });
			expect(await scope(() => sweep(false))).toMatchObject({
				missing: 3,
				retired: 0,
			});
			await scope(() => sweep(true));
			const older = new Date(Date.now() - 31_000);
			await prisma.storageInspection.updateMany({
				where: { handoffKind: "STORAGE" },
				data: { handoffMissingSince: older },
			});
			await scope(() =>
				queue.add(
					"storage-inspect",
					{ storageInspectionId: arrived.id },
					{ jobId: arrived.id, delay: 600_000 },
				),
			);
			const claim = (id: string) =>
				prisma.storageInspection.updateMany({
					where: { id, status: "PENDING" },
					data: { status: "RUNNING" },
				});
			const racingQueue = {
				name: queue.name,
				getJobForRecovery: async (id: string) => {
					const job = await queue.getJobForRecovery(id);
					if (id === claimed.id) await claim(id);
					return job;
				},
			};
			const race = () =>
				scope(() =>
					createPendingDeliverySweep({
						prisma,
						queue: racingQueue,
						live: false,
					})(true),
				);
			const [a, b] = await Promise.all([race(), race()]);
			expect(a.retired + b.retired).toBe(1);
			expect(await claim(missing.id)).toEqual({ count: 0 });
			const read = (id: string) =>
				prisma.storageInspection.findUniqueOrThrow({ where: { id } });
			expect(await read(missing.id)).toMatchObject({
				status: "ERROR",
				handoffFailure: "QUEUE_DELIVERY_FAILED",
			});
			expect(await read(claimed.id)).toMatchObject({ status: "RUNNING" });
			expect(await read(arrived.id)).toMatchObject({
				status: "PENDING",
				handoffMissingSince: null,
			});
			expect(await read(legacy.id)).toMatchObject({
				status: "PENDING",
				handoffGeneration: 0,
			});
			expect(await queue.getDelayedCount()).toBe(1);
		} finally {
			await close();
		}
	},
	30000,
);

integration(
	"the LIVE owner ignores VOD, foreign jobs and loss of Redis between observations",
	async () => {
		const { prisma, queue, scope, close, name, options } = await fixture(true);
		// Break only our client's connection. The CI Redis process is shared
		// with other queue tests, and their connections must remain healthy.
		const disconnectedQueue = tenantQueue(new Queue(name, options));
		try {
			const create = (mode: "VOD" | "LIVE") =>
				prisma.vmafJob.create({
					data: {
						mode,
						model: "vmaf",
						createdAt: new Date(Date.now() - 600_000),
						handoffKind: "LIVE_VMAF",
						handoffMissingSince: new Date(Date.now() - 60_000),
					},
				});
			const vod = await create("VOD");
			const foreign = await create("LIVE");
			const disconnected = await create("LIVE");
			await disconnectedQueue.waitUntilReady();
			await disconnectedQueue.close();
			const missing = await create("LIVE");
			await runInOrganization(randomUUID(), () =>
				queue.add("vmaf", { vmafJobId: foreign.id }, { jobId: foreign.id }),
			);
			const lookup = {
				name: queue.name,
				getJobForRecovery: async (id: string) => {
					if (id === disconnected.id)
						return disconnectedQueue.getJobForRecovery(id);
					return queue.getJobForRecovery(id);
				},
			};
			const sweep = createPendingDeliverySweep({
				prisma,
				queue: lookup,
				live: true,
			});
			expect(await scope(() => sweep(true))).toMatchObject({
				unavailable: 2,
				retired: 1,
			});
			const read = (id: string) =>
				prisma.vmafJob.findUniqueOrThrow({ where: { id } });
			expect(await read(missing.id)).toMatchObject({
				status: "ERROR",
				handoffFailure: "QUEUE_DELIVERY_FAILED",
			});
			for (const id of [foreign.id, disconnected.id])
				expect(await read(id)).toMatchObject({
					status: "PENDING",
					handoffMissingSince: null,
				});
			expect(await read(vod.id)).toMatchObject({
				status: "PENDING",
				handoffGeneration: 0,
			});
		} finally {
			await close();
		}
	},
	30000,
);
