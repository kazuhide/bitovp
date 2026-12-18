import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	isLocalGpuEnabled,
	loadEnv,
	QUEUE_NAMES,
	vmafJobSchema,
} from "@bitovp/core";
import { localGpuAllows } from "@bitovp/core/local-gpu";
import type { AppPrismaClient } from "@bitovp/db";
import { DelayedError, type Job } from "bullmq";
import ts from "typescript";
import { expect, it, vi } from "vitest";
import { withPendingReceiptRetry } from "../notify/receipt-retry";
import { createTenantConsumer } from "../tenant/consumer";
import { requireOrganizationId } from "../tenant/scope";
import { bootstrapDeclarations } from "../testing/bootstrap-declarations";
import {
	cloudJobConcurrency,
	createLocalExecutionGate,
} from "./execution-dispatch";
import { queueExcessVmafJobs } from "./job-capacity";
import {
	guardVmafQueueOwnership,
	startStandardVmafConsumer,
	waitForVmafBrokerClose,
} from "./queue-ownership";
import { primaryWorkerQueues, startDedicatedVmafConsumer } from "./worker-role";
import { createVmafWorkerServices } from "./worker-services";

// Execute the actual bootstrap declarations without importing index.ts, which
// would connect services and start every worker. Dependencies stay explicit.
const text = ["../index.ts", "./worker-services.ts"]
	.map((file) => readFileSync(new URL(file, import.meta.url), "utf8"))
	.join("\n");
const { declaration, evaluate, load, loadAsync } = bootstrapDeclarations(text);
function barrier() {
	let release!: () => void;
	const wait = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { wait, release };
}

it("awaits compatibility on native Linux and skips it when only producing QC jobs", async () => {
	for (const [platform, nativePath, rawDevice, mode = "worker"] of [
		["linux", "/native", undefined],
		["linux", "/native", " "],
		["linux", "/native", "2"],
		["linux", "/native", "0"],
		["darwin", "/native", undefined],
		["linux", undefined, undefined],
		["linux", "/native", "0", "producer"],
	] as const) {
		const runtime = {
				runner: {},
				resolveLocalResources: vi.fn(),
				execute: vi.fn(),
			},
			raw = {},
			redis = {};
		const create = vi.fn(async (_deps: unknown) => runtime);
		const loaded = await loadAsync(
			["automaticVmafSelectionState", "automaticVmafRuntime"],
			{
				localGpuAllows,
				isLocalGpuEnabled,
				process: { platform, env: { VMAF_GPU_DEVICE: rawDevice } },
				mode,
				env: {
					VMAF_NATIVE_PATH: nativePath,
					VMAF_FFMPEG_PATH: "/vmaf-ffmpeg",
					FFMPEG_PATH: "/ffmpeg",
					FFPROBE_PATH: "/ffprobe",
					VMAF_THREADS: 3,
					VMAF_CONCURRENCY: 2,
					VMAF_GPU_DEVICE: rawDevice?.trim() ? Number(rawDevice) : 0,
				},
				vmafWorkDir: "/scratch",
				vmafRunner: raw,
				wakePublisher: redis,
				join,
				createAvailableAutomaticVmafRuntime: create,
				console: { warn: vi.fn() },
			},
		);
		if (mode === "producer" || platform !== "linux" || !nativePath) {
			expect(create).not.toHaveBeenCalled();
			expect(loaded.automaticVmafRuntime).toBeUndefined();
			continue;
		}
		expect(loaded.automaticVmafRuntime).toBe(runtime);
		expect(create).toHaveBeenCalledOnce();
		const args = create.mock.calls[0]?.[0] as unknown as Record<
			string,
			unknown
		>;
		expect(args).toMatchObject({
			runner: raw,
			redis,
			nativePath,
			ffmpegPath: "/vmaf-ffmpeg",
			ffprobePath: "/ffprobe",
			workDirectory: "/scratch/.native-automatic",
			configured: { threads: 3, concurrency: 2 },
		});
		if (rawDevice?.trim()) expect(args.device).toBe(Number(rawDevice));
		else expect(args).not.toHaveProperty("device");
	}
});

