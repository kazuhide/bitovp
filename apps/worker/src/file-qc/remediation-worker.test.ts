import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { MAX_VOD_INPUT_PREPARATION_BYTES } from "@bitovp/core/vod-input-timeline";
import type { AppPrismaClient } from "@bitovp/db";
import type { BrowserCredential, ObjectStorageBrowser } from "@bitovp/storage";
import { beforeEach, expect, it, vi } from "vitest";
import { createTenantDispatcher } from "../tenant/dispatch";
import { requireOrganizationId } from "../tenant/scope";
import { ResourceUnavailableError } from "../vmaf/resource-admission";
import { VmafResourceLeaseError } from "../vmaf/resource-leases";
import { FileQcMediaError } from "./media-job";
import {
	FILE_QC_STRUCTURAL_PROBE_BYTES,
	type FileQcQualityWork,
} from "./quality-work";
import { sharedQualityFixture } from "./quality-work.test-support";
import { createRemediationWorker } from "./remediation-worker";

const mocks = vi.hoisted(() => ({
	attachRemediationValidation: vi.fn(),
	authorizeRemediationSpoolReclaim: vi.fn(),
	beginRemediationRenderAfterMissingOutput: vi.fn(),
	claimRemediationJob: vi.fn(),
	commitRemediationDestinationDigest: vi.fn(),
	failRemediationJob: vi.fn(),
	findReconcilableRemediationJobs: vi.fn(),
	pageClaimableRemediationJobs: vi.fn(),
	reconcileRemediationValidation: vi.fn(),
	renewRemediationLease: vi.fn(),
	tenantOrganizationId: vi.fn(),
	createBrowserForCredential: vi.fn(),
	withSpooledFileQcObject: vi.fn(),
	executeRemediation: vi.fn(),
	inspectFileQcStructure: vi.fn(),
}));
vi.mock("@bitovp/db", async (original) => ({
	...(await original<typeof import("@bitovp/db")>()),
	...mocks,
}));
vi.mock("@bitovp/storage", async (original) => ({
	...(await original<typeof import("@bitovp/storage")>()),
	createBrowserForCredential: mocks.createBrowserForCredential,
}));
vi.mock("./media-job", async (original) => ({
	...(await original<typeof import("./media-job")>()),
	withSpooledFileQcObject: mocks.withSpooledFileQcObject,
}));
vi.mock("./remediation-executor", () => ({
	executeRemediation: mocks.executeRemediation,
}));
vi.mock("./structure", () => ({
	inspectFileQcStructure: mocks.inspectFileQcStructure,
}));

const bytes = Buffer.from("measured corrected media");
const sha256 = createHash("sha256").update(bytes).digest("hex");
const dstIdentity = {
	etag: '"written"',
	versionId: "fixture-v1",
	size: bytes.length,
};
const loudnessTargets = [
	{ audioOrdinal: 0, targetCentiLufs: -2400, maximumCentiDbTp: -200 },
];
const lease = { id: "job", leaseToken: "fixture-lease" };
const organizationId = "00000000-0000-4000-8000-000000000004";
const srcSha256 = "a".repeat(64);
const candidate = { id: lease.id, organizationId, createdAt: new Date(0) };
const through = new Date("2026-12-12T00:00:00Z");
const job = {
	...lease,
	attempts: 1,
	maxAttempts: 1,
	recoveryAttempts: 0,
	srcCredentialId: "master",
	srcNamespaceId: "s3:aws",
	srcBucket: "media",
	srcKey: "master.mov",
	srcSha256,
	dstCredentialId: "correction",
	dstNamespaceId: "s3:aws",
	dstBucket: "media",
	dstKey: "correction.mov",
	sourceQcJob: {
		sourceIdentity: { size: 42, etag: '"master"' },
		profileSnapshot: {
			formatVersion: 1,
			rules: { formatVersion: 1, standardProfile: "STANDARD_FULL_GUARD" },
		},
	},
	recipes: [
		{
			kind: "LOUDNESS_2PASS_NORMALIZE",
			targetLufs: -24,
			truePeakDbtp: -2,
			targetLra: 7,
		},
	],
};

beforeEach(() => vi.resetAllMocks());

