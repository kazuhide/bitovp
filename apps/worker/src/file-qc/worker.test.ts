import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { StandardFileQcProfile } from "@bitovp/core";
import {
	type AppPrismaClient,
	assertRemediationOutputProfileSupported,
	FILE_QC_WAITING_FOR_SCAN_CAPACITY,
	FileQcInvalidRequest,
} from "@bitovp/db";
import { afterEach, expect, it, vi } from "vitest";
import { createTenantDispatcher } from "../tenant/dispatch";
import { requireOrganizationId } from "../tenant/scope";
import { FileQcMediaError } from "./media-job";
import { createFileQcParser } from "./parser";
import { sharedQualityFixture } from "./quality-work.test-support";
import { createFileQcWorker } from "./worker";

const mocks = vi.hoisted(() => ({
	pageClaimableFileQcJobs: vi.fn(),
	claimFileQcJob: vi.fn(),
	failFileQcJob: vi.fn(),
	finalizeFastStructuralFileQcJob: vi.fn(),
	finalizeFileQcJob: vi.fn(),
	persistFileQcShadowRun: vi.fn(),
	renewFileQcLease: vi.fn(),
	withSpooledFileQcObject: vi.fn(),
	inspectFileQcStructure: vi.fn(),
	readFileQcRangePreflight: vi.fn(),
	scanFileQcSignals: vi.fn(),
	evaluateFileQcSignals: vi.fn(),
	tenantOrganizationId: vi.fn(),
	readFileQcScratchBudget: vi.fn(),
}));
vi.mock("@bitovp/db", async (original) => ({
	...(await original<typeof import("@bitovp/db")>()),
	pageClaimableFileQcJobs: mocks.pageClaimableFileQcJobs,
	claimFileQcJob: mocks.claimFileQcJob,
	failFileQcJob: mocks.failFileQcJob,
	finalizeFastStructuralFileQcJob: mocks.finalizeFastStructuralFileQcJob,
	finalizeFileQcJobWithReceipt: async (...args: unknown[]) =>
		(await mocks.finalizeFileQcJob(...args)) ? { qcJobId: "fixture" } : null,
	persistFileQcShadowRun: mocks.persistFileQcShadowRun,
	renewFileQcLease: mocks.renewFileQcLease,
	tenantOrganizationId: mocks.tenantOrganizationId,
}));
vi.mock("./media-job", async (original) => ({
	...(await original<typeof import("./media-job")>()),
	withSpooledFileQcObject: mocks.withSpooledFileQcObject,
}));
vi.mock("./structure", () => ({
	inspectFileQcStructure: mocks.inspectFileQcStructure,
}));
vi.mock("./range-preflight", () => ({
	readFileQcRangePreflight: mocks.readFileQcRangePreflight,
}));
vi.mock("./scan", () => ({ scanFileQcSignals: mocks.scanFileQcSignals }));
vi.mock("./evaluate-signals", () => ({
	evaluateFileQcSignals: mocks.evaluateFileQcSignals,
	fileQcDetectionLength: (_rules: unknown, _rule: string, fallback: number) =>
		fallback,
}));
vi.mock("./evidence-cleanup", () => ({
	createFileQcEvidenceReclaimer: () => async () => {},
}));
vi.mock("./scratch", async (original) => ({
	...(await original<typeof import("./scratch")>()),
	reclaimFileQcSpools: async () => {},
	readFileQcScratchBudget: mocks.readFileQcScratchBudget,
}));

const tenantA = "00000000-0000-4000-8000-0000000000aa";
const tenantB = "00000000-0000-4000-8000-0000000000bb";
const leaseToken = "00000000-0000-4000-8000-0000000000cc";
const ownedRoots: string[] = [];

function file(
	organizationId: string,
	order: number,
	size: number,
	millis = 100,
	mode: "FULL" | "FAST_STRUCTURAL" = "FULL",
	standardProfile: StandardFileQcProfile = "STANDARD_FULL_GUARD",
) {
	return {
		organizationId,
		id: `00000000-0000-4000-8000-${order.toString().padStart(12, "0")}`,
		createdAt: new Date(millis),
		mode,
		size,
		profileSnapshot: {
			formatVersion: 1,
			rules: { formatVersion: 1, standardProfile },
		},
	};
}