it.each([
	undefined,
	"false",
	"0",
])("refuses the dedicated process without host reservations (GPU flag %s)", async (gpu) => {
	await expect(
		createVmafWorkerServices({
			mode: "dedicated",
			env: loadEnv({
				VMAF_QUEUE_OWNER: "dedicated",
				BITOVP_LOCAL_GPU_ENABLED: gpu,
				...(gpu ? { VMAF_NATIVE_PATH: "/unreachable/cpu-mode" } : {}),
			}),
			prisma: {} as never,
			cipher: {} as never,
			processorDeps: {} as never,
			emitEvent: undefined,
			orchestratorProducerQueue: undefined,
			vmafRunner: {} as never,
			wakePublisher: {} as never,
			vmafWorkDir: "/scratch",
			feederSpoolDir: "/spool",
		}),
	).rejects.toThrow("VMAF_DEDICATED_SHARED_RUNTIME_REQUIRED");
});

it("skips native preflight and refuses saved Live work when the local GPU is disabled", async () => {
	const create = vi.fn();
	const refuse = vi.fn();
	const live = vi.fn();
	const env = {
		BITOVP_LOCAL_GPU_ENABLED: "false",
		VMAF_NATIVE_PATH: "/native",
	};
	const loaded = await loadAsync(
		[
			"automaticVmafSelectionState",
			"automaticVmafRuntime",
			"localVmafExecution",
			"dispatchVmaf",
		],
		{
			localGpuAllows,
			isLocalGpuEnabled,
			env,
			mode: "worker",
			process: { platform: "linux", env },
			createAvailableAutomaticVmafRuntime: create,
			createLocalExecutionGate,
			vmafJobSchema,
			prisma: {
				vmafJob: { findUnique: async () => ({ mode: "LIVE", params: {} }) },
			},
			liveVmafProcessor: { process: live, refuseGpuDisabled: refuse },
		},
	);
	expect(loaded.automaticVmafRuntime).toBeUndefined();
	expect(create).not.toHaveBeenCalled();
	await (loaded.dispatchVmaf as (data: unknown) => Promise<unknown>)({
		vmafJobId: id(2),
	});
	expect(refuse).toHaveBeenCalledWith(id(2));
	expect(live).not.toHaveBeenCalled();
});

it("retains the legacy gate when optional compatibility preflight is unavailable", async () => {
	const hold = barrier();
	const create = vi.fn(async () => {
		await hold.wait;
		return undefined;
	});
	const gate = vi.fn(createLocalExecutionGate);
	const pending = loadAsync(
		[
			"automaticVmafSelectionState",
			"automaticVmafRuntime",
			"localVmafExecution",
		],
		{
			localGpuAllows,
			isLocalGpuEnabled,
			process: { platform: "linux", env: {} },
			mode: "worker",
			env: {
				VMAF_NATIVE_PATH: "/native",
				FFMPEG_PATH: "/ffmpeg",
				FFPROBE_PATH: "/ffprobe",
			},
			vmafWorkDir: "/scratch",
			vmafRunner: {},
			wakePublisher: {},
			join,
			createAvailableAutomaticVmafRuntime: create,
			createLocalExecutionGate: gate,
			console: { warn: vi.fn() },
		},
	);
	expect(create).toHaveBeenCalledOnce();
	expect(gate).not.toHaveBeenCalled();
	hold.release();
	const loaded = await pending;
	expect(loaded.automaticVmafRuntime).toBeUndefined();
	expect(gate).toHaveBeenCalledOnce();
	expect(loaded.localVmafExecution).toBe(gate.mock.results[0]?.value);
});