function fixture(
	size = bytes.length,
	overrides?: Partial<
		Pick<
			Parameters<typeof createRemediationWorker>[0],
			"qualityWork" | "scratchRoot"
		>
	>,
) {
	const prisma = {} as AppPrismaClient;
	const resolveCredential = vi.fn(
		async (): Promise<BrowserCredential> => ({
			provider: "AWS_S3",
			config: { region: "us-east-1" },
			secret: {},
		}),
	);
	let committedDigest: string | null = null;
	let created = false;
	const browser = {
		listBuckets: async () => [],
		listObjects: async () => ({ prefixes: [], objects: [] }),
		putObjectIfAbsent: vi.fn(async () => {
			expect(committedDigest).toBe(sha256);
			created = true;
			throw new Error("Lost PUT response after provider committed");
		}),
		headObject: vi.fn(async () => {
			if (!created) throw new Error("No committed fixture output");
			return dstIdentity;
		}),
		getObject: vi.fn(async () => Readable.from([bytes])),
	} satisfies ObjectStorageBrowser;
	mocks.createBrowserForCredential.mockReturnValue(browser);
	mocks.tenantOrganizationId.mockReturnValue(organizationId);
	mocks.findReconcilableRemediationJobs.mockResolvedValue([]);
	mocks.pageClaimableRemediationJobs.mockResolvedValue({
		candidates: [candidate],
		through,
		hasMore: false,
	});
	mocks.claimRemediationJob.mockImplementation(async () => ({
		...job,
		dstSha256: committedDigest,
	}));
	mocks.commitRemediationDestinationDigest.mockImplementation(
		async (_prisma, _lease, receipt) => {
			committedDigest = receipt.sha256;
			return true;
		},
	);
	mocks.renewRemediationLease.mockResolvedValue(true);
	mocks.attachRemediationValidation.mockResolvedValue({ id: "validation" });
	mocks.inspectFileQcStructure.mockResolvedValue({
		video: [{ attachedPicture: false, width: 160, height: 90 }],
		audio: [],
	});
	mocks.withSpooledFileQcObject.mockImplementation(
		async (_source, _options, consume) =>
			consume({
				directory: "/fixture",
				path: "/fixture/master.mov",
				sha256: srcSha256,
			}),
	);
	mocks.executeRemediation.mockImplementation(
		async ({ beforeNativeWork, consume }) => {
			await beforeNativeWork();
			return consume({
				path: "/fixture/correction.mov",
				receipt: {
					sha256,
					size,
					steps: [],
					runtime: {},
					algorithmVersion: "fixture",
					loudnessTargets,
				},
			});
		},
	);
	const ownedSignal = new AbortController().signal;
	const assertOwned = vi.fn(async () => {});
	const reserveQuality =
		vi.fn<
			(
				bytes: number,
				admission: Parameters<FileQcQualityWork["run"]>[3],
			) => void
		>();
	const qualityWork: FileQcQualityWork = {
		async run(bytes, signal, run, admission) {
			signal.throwIfAborted();
			reserveQuality(bytes, admission);
			return run(ownedSignal, assertOwned);
		},
	};
	const worker = createRemediationWorker({
		prisma,
		resolveCredential,
		allowNewWork: async () => true,
		qualityWork,
		scratchRoot: "/fixture",
		ffmpegPath: "ffmpeg",
		ffprobePath: "ffprobe",
		mediaInfoPath: "mediainfo",
		...overrides,
	});
	return {
		assertOwned,
		browser,
		ownedSignal,
		prisma,
		reserveQuality,
		resolveCredential,
		worker,
	};
}

it("CPU-only refuses a mixed remediation before downloading the source or starting work", async ({
	onTestFinished,
}) => {
	vi.stubEnv("BITOVP_LOCAL_GPU_ENABLED", "false");
	onTestFinished(() => {
		vi.unstubAllEnvs();
	});
	const { prisma, worker, resolveCredential, reserveQuality } = fixture();
	mocks.claimRemediationJob.mockResolvedValueOnce({
		...job,
		dstSha256: null,
		recipes: [...job.recipes, { kind: "HARD_TELECINE" }],
	});
	await worker.tick();
	expect(mocks.failRemediationJob).toHaveBeenCalledExactlyOnceWith(
		prisma,
		lease,
		{ error: "LOCAL_GPU_DISABLED", retry: false },
	);
	expect(resolveCredential).not.toHaveBeenCalledWith(job.srcCredentialId);
	expect(reserveQuality).not.toHaveBeenCalled();
	expect(mocks.withSpooledFileQcObject).not.toHaveBeenCalled();
	expect(mocks.executeRemediation).not.toHaveBeenCalled();
});