it.each([
	"tx1",
	"stale",
	"build",
	"tx2",
	"unsupported",
] as const)("isolates shadow writes across the v2 commit boundary (%s)", async (fault) => {
	const source = file(tenantA, 1, 25);
	const f = await fixture([source], {
		qualityWork: {
			async run(_bytes, signal, work) {
				return work(signal, async () => signal.throwIfAborted());
			},
		},
		resolveCredential: async () => ({
			provider: "AWS_S3",
			config: {},
			secret: {},
		}),
	});
	mocks.inspectFileQcStructure.mockResolvedValue({
		video: [{ width: 1920, height: 1080 }],
		audio: [],
		tools: {},
	});
	const buildShadow = vi.fn(async () => {
		if (fault === "build") throw new Error("summary overflow");
		return { overallStatus: "COMPLETE" };
	});
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		if (fault !== "unsupported")
			mocks.scanFileQcSignals.mockResolvedValue({
				analysis: null,
				timeline: null,
				buildShadow,
			});
		if (fault === "tx1")
			mocks.finalizeFileQcJob.mockRejectedValue(
				new Error("lost commit response"),
			);
		if (fault === "stale") mocks.finalizeFileQcJob.mockResolvedValue(false);
		if (fault === "tx2")
			mocks.persistFileQcShadowRun.mockRejectedValue(new Error("timeout"));
		await f.tick();
		expect(mocks.finalizeFileQcJob).toHaveBeenCalledOnce();
		expect(mocks.failFileQcJob).toHaveBeenCalledTimes(
			fault === "tx1" || fault === "stale" ? 1 : 0,
		);
		expect(mocks.persistFileQcShadowRun).toHaveBeenCalledTimes(
			fault === "tx2" || fault === "unsupported" ? 1 : 0,
		);
		if (fault === "tx2" || fault === "build") {
			expect(buildShadow).toHaveBeenCalledOnce();
			expect(mocks.finalizeFileQcJob).toHaveBeenCalledBefore(buildShadow);
			expect(warn).toHaveBeenCalledWith(
				"[file-qc] shadow observation persistence unconfirmed",
			);
		} else expect(buildShadow).not.toHaveBeenCalled();
		if (fault === "unsupported")
			expect(mocks.persistFileQcShadowRun.mock.calls[0]?.[2]).toMatchObject({
				overallStatus: "NOT_SUPPORTED_BUILD",
				payloads: [],
			});
	} finally {
		warn.mockRestore();
	}
});
it("admits the existing 4K scan exactly once if only its extra measurement would exceed the lease", async () => {
	const { qualityWork } = sharedQualityFixture(() => ({
		cpuCapacity: 4,
		memoryLimitBytes: 4 * 1024 ** 3,
		reserveBytes: 0,
		budgetBytes: 1536 * 1024 ** 2,
	}));
	const f = await fixture(
		[file(tenantA, 1, 25)],
		{
			qualityWork,
			resolveCredential: async () => ({
				provider: "AWS_S3",
				config: {},
				secret: {},
			}),
		},
		"n9.1-0-g74e4393595-fileqc17-lgpl1",
	);
	mocks.inspectFileQcStructure.mockResolvedValue({
		video: [{ width: 3840, height: 2160 }],
		audio: [],
		tools: {},
	});
	await f.tick();
	expect(mocks.scanFileQcSignals).toHaveBeenCalledOnce();
	expect(mocks.scanFileQcSignals.mock.calls[0]?.[0].rules.shadow).toBe(false);
	expect(mocks.failFileQcJob).not.toHaveBeenCalled();
	expect(mocks.persistFileQcShadowRun.mock.calls[0]?.[2]).toMatchObject({
		overallStatus: "NOT_APPLICABLE",
		receiptsJson: { reason: "INSUFFICIENT_SHADOW_CAPACITY" },
	});
});
async function fixture(
	files: ReturnType<typeof file>[],
	scan?: Pick<
		Parameters<typeof createFileQcWorker>[0],
		"qualityWork" | "resolveCredential"
	>,
	version = "fixture",
) {
	const scratchRoot = await mkdtemp(join(tmpdir(), "file-qc-sweep-test-"));
	ownedRoots.push(scratchRoot);
	let organizationId = tenantA;
	let now = new Date(200);
	let availableBytes = 50n;
	const claimed: string[] = [];
	const queue = () =>
		files.filter(
			(candidate) =>
				candidate.organizationId === organizationId &&
				!claimed.includes(candidate.id),
		);
	mocks.tenantOrganizationId.mockImplementation(() => organizationId);
	mocks.readFileQcScratchBudget.mockImplementation(async () => ({
		root: scratchRoot,
		availableBytes,
		maximumBytes: 100n,
	}));
	mocks.pageClaimableFileQcJobs.mockImplementation(
		async (_client, limit, cursor) => {
			const through = cursor?.through ?? now;
			const eligible = queue().filter(
				({ id, createdAt }) =>
					createdAt <= through &&
					(!cursor ||
						createdAt > cursor.after.createdAt ||
						(createdAt.getTime() === cursor.after.createdAt.getTime() &&
							id > cursor.after.id)),
			);
			return {
				through,
				candidates: eligible.slice(0, limit),
				hasMore: eligible.length > limit,
			};
		},
	);
	mocks.claimFileQcJob.mockImplementation(
		async (_client, { id, scratchBudget }) => {
			const candidate = queue().find((job) => job.id === id);
			if (
				!candidate ||
				(candidate.mode === "FULL" &&
					(!scratchBudget ||
						BigInt(candidate.size) > scratchBudget.availableBytes))
			)
				return null;
			claimed.push(id);
			return {
				...candidate,
				leaseToken,
				direction: "INTAKE",
				credentialId: candidate.id,
				namespaceId: "s3:aws",
				bucket: "fixture",
				objectKey: candidate.id,
				referenceQcJobId: null,
				sourceIdentity: { size: candidate.size, versionId: "fixture" },
			};
		},
	);
	mocks.failFileQcJob.mockImplementation(async (_db, lease, failure) => {
		if (failure.waitForScanCapacity)
			claimed.splice(claimed.indexOf(lease.id), 1);
		return true;
	});
	mocks.renewFileQcLease.mockResolvedValue(true);
	mocks.finalizeFastStructuralFileQcJob.mockResolvedValue(true);
	mocks.finalizeFileQcJob.mockResolvedValue(true);
	const ffmpegPath = join(scratchRoot, "fixture-ffmpeg");
	if (scan) {
		await writeFile(
			ffmpegPath,
			`#!/bin/sh\nprintf 'ffmpeg version ${version}\\n'\n`,
			{ mode: 0o700 },
		);
		mocks.withSpooledFileQcObject.mockImplementation(
			async (source, _opts, use) =>
				use({
					path: source.key,
					directory: scratchRoot,
					sha256: "a".repeat(64),
					bytes: 25,
				}),
		);
		mocks.scanFileQcSignals.mockResolvedValue({
			analysis: null,
			timeline: null,
		});
		mocks.evaluateFileQcSignals.mockResolvedValue({
			findings: [],
			verdict: "PASS",
		});
	}
	const worker = createFileQcWorker({
		prisma: {} as AppPrismaClient,
		resolveCredential: async () => {
			throw new FileQcMediaError("FILE_QC_SOURCE_CHANGED");
		},
		allowNewWork: async () => true,
		qualityWork: { run: vi.fn() },
		scratchRoot,
		evidenceRoot: scratchRoot,
		ffmpegPath,
		ffprobePath: "unused",
		mediaInfoPath: "unused",
		...scan,
	});
	return {
		claimed,
		async tick(org = tenantA) {
			organizationId = org;
			await worker.tick();
		},
		setAvailable(bytes: bigint) {
			availableBytes = bytes;
		},
		setTime(millis: number) {
			now = new Date(millis);
		},
	};
}