it.each([
	true,
	false,
])("keeps VOD/cloud and Live on the selected execution path (automatic=%s)", (available) => {
	const raw = {},
		supervised = {},
		resolver = vi.fn(),
		selectLocalNative = vi.fn(),
		execute = vi.fn();
	const automaticVmafRuntime = available
		? {
				runner: supervised,
				resolveLocalResources: resolver,
				selectLocalNative,
				execute,
			}
		: undefined;
	const resource = { runCpuWork: vi.fn() },
		createResources = vi.fn((_deps: unknown) => resource),
		vod = vi.fn((_deps: unknown) => ({})),
		live = vi.fn((_deps: unknown) => ({})),
		inspect = vi.fn((_deps: unknown) => ({}));
	const { qualityWork } = load(
		[
			"localVmafResources",
			"qualityWork",
			"vmafProcessor",
			"liveVmafProcessor",
			"storageInspectProcessor",
		],
		{
			automaticVmafRuntime,
			automaticVmafSelectionState: {},
			createLocalVmafResources: createResources,
			tenantService: (factory: () => unknown) => factory(),
			createVmafProcessor: vod,
			createLiveVmafProcessor: live,
			createStorageInspectProcessor: inspect,
			vmafRunner: raw,
			vmafCloud: { score: vi.fn(), resolveProfile: vi.fn() },
			env: {
				VMAF_FFMPEG_PATH: "/vmaf-ffmpeg",
				FFMPEG_PATH: "/ffmpeg",
				FFPROBE_PATH: "/ffprobe",
				VMAF_GPU_DEVICE: 0,
				VMAF_DECODE_BACKEND: "cpu",
				VMAF_SCORING_BACKEND: "cuda",
				VMAF_NATIVE_PATH: "/native",
				VMAF_REUSE_VERIFIED_NATIVE_RESULTS: "1",
			},
			vmafWorkDir: "/scratch",
			feederSpoolDir: "/spool",
			requireOrganizationId: () => "tenant-a",
			processorDeps: { resolveCredential: vi.fn(), now: vi.fn() },
			emitEvent: vi.fn(),
			orchestratorProducerQueue: {},
			prisma: {},
			vmafSubsample: undefined,
			resolveModelPath: undefined,
			join,
		},
	);
	expect(createResources.mock.calls[0]?.[0]).toMatchObject({
		execute: available ? execute : undefined,
	});
	expect(qualityWork).toEqual({
		run: resource.runCpuWork,
		supervisedRunner: available ? supervised : undefined,
	});
	expect(vod.mock.calls[0]?.[0]).toMatchObject({
		runner: raw,
		localResources: resource,
		// An unavailable optional companion never changes the requested scorer.
		scoringBackend: "cuda",
		nativePath: "/native",
		reuseVerifiedNativeResults: true,
	});
	expect(live.mock.calls[0]?.[0]).toMatchObject({
		runner: available ? supervised : raw,
		localResources: resource,
	});
	for (const args of [vod.mock.calls[0]?.[0], live.mock.calls[0]?.[0]]) {
		if (available)
			expect(args).toMatchObject({ resolveLocalResources: resolver });
		else expect(args).not.toHaveProperty("resolveLocalResources");
	}
	if (available)
		expect(vod.mock.calls[0]?.[0]).toMatchObject({ localRunner: supervised });
	else expect(vod.mock.calls[0]?.[0]).not.toHaveProperty("localRunner");
	expect(inspect.mock.calls[0]?.[0]).toMatchObject({ runner: raw });
	if (available)
		expect(vod.mock.calls[0]?.[0]).toMatchObject({ selectLocalNative });
	else expect(vod.mock.calls[0]?.[0]).not.toHaveProperty("selectLocalNative");
	expect(live.mock.calls[0]?.[0]).not.toHaveProperty("selectLocalNative");
});

it("expands default physical slots without expanding the cloud cap and preserves explicit overrides", () => {
	for (const [automatic, cpu, value, expected, cloud] of [
		[true, 8, undefined, 10, 2],
		[true, 64, undefined, 32, 2],
		[true, 0.5, undefined, 3, 2],
		[false, 8, undefined, 3, 2],
		[true, 8, "5", 5, 5],
		[false, 8, "1", 1, 1],
		[true, 8, " ", 10, 2],
	] as const) {
		const loaded = load(
			["VMAF_CLOUD_JOB_CONCURRENCY", "VMAF_JOB_CONCURRENCY"],
			{
				cloudJobConcurrency,
				process: { env: { VMAF_JOB_CONCURRENCY: value } },
				automaticVmafRuntime: automatic ? {} : undefined,
				readLocalResources: () => ({ cpuCapacity: cpu }),
			},
		);
		expect(loaded.VMAF_JOB_CONCURRENCY).toBe(expected);
		expect(loaded.VMAF_CLOUD_JOB_CONCURRENCY).toBe(cloud);
	}
});