it("links a committed output on retry even after the input version changes", async () => {
	const { browser, prisma, resolveCredential, worker } = fixture();
	await worker.tick();
	expect(mocks.failRemediationJob).toHaveBeenCalledExactlyOnceWith(
		prisma,
		lease,
		{
			error: "REMEDIATION_UPLOAD_UNCONFIRMED",
			retry: true,
		},
	);
	expect(
		mocks.commitRemediationDestinationDigest,
	).toHaveBeenCalledExactlyOnceWith(
		prisma,
		lease,
		expect.objectContaining({
			sha256,
			pass1Stats: expect.objectContaining({ loudnessTargets }),
		}),
	);
	mocks.withSpooledFileQcObject.mockRejectedValueOnce(
		new FileQcMediaError("FILE_QC_OBJECT_VERSION_CHANGED"),
	);
	resolveCredential.mockClear();
	await worker.tick();
	expect(resolveCredential).toHaveBeenCalledExactlyOnceWith(
		job.dstCredentialId,
	);
	expect(mocks.withSpooledFileQcObject).toHaveBeenCalledTimes(1);
	expect(mocks.withSpooledFileQcObject).toHaveBeenCalledWith(
		expect.anything(),
		expect.objectContaining({
			lease: { ...lease, organizationId, kind: "remediation" },
		}),
		expect.any(Function),
	);
	expect(mocks.executeRemediation).toHaveBeenCalledOnce();
	expect(mocks.executeRemediation).toHaveBeenCalledWith(
		expect.objectContaining({
			maximumOutputBytes: MAX_VOD_INPUT_PREPARATION_BYTES,
		}),
	);
	expect(browser.putObjectIfAbsent).toHaveBeenCalledOnce();
	expect(mocks.failRemediationJob).toHaveBeenCalledOnce();
	expect(mocks.attachRemediationValidation).toHaveBeenCalledExactlyOnceWith(
		prisma,
		lease,
		{ destinationIdentity: dstIdentity },
	);
});

it("retries a transient verification attachment error using the same committed output", async () => {
	const { browser, prisma, worker } = fixture();
	await worker.tick();
	mocks.attachRemediationValidation.mockRejectedValueOnce(
		new Error("Transient database failure"),
	);
	await worker.tick();
	expect(mocks.failRemediationJob).toHaveBeenLastCalledWith(prisma, lease, {
		error: "REMEDIATION_VALIDATION_ATTACH_UNCONFIRMED",
		retry: true,
	});
	await worker.tick();
	expect(mocks.attachRemediationValidation).toHaveBeenCalledTimes(2);
	expect(mocks.attachRemediationValidation).toHaveBeenLastCalledWith(
		prisma,
		lease,
		{
			destinationIdentity: dstIdentity,
		},
	);
	expect(browser.putObjectIfAbsent).toHaveBeenCalledOnce();
	expect(mocks.beginRemediationRenderAfterMissingOutput).not.toHaveBeenCalled();
	expect(mocks.executeRemediation).toHaveBeenCalledOnce();
});

it("rejects persisted jobs that require unavailable perceptual verification before accessing storage", async () => {
	const { browser, prisma, resolveCredential, worker } = fixture();
	mocks.claimRemediationJob.mockResolvedValueOnce({
		...job,
		dstSha256: null,
		sourceQcJob: {
			...job.sourceQcJob,
			profileSnapshot: {
				formatVersion: 1,
				rules: { formatVersion: 1, standardProfile: "STRICT_DUAL_FULL" },
			},
		},
	});
	await worker.tick();
	expect(mocks.failRemediationJob).toHaveBeenCalledExactlyOnceWith(
		prisma,
		lease,
		{
			error: "REMEDIATION_OUTPUT_PROFILE_UNSUPPORTED",
			retry: false,
		},
	);
	expect(resolveCredential).not.toHaveBeenCalled();
	expect(mocks.executeRemediation).not.toHaveBeenCalled();
	expect(browser.headObject).not.toHaveBeenCalled();
	expect(browser.putObjectIfAbsent).not.toHaveBeenCalled();
});