afterEach(async () => {
	vi.resetAllMocks();
	await Promise.all(
		ownedRoots
			.splice(0)
			.map((path) => rm(path, { force: true, recursive: true })),
	);
});

it("reaches a smaller ninth job on the next sweep while all eight older jobs still await capacity", async () => {
	const older = Array.from({ length: 8 }, (_, i) => file(tenantA, i + 1, 80));
	const smaller = file(tenantA, 9, 25);
	const f = await fixture([...older, smaller]);
	await f.tick();
	expect(mocks.claimFileQcJob.mock.calls.map(([, { id }]) => id)).toEqual(
		older.map(({ id }) => id),
	);
	expect(f.claimed).toEqual([]);
	await f.tick();
	expect(f.claimed).toEqual([smaller.id]);
	expect(mocks.claimFileQcJob).toHaveBeenCalledTimes(9);
});

it("keeps tenant cursors independent and reconsiders older jobs after reaching the pass boundary", async () => {
	const older = Array.from({ length: 8 }, (_, i) => file(tenantA, i + 1, 80));
	const last = file(tenantA, 9, 25);
	const otherTenant = file(tenantB, 10, 25);
	const candidates = [...older, last, otherTenant];
	const f = await fixture(candidates);
	await f.tick(tenantA);
	await f.tick(tenantB);
	expect(f.claimed).toEqual([otherTenant.id]);
	candidates.push(file(tenantA, 11, 25, 300));
	f.setTime(400);
	await f.tick(tenantA);
	expect(f.claimed).toEqual([otherTenant.id, last.id]);
	f.setAvailable(90n);
	await f.tick(tenantA);
	expect(f.claimed).toEqual([otherTenant.id, last.id, older[0]?.id]);
});