const org = "11111111-1111-4111-8111-111111111111";
const id = (number: number) =>
	`22222222-2222-4222-8222-${String(number).padStart(12, "0")}`;
function job(number: number): Job {
	return {
		data: { organizationId: org, payload: { vmafJobId: id(number) } },
		token: "owned-lock",
		moveToDelayed: vi.fn(async () => {}),
	} as unknown as Job;
}
it("authenticates before classification and keeps local, cloud, and terminal parent admissions separate", async () => {
	const hold = barrier(),
		events: string[] = [];
	const records: Record<
		string,
		{ status: string; mode: string; params: object }
	> = {
		[id(1)]: { status: "PENDING", mode: "VOD", params: {} },
		[id(2)]: { status: "PENDING", mode: "VOD", params: {} },
		[id(3)]: {
			status: "PENDING",
			mode: "VOD",
			params: { execution: { backend: "CLOUD" } },
		},
		[id(4)]: {
			status: "PENDING",
			mode: "VOD",
			params: { execution: { backend: "CLOUD" } },
		},
		[id(5)]: {
			status: "PENDING",
			mode: "VOD",
			params: { execution: { backend: "CLOUD" } },
		},
		[id(6)]: { status: "ERROR", mode: "LIVE", params: {} },
		[id(7)]: {
			status: "PENDING",
			mode: "LIVE",
			params: { execution: { backend: "CLOUD" } },
		},
	};
	const prisma = {
		vmafJob: {
			findFirst: vi.fn(async ({ where }: { where: { id: string } }) => {
				expect(requireOrganizationId()).toBe(org);
				events.push("owned");
				return records[where.id] ? { id: where.id } : null;
			}),
			findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
				expect(requireOrganizationId()).toBe(org);
				events.push("classify");
				return records[where.id] ?? null;
			}),
		},
	};
	const process = vi.fn(async (value: Job) => {
		if (value.data.vmafJobId !== id(6)) await hold.wait;
		return "processed";
	});
	const consumeTenantJob = createTenantConsumer({
		prisma: prisma as unknown as AppPrismaClient,
		forEachOrganization: async () => {},
	});
	const { admitVmaf } = load(["classifyVmafJob", "admitVmaf"], {
		prisma,
		vmafJobSchema,
		queueExcessVmafJobs,
		automaticVmafRuntime: {},
		localVmafResources: { jobCapacity: () => 1 },
		VMAF_CLOUD_JOB_CONCURRENCY: 2,
	});
	const startQueueWorker = vi.fn(
		(_key: string, _consume: (value: Job) => Promise<unknown>) => ({}),
	);
	load(["queuedVmafParents", "standardVmaf"], {
		vmafRuntime: { admitVmaf },
		handlers: { vmafRunner: process },
		consumeTenantJob,
		env: { VMAF_QUEUE_OWNER: "worker" },
		vmafOwnership: {},
		vmafOwnerConnection: Promise.resolve(),
		guardVmafQueueOwnership,
		startQueueWorker,
		startOwnedVmafReconciliation: () => async () => {},
		startOwnedFileQcSweep: () => async () => {},
		resolveStorageCredential: vi.fn(),
		isOrganizationActive: vi.fn(),
		forEachOrganization: vi.fn(),
		prisma,
		vmafQueue: {},
		orchestratorProducerQueue: {},
		startStandardVmafConsumer: (
			_registry: unknown,
			start: (owns: () => Promise<boolean>) => unknown,
		) => start(async () => true),
	});
	const consume = startQueueWorker.mock.calls[0]?.[1];
	if (!consume) throw new Error("No QC worker started");
	await expect(consume(job(8))).rejects.toThrow("Tenant resource unavailable");
	expect(prisma.vmafJob.findUnique).not.toHaveBeenCalled();
	expect(process).not.toHaveBeenCalled();
	events.length = 0;
	const local = consume(job(1));
	await vi.waitFor(() => expect(process).toHaveBeenCalledTimes(1));
	expect(events.slice(0, 2)).toEqual(["owned", "classify"]);
	const extraLocal = job(2),
		extraCloud = job(5),
		liveAsCloud = job(7);
	const clouds = [consume(job(3)), consume(job(4))];
	try {
		await vi.waitFor(() => expect(process).toHaveBeenCalledTimes(3));
		await expect(consume(extraLocal)).rejects.toBeInstanceOf(DelayedError);
		await expect(consume(extraCloud)).rejects.toBeInstanceOf(DelayedError);
		await expect(consume(liveAsCloud)).rejects.toBeInstanceOf(DelayedError);
		await expect(consume(job(6))).resolves.toBe("processed");
		for (const pending of [extraLocal, extraCloud, liveAsCloud])
			expect(pending.moveToDelayed).toHaveBeenCalledOnce();
	} finally {
		hold.release();
		await Promise.all([local, ...clouds]);
	}
	await expect(consume(extraLocal)).resolves.toBe("processed");
});