it("reserves the target canvas under the shared lease and fences a lost reservation before upload", async () => {
	const { assertOwned, browser, ownedSignal, prisma, reserveQuality, worker } =
		fixture();
	mocks.claimRemediationJob.mockResolvedValueOnce({
		...job,
		dstSha256: null,
		recipes: [{ kind: "PILLARBOX_SCALE_PAD", width: 1920, height: 1080 }],
	});
	assertOwned
		.mockResolvedValueOnce()
		.mockResolvedValueOnce()
		.mockRejectedValueOnce(new VmafResourceLeaseError("LOST"));
	await worker.tick();
	expect(reserveQuality).toHaveBeenCalledTimes(2);
	expect(reserveQuality).toHaveBeenNthCalledWith(
		1,
		FILE_QC_STRUCTURAL_PROBE_BYTES,
		{ waitForCapacity: false },
	);
	expect(mocks.inspectFileQcStructure).toHaveBeenCalledExactlyOnceWith(
		"/fixture/master.mov",
		expect.objectContaining({ signal: ownedSignal }),
	);
	const [estimate] = reserveQuality.mock.calls[1] ?? [];
	expect(estimate).toBeGreaterThan(1024 ** 3);
	expect(mocks.executeRemediation).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ signal: ownedSignal, threads: 1 }),
	);
	expect(mocks.failRemediationJob).toHaveBeenCalledExactlyOnceWith(
		prisma,
		lease,
		{
			error: "FILE_QC_RESOURCE_LEASE_LOST",
			retry: true,
		},
	);
	expect(mocks.commitRemediationDestinationDigest).not.toHaveBeenCalled();
	expect(browser.putObjectIfAbsent).not.toHaveBeenCalled();
});

it("terminalizes an oversized correction without committing or uploading it", async () => {
	const { browser, prisma, worker } = fixture(
		MAX_VOD_INPUT_PREPARATION_BYTES + 1,
	);
	await worker.tick();
	expect(mocks.failRemediationJob).toHaveBeenCalledExactlyOnceWith(
		prisma,
		lease,
		{
			error: "REMEDIATION_OUTPUT_TOO_LARGE",
			retry: false,
		},
	);
	expect(mocks.executeRemediation).toHaveBeenCalledOnce();
	expect(mocks.commitRemediationDestinationDigest).not.toHaveBeenCalled();
	expect(browser.putObjectIfAbsent).not.toHaveBeenCalled();
});

it("releases a scratch-blocked reservation and advances to a fitting job next tick", async () => {
	const { browser, prisma, worker } = fixture();
	const later = { ...candidate, id: "later" };
	mocks.pageClaimableRemediationJobs
		.mockResolvedValueOnce({
			candidates: [candidate, later],
			through,
			hasMore: false,
		})
		.mockResolvedValueOnce({ candidates: [later], through, hasMore: false });
	mocks.claimRemediationJob.mockImplementation(async (_client, { id }) => ({
		...job,
		id,
		dstSha256: null,
	}));
	mocks.withSpooledFileQcObject.mockRejectedValueOnce(
		new FileQcMediaError("FILE_QC_SCRATCH_FULL", true),
	);
	await worker.tick();
	expect(mocks.failRemediationJob).toHaveBeenCalledExactlyOnceWith(
		prisma,
		lease,
		{
			error: "FILE_QC_SCRATCH_FULL",
			retry: true,
			waitForCapacity: {
				attempts: 1,
				recoveryAttempts: 0,
				dstSha256: null,
			},
		},
	);
	expect(mocks.executeRemediation).not.toHaveBeenCalled();
	expect(browser.putObjectIfAbsent).not.toHaveBeenCalled();
	await worker.tick();
	expect(mocks.pageClaimableRemediationJobs).toHaveBeenLastCalledWith(
		prisma,
		8,
		{ after: candidate, through },
	);
	expect(mocks.claimRemediationJob).toHaveBeenLastCalledWith(prisma, {
		id: later.id,
		leaseMs: 120_000,
	});
	expect(mocks.executeRemediation).toHaveBeenCalledOnce();
	await worker.tick();
	expect(mocks.pageClaimableRemediationJobs).toHaveBeenLastCalledWith(
		prisma,
		8,
		undefined,
	);
});