it("defers a 4K capacity refusal and reaches smaller jobs in both organization sweeps", async () => {
	const first = file(tenantA, 1, 25);
	const next = file(tenantA, 2, 25);
	const other = file(tenantB, 3, 25);
	const GiB = 1024 ** 3;
	let availableBytes = GiB;
	const readResources = () => ({
		cpuCapacity: 4,
		memoryLimitBytes: 4 * GiB,
		reserveBytes: 0,
		budgetBytes: availableBytes,
	});
	const { qualityWork, sleep } = sharedQualityFixture(readResources);
	const f = await fixture([first, next, other], {
		qualityWork,
		resolveCredential: async () => ({
			provider: "AWS_S3",
			config: {},
			secret: {},
		}),
	});
	mocks.inspectFileQcStructure.mockImplementation(async (id) => ({
		video: [
			id === first.id
				? { width: 3840, height: 2160 }
				: { width: 1920, height: 1080 },
		],
		audio: [],
		tools: {},
	}));
	const sweep = createTenantDispatcher({
		organization: { findMany: async () => [{ id: tenantA }, { id: tenantB }] },
	});
	const tick = () => sweep(() => f.tick(requireOrganizationId()));

	await tick();
	expect(mocks.failFileQcJob).toHaveBeenCalledExactlyOnceWith(
		expect.anything(),
		{ id: first.id, leaseToken },
		expect.objectContaining({
			error: "FILE_QC_RESOURCE_HEADROOM_UNAVAILABLE",
			waitForScanCapacity: true,
		}),
	);
	expect(mocks.renewFileQcLease).toHaveBeenCalledWith(
		expect.anything(),
		{ id: first.id, leaseToken },
		expect.objectContaining({
			status: "PROBING",
			currentStage: FILE_QC_WAITING_FOR_SCAN_CAPACITY,
		}),
	);
	expect(
		mocks.scanFileQcSignals.mock.calls.map(([{ inputPath }]) => inputPath),
	).toEqual([other.id]);
	expect(mocks.scanFileQcSignals.mock.calls[0]?.[0].ffmpegVersion).toBe(
		"fixture",
	);

	await tick();
	expect(
		mocks.scanFileQcSignals.mock.calls.map(([{ inputPath }]) => inputPath),
	).toEqual([other.id, next.id]);
	expect(mocks.failFileQcJob).toHaveBeenCalledTimes(1);

	availableBytes = 2 * GiB;
	await tick();
	expect(
		mocks.scanFileQcSignals.mock.calls.map(([{ inputPath }]) => inputPath),
	).toEqual([other.id, next.id, first.id]);
	expect(mocks.finalizeFileQcJob).toHaveBeenCalledTimes(3);
	expect(sleep).not.toHaveBeenCalled();
});