it.each([
	"worker",
	"dedicated",
] as const)("starts all non-QC handlers immediately and defers standard QC to ownership (%s)", async (mode) => {
	const connection = barrier();
	const handlers = Object.fromEntries(
		Object.keys(QUEUE_NAMES).map((key) => [key, vi.fn()]),
	);
	const otherHandlers = Object.entries(handlers).filter(
		([key]) => key !== "vmafRunner",
	);
	const startQueueWorker = vi.fn((_key: string, _handler: unknown) => ({
		close: async () => {},
	}));
	const consumeTenantJob = vi.fn((_key: string, handler: unknown) => handler);
	const vmafOwnership = {
		claim: vi.fn(async () => true),
		owns: vi.fn(async () => true),
		release: vi.fn(async () => true),
	};
	const admitVmaf = vi.fn((handler: unknown) => handler);
	const stopSweep = vi.fn(async () => {});
	const startOwnedVmafReconciliation = vi.fn(() => stopSweep);
	const stopFileQc = vi.fn(async () => {});
	const startOwnedFileQcSweep = vi.fn(() => stopFileQc);
	const qualityWork = { run: vi.fn() };
	const closeVmafBullWorker = vi.fn(
		async (
			_worker: unknown,
			drain: () => Promise<unknown>,
			shutdown: { stopSweep(): Promise<unknown> },
		) => {
			await Promise.all([drain(), shutdown.stopSweep()]);
		},
	);
	const { standardVmaf } = load(
		["queuedVmafParents", "workers", "standardVmaf"],
		{
			env: { VMAF_QUEUE_OWNER: mode },
			handlers,
			vmafRuntime: { admitVmaf, qualityWork },
			vmafOwnership,
			vmafOwnerConnection: connection.wait,
			consumeTenantJob,
			primaryWorkerQueues,
			startQueueWorker,
			withPendingReceiptRetry,
			startStandardVmafConsumer,
			guardVmafQueueOwnership,
			startOwnedVmafReconciliation,
			startOwnedFileQcSweep,
			resolveStorageCredential: vi.fn(),
			isOrganizationActive: vi.fn(),
			closeVmafBullWorker,
			forEachOrganization: vi.fn(),
			prisma: {},
			vmafQueue: {},
			orchestratorProducerQueue: {},
		},
	) as {
		standardVmaf: ReturnType<typeof startStandardVmafConsumer> | undefined;
	};
	try {
		expect(startQueueWorker.mock.calls).toEqual(
			otherHandlers.map(([key, handler]) => [
				key,
				key === "verifiedWebhook" ? expect.any(Function) : handler,
			]),
		);
		expect(
			startQueueWorker.mock.calls.find(
				([key]) => key === "verifiedWebhook",
			)?.[1],
		).not.toBe(handlers.verifiedWebhook);
		expect(consumeTenantJob.mock.calls).toEqual(otherHandlers);
		expect(vmafOwnership.claim).not.toHaveBeenCalled();
		expect(startOwnedVmafReconciliation).not.toHaveBeenCalled();
		expect(startOwnedFileQcSweep).not.toHaveBeenCalled();
		if (mode === "dedicated") {
			expect(standardVmaf).toBeUndefined();
			return;
		}
		expect(standardVmaf).toBeDefined();
		connection.release();
		await vi.waitFor(() =>
			expect(startQueueWorker).toHaveBeenCalledTimes(otherHandlers.length + 1),
		);
		expect(vmafOwnership.claim).toHaveBeenCalledExactlyOnceWith("worker");
		expect(admitVmaf).toHaveBeenCalledExactlyOnceWith(handlers.vmafRunner);
		expect(consumeTenantJob).toHaveBeenLastCalledWith(
			"vmafRunner",
			handlers.vmafRunner,
		);
		expect(startQueueWorker).toHaveBeenLastCalledWith(
			"vmafRunner",
			expect.any(Function),
		);
		expect(startOwnedVmafReconciliation).toHaveBeenCalledOnce();
		expect(startOwnedFileQcSweep).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ qualityWork, owns: expect.any(Function) }),
		);
	} finally {
		connection.release();
		await standardVmaf?.close();
	}
	expect(stopSweep).toHaveBeenCalledOnce();
	expect(stopFileQc).toHaveBeenCalledOnce();
});