it("refunds a blocked structural probe and removes its spool before the next tenant", async () => {
	const scratchRoot = await mkdtemp(join(tmpdir(), "remediation-capacity-"));
	const otherOrganization = "00000000-0000-4000-8000-000000000005";
	const first = {
		id: "00000000-0000-4000-8000-000000000011",
		organizationId,
		createdAt: new Date(0),
	};
	const other = {
		...first,
		id: "00000000-0000-4000-8000-000000000012",
		organizationId: otherOrganization,
	};
	const leaseToken = "00000000-0000-4000-8000-000000000013";
	const MiB = 1024 ** 2;
	const { qualityWork, sleep } = sharedQualityFixture(() => ({
		cpuCapacity: 4,
		memoryLimitBytes: 2048 * MiB,
		reserveBytes: 0,
		budgetBytes:
			requireOrganizationId() === organizationId ? 256 * MiB : 1024 * MiB,
	}));
	try {
		const { prisma, worker, browser } = fixture(bytes.length, {
			qualityWork,
			scratchRoot,
		});
		mocks.tenantOrganizationId.mockImplementation(requireOrganizationId);
		mocks.pageClaimableRemediationJobs.mockImplementation(async () => ({
			candidates: [requireOrganizationId() === organizationId ? first : other],
			through,
			hasMore: false,
		}));
		mocks.claimRemediationJob.mockImplementation(async (_prisma, { id }) => ({
			...job,
			id,
			leaseToken,
			srcSha256: sha256,
			dstSha256: null,
			sourceQcJob: { ...job.sourceQcJob, sourceIdentity: dstIdentity },
		}));
		const { withSpooledFileQcObject } =
			await vi.importActual<typeof import("./media-job")>("./media-job");
		const spools = new Map<string, string>();
		mocks.withSpooledFileQcObject.mockImplementation((source, options, use) =>
			withSpooledFileQcObject(
				source,
				{
					...options,
					createBrowser: () => ({
						...browser,
						headObject: async () => dstIdentity,
					}),
				},
				async (spool) => {
					if (requireOrganizationId() === otherOrganization) {
						const blocked = spools.get(organizationId);
						if (!blocked)
							throw new Error("Missing staged source for the blocked probe");
						await expect(stat(blocked)).rejects.toMatchObject({
							code: "ENOENT",
						});
					}
					expect(await readFile(spool.path)).toEqual(bytes);
					spools.set(requireOrganizationId(), spool.directory);
					return use(spool);
				},
			),
		);
		const sweep = createTenantDispatcher({
			organization: {
				findMany: async () => [
					{ id: organizationId },
					{ id: otherOrganization },
				],
			},
		});
		await sweep(worker.tick);

		expect(sleep).not.toHaveBeenCalled();
		expect(mocks.failRemediationJob).toHaveBeenNthCalledWith(
			1,
			prisma,
			{ id: first.id, leaseToken },
			{
				error: "FILE_QC_RESOURCE_HEADROOM_UNAVAILABLE",
				retry: true,
				waitForCapacity: { attempts: 1, recoveryAttempts: 0, dstSha256: null },
			},
		);
		expect(mocks.inspectFileQcStructure).toHaveBeenCalledOnce();
		expect(mocks.executeRemediation).toHaveBeenCalledOnce();
		expect(
			mocks.commitRemediationDestinationDigest,
		).toHaveBeenCalledExactlyOnceWith(
			prisma,
			{ id: other.id, leaseToken },
			expect.anything(),
		);
		expect(spools.size).toBe(2);
		for (const spool of spools.values())
			await expect(stat(spool)).rejects.toMatchObject({ code: "ENOENT" });
	} finally {
		await rm(scratchRoot, { recursive: true, force: true });
	}
});