it.each([
	"FULL",
	"FAST_STRUCTURAL",
] as const)("defers %s structural probes and releases any spool before the next tenant", async (mode) => {
	const first = file(tenantA, 1, 25, 100, mode);
	const other = file(tenantB, 2, 25, 100, mode);
	const bytes = Buffer.alloc(first.size);
	const MiB = 1024 ** 2;
	let capacityRestored = false;
	const { qualityWork, sleep } = sharedQualityFixture(() => ({
		cpuCapacity: 4,
		memoryLimitBytes: 2048 * MiB,
		reserveBytes: 0,
		budgetBytes:
			!capacityRestored && requireOrganizationId() === tenantA
				? 256 * MiB
				: 1024 * MiB,
	}));
	const f = await fixture([first, other], {
		qualityWork,
		resolveCredential: async () => ({
			provider: "AWS_S3",
			config: {},
			secret: {},
		}),
	});
	const probe = {
		video: [],
		audio: [],
		tools: { mediaInfoAvailable: true },
	};
	mocks.inspectFileQcStructure.mockResolvedValue(probe);
	mocks.readFileQcRangePreflight.mockResolvedValue({
		scope: "STRUCTURAL",
		structure: probe,
		bytesTransferred: 3,
		requests: 1,
		tools: {},
	});
	const { withSpooledFileQcObject } =
		await vi.importActual<typeof import("./media-job")>("./media-job");
	const spools = new Map<string, string>();
	mocks.withSpooledFileQcObject.mockImplementation((source, options, use) =>
		withSpooledFileQcObject(
			source,
			{
				...options,
				createBrowser: () => ({
					listBuckets: async () => [],
					listObjects: async () => ({ objects: [], prefixes: [] }),
					headObject: async () => ({
						size: bytes.length,
						versionId: "fixture",
					}),
					getObject: async () => Readable.from([bytes]),
				}),
			},
			async (spool) => {
				if (source.key === other.id) {
					const blocked = spools.get(first.id);
					if (!blocked)
						throw new Error("Missing staged source for the blocked probe");
					await expect(stat(blocked)).rejects.toMatchObject({ code: "ENOENT" });
				}
				expect(await readFile(spool.path)).toEqual(bytes);
				spools.set(source.key, spool.directory);
				return use(spool);
			},
		),
	);
	const sweep = createTenantDispatcher({
		organization: { findMany: async () => [{ id: tenantA }, { id: tenantB }] },
	});
	const tick = () => sweep(() => f.tick(requireOrganizationId()));
	const runProbe =
		mode === "FULL"
			? mocks.inspectFileQcStructure
			: mocks.readFileQcRangePreflight;
	const finalize =
		mode === "FULL"
			? mocks.finalizeFileQcJob
			: mocks.finalizeFastStructuralFileQcJob;
	await tick();
	expect(sleep).not.toHaveBeenCalled();
	expect(mocks.failFileQcJob).toHaveBeenCalledExactlyOnceWith(
		expect.anything(),
		{ id: first.id, leaseToken },
		{
			error: "FILE_QC_RESOURCE_HEADROOM_UNAVAILABLE",
			retry: true,
			waitForScanCapacity: true,
			waitForScratch: false,
		},
	);
	expect(runProbe).toHaveBeenCalledOnce();
	expect(finalize).toHaveBeenCalledExactlyOnceWith(
		expect.anything(),
		{ id: other.id, leaseToken },
		expect.anything(),
	);
	expect(spools.size).toBe(mode === "FULL" ? 2 : 0);
	for (const spool of spools.values())
		await expect(stat(spool)).rejects.toMatchObject({ code: "ENOENT" });

	capacityRestored = true;
	// Cancel or replacement of the DB lease after the reservation is granted.
	mocks.renewFileQcLease.mockImplementation(
		async (_client, owner, stage) =>
			owner.id !== first.id ||
			stage.currentStage === FILE_QC_WAITING_FOR_SCAN_CAPACITY,
	);
	await tick();
	expect(runProbe).toHaveBeenCalledOnce();
	expect(finalize).toHaveBeenCalledOnce();
	expect(mocks.failFileQcJob).toHaveBeenLastCalledWith(
		expect.anything(),
		{ id: first.id, leaseToken },
		expect.objectContaining({ retry: true, waitForScanCapacity: false }),
	);
	for (const spool of spools.values())
		await expect(stat(spool)).rejects.toMatchObject({ code: "ENOENT" });
});