it("starts and drains File QC only after the dedicated consumer verifies ownership", async () => {
	const dedicated = ts.createSourceFile(
		"vmaf-only.ts",
		readFileSync(new URL("../vmaf-only.ts", import.meta.url), "utf8"),
		ts.ScriptTarget.Latest,
		true,
	);
	const bootstrap = dedicated.statements
		.find(ts.isTryStatement)
		?.tryBlock.statements.find(
			(statement) =>
				ts.isExpressionStatement(statement) &&
				ts.isAwaitExpression(statement.expression) &&
				ts.isCallExpression(statement.expression.expression) &&
				statement.expression.expression.expression.getText(dedicated) ===
					"startDedicatedVmafConsumer",
		);
	if (!bootstrap) throw new Error("Dedicated startup call unavailable");
	const ready = barrier();
	const stopFileQc = vi.fn(async () => {});
	const startOwnedFileQcSweep = vi.fn(() => stopFileQc);
	const ownsQueue = vi.fn(async () => true);
	const qualityWork = { run: vi.fn() };
	const pending: Promise<() => Promise<void>> = evaluate(
		`return (async () => {
			let started = false, stopSweep;
			${bootstrap.getText(dedicated)}
			return stopSweep;
		})();`,
		{
			startDedicatedVmafConsumer,
			registration: new AbortController(),
			consumer: {
				waitUntilReady: async () => {
					await ready.wait;
					return { options: { connectionName: "dedicated", db: 0 } };
				},
				run: vi.fn(async () => {}),
			},
			queue: { getWorkers: async () => [{ rawname: "dedicated", db: "0" }] },
			ownsQueue,
			startOwnedFileQcSweep,
			startOwnedVmafReconciliation: () => async () => {},
			runtime: { qualityWork },
			forEachOrganization: vi.fn(),
			isOrganizationActive: vi.fn(),
			resolveCredential: vi.fn(),
			close: vi.fn(),
			env: {},
			prisma: {},
			scopedVmafQueue: {},
			orchestratorProducerQueue: {},
		},
	);
	expect(startOwnedFileQcSweep).not.toHaveBeenCalled();
	ready.release();
	const stop = await pending;
	expect(ownsQueue).toHaveBeenCalledOnce();
	expect(startOwnedFileQcSweep).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ owns: ownsQueue, qualityWork }),
	);
	await stop();
	expect(stopFileQc).toHaveBeenCalledOnce();
});