it("waits for quality capacity after a missing output without using a replacement render", async () => {
	const { browser, prisma, reserveQuality, worker } = fixture();
	const recovery = {
		...job,
		maxAttempts: 2,
		recoveryAttempts: 1,
		dstSha256: sha256,
	};
	mocks.claimRemediationJob.mockResolvedValue(recovery);
	const missing = Object.assign(new Error("NoSuchKey"), {
		name: "NoSuchKey",
		$metadata: { httpStatusCode: 404 },
	});
	browser.headObject
		.mockRejectedValueOnce(missing)
		.mockRejectedValueOnce(missing);
	reserveQuality.mockImplementationOnce(() => {
		throw new ResourceUnavailableError("headroom");
	});
	mocks.beginRemediationRenderAfterMissingOutput.mockResolvedValue(true);

	await worker.tick();
	expect(browser.headObject).toHaveBeenCalledOnce();
	expect(reserveQuality).toHaveBeenCalledExactlyOnceWith(expect.any(Number), {
		waitForCapacity: false,
	});
	expect(mocks.beginRemediationRenderAfterMissingOutput).not.toHaveBeenCalled();
	expect(mocks.executeRemediation).not.toHaveBeenCalled();
	expect(browser.putObjectIfAbsent).not.toHaveBeenCalled();
	expect(mocks.failRemediationJob).toHaveBeenCalledExactlyOnceWith(
		prisma,
		lease,
		{
			error: "FILE_QC_RESOURCE_HEADROOM_UNAVAILABLE",
			retry: true,
			waitForCapacity: { attempts: 1, recoveryAttempts: 1, dstSha256: sha256 },
		},
	);

	reserveQuality.mockClear();
	await worker.tick();
	expect(
		mocks.beginRemediationRenderAfterMissingOutput,
	).toHaveBeenCalledExactlyOnceWith(prisma, lease);
	expect(reserveQuality).toHaveBeenCalledBefore(
		mocks.beginRemediationRenderAfterMissingOutput,
	);
	expect(mocks.executeRemediation).toHaveBeenCalledOnce();
	expect(browser.putObjectIfAbsent).toHaveBeenCalledOnce();
});

it("aborts before the probe if its database lease cannot be renewed", async () => {
	const { prisma, worker } = fixture();
	mocks.renewRemediationLease.mockResolvedValueOnce(false);
	await worker.tick();
	expect(mocks.withSpooledFileQcObject.mock.calls[0]?.[1].signal.aborted).toBe(
		true,
	);
	expect(mocks.inspectFileQcStructure).not.toHaveBeenCalled();
	expect(mocks.executeRemediation).not.toHaveBeenCalled();
	expect(mocks.failRemediationJob).toHaveBeenCalledExactlyOnceWith(
		prisma,
		lease,
		{
			error: "REMEDIATION_PROCESSING_FAILED",
			retry: true,
		},
	);
});

it("keeps the attempt charged once native work has begun", async () => {
	const { prisma, worker } = fixture();
	mocks.executeRemediation.mockImplementationOnce(
		async ({ beforeNativeWork }) => {
			await beforeNativeWork();
			throw new FileQcMediaError("FILE_QC_SCRATCH_FULL", true);
		},
	);
	await worker.tick();
	expect(mocks.executeRemediation).toHaveBeenCalledOnce();
	expect(mocks.failRemediationJob).toHaveBeenCalledExactlyOnceWith(
		prisma,
		lease,
		{ error: "FILE_QC_SCRATCH_FULL", retry: true },
	);
});

it("refunds the reserved attempt when output scratch is full before native work", async () => {
	const { browser, prisma, worker } = fixture();
	mocks.executeRemediation.mockRejectedValueOnce(
		new FileQcMediaError("FILE_QC_SCRATCH_FULL", true),
	);
	await worker.tick();
	expect(mocks.failRemediationJob).toHaveBeenCalledExactlyOnceWith(
		prisma,
		lease,
		{
			error: "FILE_QC_SCRATCH_FULL",
			retry: true,
			waitForCapacity: {
				attempts: 1,
				recoveryAttempts: 0,
				dstSha256: null,
			},
		},
	);
	expect(mocks.commitRemediationDestinationDigest).not.toHaveBeenCalled();
	expect(browser.putObjectIfAbsent).not.toHaveBeenCalled();
});