it.each([
	{ profile: "STANDARD_FULL_GUARD", canRecommend: true },
	{ profile: "STRICT_DUAL_FULL", canRecommend: false },
] as const)("retains measured loudness and suggests only executable remediation for $profile", async ({
	profile,
	canRecommend,
}) => {
	const source = file(tenantA, 1, 25, 100, "FULL", profile);
	const f = await fixture([source], {
		qualityWork: {
			async run(_bytes, signal, work) {
				return work(signal, async () => signal.throwIfAborted());
			},
		},
		resolveCredential: async () => ({
			provider: "AWS_S3",
			config: {},
			secret: {},
		}),
	});
	const { normalizeFileQcStructure } =
		await vi.importActual<typeof import("./structure")>("./structure");
	const { evaluateFileQcSignals } =
		await vi.importActual<typeof import("./evaluate-signals")>(
			"./evaluate-signals",
		);
	mocks.inspectFileQcStructure.mockResolvedValue(
		normalizeFileQcStructure(
			{
				format: { format_name: "mov", duration: "12" },
				streams: [
					{
						index: 0,
						id: "1",
						codec_type: "audio",
						codec_name: "pcm_s24le",
						channels: 1,
						sample_rate: "48000",
					},
				],
			},
			{ media: { track: [{ "@type": "Audio", ID: "1", Format: "PCM" }] } },
		),
	);
	const parser = createFileQcParser({
		audioTracks: [{ stream: 0, isDolbyE: false }],
		videoTracks: [],
		durationMs: 12_000,
	});
	parser.writeStderr(
		"[ebur128@a0 @ 0x1] [info] Summary:\n  Integrated loudness:\n    I: -33.0 LUFS\n",
	);
	parser.writeProgress("out_time_us=12000000\nprogress=end\n");
	mocks.scanFileQcSignals.mockResolvedValue({
		analysis: parser.finish(),
		timeline: null,
	});
	mocks.evaluateFileQcSignals.mockImplementation(evaluateFileQcSignals);

	await f.tick();
	expect(mocks.finalizeFileQcJob).toHaveBeenCalledExactlyOnceWith(
		expect.anything(),
		{ id: source.id, leaseToken },
		expect.objectContaining({
			verdict: "PASS_WITH_WARNINGS",
			findings: expect.arrayContaining([
				expect.objectContaining({
					ruleId: "AUDIO_LOUDNESS_TARGET",
					severity: "WARN",
					measured: expect.objectContaining({ integratedCentiLufs: -3300 }),
				}),
			]),
			recommendedActions: canRecommend
				? [
						expect.objectContaining({
							recipe: expect.objectContaining({
								kind: "LOUDNESS_2PASS_NORMALIZE",
								audioStreamIndex: 0,
							}),
						}),
					]
				: undefined,
		}),
	);
	const assertAdmission = () =>
		assertRemediationOutputProfileSupported(source.profileSnapshot);
	if (canRecommend) expect(assertAdmission).not.toThrow();
	else expect(assertAdmission).toThrow(FileQcInvalidRequest);
});

it("keeps a range-only inspection runnable even when the scratch volume is unavailable", async () => {
	const older = Array.from({ length: 8 }, (_, i) => file(tenantA, i + 1, 80));
	const fast = file(tenantA, 9, 1000, 100, "FAST_STRUCTURAL");
	const f = await fixture([...older, fast]);
	mocks.readFileQcScratchBudget.mockRejectedValue(new Error("scratch offline"));
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		await f.tick();
		expect(mocks.claimFileQcJob).not.toHaveBeenCalled();
		await f.tick();
		expect(f.claimed).toEqual([fast.id]);
		expect(mocks.readFileQcScratchBudget).toHaveBeenCalledOnce();
		expect(mocks.claimFileQcJob).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ id: fast.id, scratchBudget: undefined }),
		);
		expect(warn).toHaveBeenCalledOnce();
	} finally {
		warn.mockRestore();
	}
});