it.each([
	{ stalled: false, sweepError: undefined, expected: "closed" },
	{
		stalled: true,
		sweepError: "VMAF_QUEUE_SWEEP_DRAIN_UNCONFIRMED",
		expected: "VMAF_QUEUE_SWEEP_DRAIN_UNCONFIRMED",
	},
	{
		stalled: true,
		sweepError: undefined,
		expected: "VMAF_QUEUE_DATABASE_DISCONNECT_UNCONFIRMED",
	},
])("settles the dedicated CLI shutdown after ownership drain (PostgreSQL stalled=$stalled, sweep=$sweepError)", async ({
	stalled,
	sweepError,
	expected,
}) => {
	vi.useFakeTimers();
	const owner = barrier();
	const database = barrier();
	const disconnectDatabase = vi.fn(async () => {
		if (stalled) await database.wait;
	});
	const disconnectRedis = vi.fn();
	const producer = { close: vi.fn(async () => {}) };
	const dedicated = ts.createSourceFile(
		"vmaf-only.ts",
		readFileSync(new URL("../vmaf-only.ts", import.meta.url), "utf8"),
		ts.ScriptTarget.Latest,
		true,
	);
	const close: () => Promise<void> = evaluate(
		`${declaration("closing", dedicated)}\n${declaration("close", dedicated)}\nreturn close;`,
		{
			registration: {
				async close() {
					await owner.wait;
					if (sweepError) throw new Error(sweepError);
				},
			},
			basePrisma: { $disconnect: disconnectDatabase },
			redis: { disconnect: disconnectRedis },
			ownerRedis: { disconnect: disconnectRedis },
			queue: producer,
			notifyQueue: producer,
			orchestratorProducerQueue: producer,
			waitForVmafBrokerClose,
		},
	);
	const settled = close().then(
		() => "closed",
		(error: Error) => error.message,
	);
	try {
		expect(disconnectDatabase).not.toHaveBeenCalled();
		owner.release();
		await vi.advanceTimersByTimeAsync(7_000);
		expect(await Promise.race([settled, Promise.resolve("pending")])).toBe(
			expected,
		);
		expect(disconnectDatabase).toHaveBeenCalledOnce();
		expect(disconnectRedis).toHaveBeenCalledTimes(2);
		expect(producer.close).toHaveBeenCalledTimes(3);
	} finally {
		database.release();
		vi.useRealTimers();
	}
});

it.each([
	false,
	true,
])("keeps the whole-job fallback gate only without the automatic runtime (automatic=%s)", async (automatic) => {
	const hold = barrier();
	const vod = vi.fn(async () => hold.wait),
		live = vi.fn(async () => hold.wait);
	const gate = vi.fn(createLocalExecutionGate);
	const loaded = load(["localVmafExecution", "dispatchVmaf"], {
		localGpuAllows,
		isLocalGpuEnabled,
		env: {},
		automaticVmafRuntime: automatic ? {} : undefined,
		createLocalExecutionGate: gate,
		vmafJobSchema,
		prisma: {
			vmafJob: {
				findUnique: async ({ where }: { where: { id: string } }) => ({
					mode: where.id === id(2) ? "LIVE" : "VOD",
					params: {},
				}),
			},
		},
		vmafProcessor: { process: vod },
		liveVmafProcessor: { process: live },
	});
	const dispatch = loaded.dispatchVmaf as (data: unknown) => Promise<unknown>;
	const work = [dispatch({ vmafJobId: id(1) }), dispatch({ vmafJobId: id(2) })];
	try {
		await vi.waitFor(() => expect(vod).toHaveBeenCalledOnce());
		if (automatic) {
			await vi.waitFor(() => expect(live).toHaveBeenCalledOnce());
			expect(gate).not.toHaveBeenCalled();
		} else {
			expect(live).not.toHaveBeenCalled();
			expect(gate).toHaveBeenCalledOnce();
		}
	} finally {
		hold.release();
		await Promise.all(work);
	}
	expect(live).toHaveBeenCalledOnce();
});

it("retains invalid native preflight separately for AUTO selection", async () => {
	const error = new Error("VMAF_SUPERVISOR_IDENTITY_MISMATCH");
	const loaded = await loadAsync(
		["automaticVmafSelectionState", "automaticVmafRuntime"],
		{
			localGpuAllows,
			isLocalGpuEnabled,
			process: { platform: "linux", env: {} },
			mode: "worker",
			env: {
				VMAF_NATIVE_PATH: "/native",
				FFMPEG_PATH: "/ffmpeg",
				FFPROBE_PATH: "/ffprobe",
			},
			vmafWorkDir: "/scratch",
			vmafRunner: {},
			wakePublisher: {},
			join,
			createAvailableAutomaticVmafRuntime: async (deps: {
				onInvalid(error: Error): void;
			}) => {
				deps.onInvalid(error);
				return undefined;
			},
			console: { warn: vi.fn() },
		},
	);
	expect(loaded.automaticVmafRuntime).toBeUndefined();
	expect(loaded.automaticVmafSelectionState).toEqual({ failure: error });
});
