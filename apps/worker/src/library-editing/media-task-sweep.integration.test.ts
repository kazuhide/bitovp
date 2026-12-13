import { randomUUID } from "node:crypto";
import {
	DEFAULT_ASR_MODEL_SHA256,
	hashEditingEvidence,
	mediaTaskCacheKey,
	mediaTaskCreateSchema,
	mediaTaskIntentHash,
} from "@bitovp/core";
import {
	type AppPrismaClient,
	createPrismaClient,
	createTenantPrismaClient,
} from "@bitovp/db";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { createLibraryMediaTaskSweep } from "./media-task-sweep";

const execute = vi.hoisted(() => vi.fn());
vi.mock("./media-task-execution", async (original) => ({
	...(await original<object>()),
	executeMediaTask: execute,
}));
const adminUrl = process.env.BITOVP_TENANT_TEST_ADMIN_URL,
	appUrl = process.env.BITOVP_TENANT_TEST_APP_URL;
describe.runIf(Boolean(adminUrl && appUrl))(
	"real PostgreSQL production queue claims",
	() => {
		const organizationId = randomUUID();
		let admin: AppPrismaClient,
			app: AppPrismaClient,
			a: AppPrismaClient,
			credentialId: string;
		beforeAll(async () => {
			admin = createPrismaClient(adminUrl);
			app = createPrismaClient(appUrl);
			a = createTenantPrismaClient(app, organizationId);
			await admin.organization.create({
				data: {
					id: organizationId,
					name: "Queue fixture",
					slug: `queue-${organizationId}`,
				},
			});
			credentialId = (
				await a.credential.create({
					data: {
						label: "Queue fixture",
						provider: "AWS_S3",
						encryptedSecret: "fixture",
					},
				})
			).id;
		});
		afterAll(async () => {
			try {
				if (!admin) return;
				const where = { organizationId };
				await admin.libraryMediaTask.deleteMany({ where });
				await admin.libraryMediaVersion.deleteMany({ where });
				await admin.librarySource.deleteMany({ where });
				await admin.credential.deleteMany({ where });
				await admin.organization.delete({ where: { id: organizationId } });
			} finally {
				await admin?.$disconnect();
				await app?.$disconnect();
			}
		});
		afterEach(() => vi.unstubAllEnvs());
		async function fixture(
			ready = true,
			{
				asrCudaBinarySha256,
				modelSha256 = DEFAULT_ASR_MODEL_SHA256,
				createdAt,
			}: {
				asrCudaBinarySha256?: string;
				modelSha256?: string;
				createdAt?: Date;
			} = {},
		) {
			const source = await a.librarySource.create({
				data: {
					sourceKey: randomUUID(),
					originalJobId: randomUUID(),
					encodingId: randomUUID(),
					accountId: randomUUID(),
					snapshot: {},
					locales: [],
				},
			});
			const mediaId = randomUUID(),
				map = {
					id: mediaId,
					mediaVersionId: mediaId,
					kind: "CFR",
					sourceStartUs: 0,
					sourceEndUs: 2_000_000,
					editingStartFrame: 0,
					editingEndFrame: 60,
					fps: { num: 30, den: 1 },
				};
			const media = await a.libraryMediaVersion.create({
				data: {
					id: mediaId,
					sourceId: source.id,
					credentialId,
					outputCredentialId: credentialId,
					storage: { output: { credentialId } },
					...(ready
						? {
								state: "READY",
								sha256: "a".repeat(64),
								width: 640,
								height: 360,
								durationUs: 2_000_000n,
								fpsNum: 30,
								fpsDen: 1,
								timeMap: map,
								probe: {},
							}
						: {}),
				},
			});
			const input = mediaTaskCreateSchema.parse({
				kind: "TRANSCRIBE",
				mediaVersionId: media.id,
				requestKey: randomUUID(),
				parameters: {
					language: "ja",
					...(asrCudaBinarySha256 ? { asrBackend: "cuda" } : {}),
				},
			});
			const identity = {
				organizationId,
				mediaSha256: ready ? media.sha256 : null,
				modelSha256,
				analysisDocumentHash: null,
				analysisRawHash: null,
				timeMapHash: ready ? hashEditingEvidence(map) : null,
				bindingHash: null,
				...(asrCudaBinarySha256 ? { asrCudaBinarySha256 } : {}),
			};
			const data = {
				organizationId,
				mediaVersionId: media.id,
				kind: input.kind,
				requestKey: input.requestKey,
				requestHash: mediaTaskIntentHash(input),
				cacheKey: mediaTaskCacheKey(input, identity),
				parameters: { schemaVersion: 1, input, identity },
				...(createdAt ? { createdAt } : {}),
			};
			const task = await a.libraryMediaTask.create({ data });
			return { media, map, task, data };
		}
		const sweep = (now = () => new Date(), sha256 = DEFAULT_ASR_MODEL_SHA256) =>
			createLibraryMediaTaskSweep({
				model: { path: "/models/fixture", sha256 },
				canClaim: async () => true,
				prisma: a,
				browserFor: vi.fn(),
				concurrency: 2,
				now,
			});
		it("serializes duplicate-cache execution across concurrent sweep factories", async () => {
			const f = await fixture();
			const parameters = f.data.parameters;
			const requestKey = randomUUID(),
				input = { ...parameters.input, requestKey };
			const second = await a.libraryMediaTask.create({
				data: {
					...f.data,
					requestKey,
					requestHash: mediaTaskIntentHash(input),
					parameters: { ...parameters, input },
				},
			});
			let release!: () => void, started!: () => void;
			const startedPromise = new Promise<void>((resolve) => {
					started = resolve;
				}),
				hold = new Promise<void>((resolve) => {
					release = resolve;
				});
			execute.mockReset();
			execute.mockImplementation(async () => {
				started();
				await hold;
				return { actual: "one execution" };
			});
			const running = Promise.allSettled([sweep()(), sweep()()]);
			try {
				await startedPromise;
				const deadline = Date.now() + 3_000;
				let waiting = false;
				while (Date.now() < deadline) {
					const row = await a.libraryMediaTask.findUnique({
						where: { id: second.id },
					});
					if (row?.phase === "WAITING_FOR_CACHE") {
						waiting = true;
						break;
					}
					await new Promise((resolve) => setTimeout(resolve, 10));
				}
				expect(waiting).toBe(true);
				expect(execute).toHaveBeenCalledOnce();
			} finally {
				release();
				await running;
			}
			await sweep(() => new Date(Date.now() + 10_000))();
			expect(
				await a.libraryMediaTask.findUnique({ where: { id: f.task.id } }),
			).toMatchObject({ state: "SUCCEEDED", attempts: 1 });
			expect(
				await a.libraryMediaTask.findUnique({ where: { id: second.id } }),
			).toMatchObject({ state: "SUCCEEDED", phase: "CACHED", attempts: 0 });
			expect(execute).toHaveBeenCalledOnce();
		});
		it("waits without attempts and runs once after immutable media preparation completes", async () => {
			const f = await fixture(false);
			execute.mockReset();
			execute.mockResolvedValue({ complete: true });
			await sweep()();
			expect(
				await a.libraryMediaTask.findUnique({ where: { id: f.task.id } }),
			).toMatchObject({
				state: "PENDING",
				phase: "WAITING_FOR_MEDIA",
				attempts: 0,
			});
			expect(execute).not.toHaveBeenCalled();
			await a.libraryMediaVersion.update({
				where: { id: f.media.id },
				data: {
					state: "READY",
					sha256: "a".repeat(64),
					width: 640,
					height: 360,
					durationUs: 2_000_000n,
					fpsNum: 30,
					fpsDen: 1,
					timeMap: f.map,
					probe: {},
				},
			});
			await sweep(() => new Date(Date.now() + 10_000))();
			expect(
				await a.libraryMediaTask.findUnique({ where: { id: f.task.id } }),
			).toMatchObject({ state: "SUCCEEDED", attempts: 1, phase: "COMPLETE" });
		});
		it("observes cancellation before result publication and preserves no result", async () => {
			const f = await fixture();
			execute.mockReset();
			execute.mockImplementation(async () => {
				await a.libraryMediaTask.update({
					where: { id: f.task.id },
					data: { cancelRequestedAt: new Date() },
				});
				return { mustNotPublish: true };
			});
			await sweep()();
			expect(
				await a.libraryMediaTask.findUnique({ where: { id: f.task.id } }),
			).toMatchObject({ state: "CANCELED", phase: "CANCELED", result: null });
		});
		it("recovers an expired owner through a new token and refuses an exhausted task", async () => {
			const f = await fixture();
			execute.mockReset();
			execute.mockResolvedValue({ recovered: true });
			const token = randomUUID();
			await a.libraryMediaTask.update({
				where: { id: f.task.id },
				data: {
					state: "RUNNING",
					attempts: 1,
					leaseToken: token,
					leaseUntil: new Date(Date.now() - 1),
				},
			});
			await sweep()();
			expect(
				await a.libraryMediaTask.findUnique({ where: { id: f.task.id } }),
			).toMatchObject({
				state: "SUCCEEDED",
				attempts: 2,
				leaseToken: null,
				result: { recovered: true },
			});
			const exhausted = await fixture();
			await a.libraryMediaTask.update({
				where: { id: exhausted.task.id },
				data: {
					state: "RUNNING",
					attempts: 3,
					leaseToken: randomUUID(),
					leaseUntil: new Date(Date.now() - 1),
				},
			});
			await sweep()();
			expect(
				await a.libraryMediaTask.findUnique({
					where: { id: exhausted.task.id },
				}),
			).toMatchObject({ state: "ERROR", error: "TASK_ATTEMPTS_EXHAUSTED" });
		});
		async function backlog({ data }: Awaited<ReturnType<typeof fixture>>) {
			await a.libraryMediaTask.createMany({
				data: Array.from({ length: 21 }, () => {
					const requestKey = randomUUID();
					const input = { ...data.parameters.input, requestKey };
					return {
						...data,
						requestKey,
						requestHash: mediaTaskIntentHash(input),
						parameters: { ...data.parameters, input },
						createdAt: new Date(0),
						availableAt: new Date(5),
					};
				}),
			});
		}
		it("routes through incompatible backlogs and reclaims leases with mixed, CUDA-only and CPU-only workers", async () => {
			const digest = "d".repeat(64),
				otherDigest = "e".repeat(64);
			vi.stubEnv("WHISPER_CUDA_CLI_SHA256", digest);
			vi.stubEnv("WHISPER_CUDA_CLI_PATH", "/models/whisper-cuda");
			vi.stubEnv("WHISPER_CLI_PATH", process.execPath);
			const unsupported = await fixture(true, {
				asrCudaBinarySha256: otherDigest,
			});
			await backlog(unsupported);
			// Same executable, different pinned weights. More than one page of
			// these must not hide work for this worker's actual ASR model.
			const otherModel = "f".repeat(64);
			const incompatible = await fixture(true, {
				asrCudaBinarySha256: digest,
				modelSha256: otherModel,
			});
			await backlog(incompatible);
			// Retaining the old CUDA decoder during rotation must not let its
			// CPU executable pick up speech pinned to different weights either.
			const cpuModel = "c".repeat(64);
			const incompatibleCpu = await fixture(true, { modelSha256: cpuModel });
			await backlog(incompatibleCpu);
			const canceled = await fixture(true, {
				asrCudaBinarySha256: otherDigest,
				createdAt: new Date(0),
			});
			const expired = new Date(Date.now() - 1_000);
			await a.libraryMediaTask.update({
				where: { id: canceled.task.id },
				data: {
					state: "RUNNING",
					attempts: 1,
					leaseToken: randomUUID(),
					leaseUntil: expired,
					cancelRequestedAt: expired,
				},
			});
			const cpu = await fixture();
			const cuda = await fixture(true, { asrCudaBinarySha256: digest });
			await a.libraryMediaTask.update({
				where: { id: cuda.task.id },
				data: {
					state: "RUNNING",
					attempts: 1,
					leaseToken: randomUUID(),
					leaseUntil: expired,
				},
			});
			execute.mockReset();
			execute.mockResolvedValue({ cacheable: false });
			await sweep()();
			expect(
				await a.libraryMediaTask.count({
					where: {
						cacheKey: unsupported.task.cacheKey,
						state: "PENDING",
						attempts: 0,
					},
				}),
			).toBe(22);
			for (const [id, attempts] of [
				[cpu.task.id, 1],
				[cuda.task.id, 2],
			] as const) {
				expect(
					await a.libraryMediaTask.findUnique({ where: { id } }),
				).toMatchObject({ state: "SUCCEEDED", attempts, leaseToken: null });
			}
			expect(
				await a.libraryMediaTask.findUnique({
					where: { id: canceled.task.id },
				}),
			).toMatchObject({ state: "CANCELED", attempts: 1, leaseToken: null });
			expect(execute).toHaveBeenCalledTimes(2);

			expect(
				await a.libraryMediaTask.count({
					where: {
						cacheKey: incompatibleCpu.task.cacheKey,
						state: "PENDING",
						attempts: 0,
					},
				}),
			).toBe(22);

			// An expired CPU lease and more than a page of queued CPU jobs
			// cannot occupy a CUDA-only worker's selection window.
			vi.stubEnv("WHISPER_CLI_PATH", "/dev/null/no-cpu-runtime");
			const legacy = await fixture();
			const lease = {
				state: "RUNNING",
				attempts: 1,
				leaseToken: randomUUID(),
				leaseUntil: expired,
				availableAt: new Date(0),
			} as const;
			await a.libraryMediaTask.update({
				where: { id: legacy.task.id },
				data: lease,
			});
			await backlog(legacy);
			const matching = await fixture(true, { asrCudaBinarySha256: digest });
			execute.mockClear();
			await sweep()();
			expect(execute).toHaveBeenCalledOnce();
			expect(
				await a.libraryMediaTask.findUnique({
					where: { id: matching.task.id },
				}),
			).toMatchObject({ state: "SUCCEEDED", attempts: 1 });
			expect(
				await a.libraryMediaTask.findUnique({ where: { id: legacy.task.id } }),
			).toMatchObject(lease);
			expect(
				await a.libraryMediaTask.count({
					where: {
						cacheKey: legacy.task.cacheKey,
						state: "PENDING",
						attempts: 0,
					},
				}),
			).toBe(21);

			expect(
				await a.libraryMediaTask.count({
					where: {
						cacheKey: incompatible.task.cacheKey,
						state: "PENDING",
						attempts: 0,
					},
				}),
			).toBe(22);
			const otherLease = { ...lease, leaseToken: randomUUID() };
			await a.libraryMediaTask.update({
				where: { id: incompatible.task.id },
				data: otherLease,
			});
			await sweep()();
			expect(
				await a.libraryMediaTask.findUnique({
					where: { id: incompatible.task.id },
				}),
			).toMatchObject(otherLease);
			await sweep(undefined, otherModel)();
			expect(
				await a.libraryMediaTask.findUnique({
					where: { id: incompatible.task.id },
				}),
			).toMatchObject({ state: "SUCCEEDED", attempts: 2, leaseToken: null });
			const cpuLease = { ...lease, leaseToken: randomUUID() };
			await a.libraryMediaTask.update({
				where: { id: incompatibleCpu.task.id },
				data: cpuLease,
			});
			vi.stubEnv("WHISPER_CUDA_CLI_PATH", undefined);
			vi.stubEnv("WHISPER_CLI_PATH", process.execPath);
			await sweep()();
			expect(
				await a.libraryMediaTask.findUnique({ where: { id: legacy.task.id } }),
			).toMatchObject({
				state: "SUCCEEDED",
				attempts: 2,
				leaseToken: null,
				parameters: legacy.data.parameters,
			});
			const cpuRow = () =>
				a.libraryMediaTask.findUnique({
					where: { id: incompatibleCpu.task.id },
				});
			expect(await cpuRow()).toMatchObject(cpuLease);
			await sweep(undefined, cpuModel)();
			expect(await cpuRow()).toMatchObject({
				state: "SUCCEEDED",
				attempts: 2,
				leaseToken: null,
				parameters: incompatibleCpu.data.parameters,
			});
			expect(
				await a.libraryMediaTask.count({
					where: {
						cacheKey: unsupported.task.cacheKey,
						state: "PENDING",
						attempts: 0,
					},
				}),
			).toBe(22);
		});
	},
);
