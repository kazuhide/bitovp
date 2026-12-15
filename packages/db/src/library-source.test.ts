import { librarySnapshotSchema } from "@bitovp/core";
import { describe, expect, it, vi } from "vitest";
import planFixture from "../../core/src/plan/__fixtures__/ai-scene-analysis-passthrough-test.plan.json";
import type { AppPrismaClient } from "./client";
import {
	LibrarySourceError,
	requestLibrarySource,
	retainLibraryInputsBeforeJobDeletion,
} from "./library-source";

function setup(overrides = {}) {
	const job = {
		id: "00000000-0000-4000-8000-000000000001",
		organizationId: "00000000-0000-4000-8000-000000000010",
		name: "Durable asset",
		status: "FINISHED",
		plan: planFixture,
		bitmovinEncodingId: "00000000-0000-4000-8000-000000000002",
		bitmovinAccountId: "00000000-0000-4000-8000-000000000003",
		qcVerdict: { pass: true },
		qcOverriddenAt: null,
		libraryCaptureSuppressed: false,
		...overrides,
	};
	let stored: unknown = null;
	let content: unknown = null;
	let initialRevision: { id: string; sourceId: string } | null = null;
	const tx = {
		$queryRaw: vi.fn(async () => [{ id: job.id }]),
		encodingJob: {
			findUnique: vi.fn(async () => job),
			update: vi.fn(async ({ data }) => Object.assign(job, data)),
		},
		credential: { findMany: vi.fn(async () => []) },
		vmafJob: {
			findMany: vi.fn(async () => [
				{
					id: "measurement",
					model: "vmaf_v0.6.1",
					results: [{ pooled: { mean: 90 } }],
				},
			]),
		},
		librarySource: {
			findUnique: vi.fn(async () => stored),
			update: vi.fn(async ({ data }) => {
				stored = { ...(stored as Record<string, unknown>), ...data };
				return stored;
			}),
			create: vi.fn(async ({ data }) => {
				stored = { id: "source", ...data };
				return stored;
			}),
		},
		content: {
			findUnique: vi.fn(async () => content),
			create: vi.fn(async ({ data }) => {
				content = { id: "content", ...data };
				return content;
			}),
		},
		contentRevision: {
			findFirst: vi.fn(async ({ where }) =>
				initialRevision?.sourceId === where.sourceId ? initialRevision : null,
			),
			create: vi.fn(async ({ data }) => {
				initialRevision = { ...data, id: "revision" };
				return initialRevision;
			}),
		},
		vodClipOperation: {
			updateMany: vi.fn(async (_input: unknown) => ({ count: 1 })),
		},
	};
	const prisma = {
		$transaction: async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx),
	} as unknown as AppPrismaClient;
	return { job, tx, prisma };
}

it.each([
	"VOD_HIGH_QUALITY",
	"VOD_HIGH_SPEED",
])("retains the %s job's HDR input roles even when deletion runs before the capture sweep", async (presetConfiguration) => {
	const plan = {
		...planFixture,
		renditions: planFixture.renditions.map((row) =>
			row.codec === "H264" ? { ...row, presetConfiguration } : row,
		),
		hdr10PlusStreams: [
			{
				key: "hdr",
				inputKey: "main",
				videoInputPath: "picture.mxf",
				metadataInputPath: "metadata.json",
			},
		],
	};
	const { job, prisma, tx } = setup({ plan });
	const source = await requestLibrarySource(prisma, job.id);
	const complete = librarySnapshotSchema.parse(source.snapshot);
	const old = {
		...complete,
		inputs: complete.inputs.filter((i) => !i.hdr10Plus),
	};
	const row = {
		id: source.id,
		jobId: job.id,
		sourceKey: source.sourceKey,
		bitmovinEncodingId: job.bitmovinEncodingId,
		plan,
		snapshot: old,
	};
	tx.$queryRaw.mockResolvedValueOnce([row]);
	await retainLibraryInputsBeforeJobDeletion(
		tx as unknown as Parameters<typeof retainLibraryInputsBeforeJobDeletion>[0],
		job.id,
	);
	expect(tx.librarySource.update).toHaveBeenCalledWith({
		where: { id: source.id },
		data: { snapshot: complete },
	});
});

it("retains literal names with their storage provenance at capture and redacts unverified network locators", async () => {
	const [ingest] = planFixture.ingest;
	if (!ingest) throw new Error("Missing fixture ingest");
	const objectPath = "reels/take.mxf?auth=review";
	const jobCredential = "00000000-0000-4000-8000-000000000004";
	const plan = {
		...planFixture,
		ingest: [
			{ ...ingest, inputPath: objectPath },
			{
				...ingest,
				key: "net",
				inputKey: "akamai",
				inputPath: "edits/take?version=2.mxf",
			},
			{
				...ingest,
				key: "remote",
				inputKey: "remote",
				inputPath: "reels/take.mxf?ticket=PRIVATE_CAPTURE",
			},
		],
		inputs: [
			...planFixture.inputs,
			{
				kind: "AKAMAI_NETSTORAGE",
				key: "akamai",
				name: "NetStorage",
				credentialId: jobCredential,
			},
			{ kind: "HTTPS", key: "remote", name: "Network", host: "media.example" },
		],
	};
	const { job, prisma } = setup({ plan });
	const result = await requestLibrarySource(prisma, job.id);
	expect(result.snapshot).toHaveProperty("inputs", [
		{ name: "Test S3 Input", path: objectPath, pathKind: "OBJECT_KEY" },
		{
			name: "NetStorage",
			path: "edits/take?version=2.mxf",
			pathKind: "OBJECT_KEY",
		},
		{ name: "Network", path: "", pathKind: "HTTPS_PATH" },
	]);
	expect(JSON.stringify(result)).not.toContain("PRIVATE_CAPTURE");
});
function qcOnlyPlan() {
	const destination = planFixture.muxings[0]?.destination;
	if (!destination) throw new Error("Fixture destination missing");
	return {
		...planFixture,
		aiSceneAnalysis: undefined,
		qc: { vmaf: true, only: true },
		muxings: [
			{
				key: "segmented",
				kind: "FMP4",
				streamKey: "v180",
				segmentLength: 2,
				initSegmentName: "init.mp4",
				destination,
			},
		],
	};
}

describe("requestLibrarySource", () => {
	it("attaches the encoding's standalone operations to revision one even with inline AISA off", async () => {
		const { job, tx, prisma } = setup({
			plan: { ...planFixture, aiSceneAnalysis: undefined },
		});
		await requestLibrarySource(prisma, job.id);
		await requestLibrarySource(prisma, job.id);

		expect(tx.contentRevision.create).toHaveBeenCalledOnce();
		expect(tx.contentRevision.findFirst).toHaveBeenCalledWith({
			where: { contentId: "content", sourceId: "source", revision: 1 },
			select: { id: true },
		});
		expect(tx.vodClipOperation.updateMany).toHaveBeenCalledTimes(2);
		for (const [call] of tx.vodClipOperation.updateMany.mock.calls) {
			expect(call).toEqual({
				where: {
					organizationId: job.organizationId,
					encodingJobId: job.id,
					contentId: null,
					contentRevisionId: null,
				},
				data: { contentId: "content", contentRevisionId: "revision" },
			});
		}
	});

	it.each([
		false,
		true,
	])("captures both HDR10+ source objects with ordinary audio present=%s", async (audio) => {
		const input = "Test S3 Input";
		const ingest = audio
			? [
					{
						key: "audio",
						inputKey: "main",
						selectionMode: "AUTO",
						inputPath: "audio.wav",
					},
				]
			: [];
		const plan = {
			...planFixture,
			ingest,
			hdr10PlusStreams: [
				{
					key: "hdr",
					inputKey: "main",
					videoInputPath: "picture.mxf",
					metadataInputPath: "scene.json",
				},
			],
			renditions: [
				{
					key: "v180",
					ingestKey: "hdr",
					codec: "H265",
					bitrate: 1000000,
					height: 180,
				},
			],
		};
		const { job, tx, prisma } = setup({ plan });
		const source = await requestLibrarySource(prisma, job.id);
		const ordinary = audio
			? [{ name: input, path: "audio.wav", pathKind: "OBJECT_KEY" }]
			: [];
		const expected = [
			...ordinary,
			{
				name: input,
				path: "picture.mxf",
				hdr10Plus: { streamKey: "hdr", inputKey: "main", role: "VIDEO" },
			},
			{
				name: input,
				path: "scene.json",
				hdr10Plus: { streamKey: "hdr", inputKey: "main", role: "METADATA" },
			},
		];
		expect(source.snapshot).toHaveProperty("inputs", expected);

		// The previous capture retained only ordinary inputs. Repair once after its active lease ends.
		const snapshot = source.snapshot as Record<string, unknown>;
		snapshot.inputs = [...ordinary];
		source.state = "RUNNING";
		await requestLibrarySource(prisma, job.id);
		expect(tx.librarySource.update).not.toHaveBeenCalled();
		source.state = "READY";
		const repaired = await requestLibrarySource(prisma, job.id);
		expect(repaired.snapshot).toHaveProperty("inputs", expected);
		await requestLibrarySource(prisma, job.id);
		expect(tx.librarySource.update).toHaveBeenCalledOnce();
		expect(tx.contentRevision.create).toHaveBeenCalledOnce();
	});
	it.each([
		"READY",
		"ERROR",
	])("fills empty same-plan QC snapshots once while preserving %s state and editorial revisions", async (state) => {
		const { job, tx, prisma } = setup({ plan: qcOnlyPlan() });
		const source = await requestLibrarySource(prisma, job.id);
		const snapshot = source.snapshot as Record<string, unknown>;
		snapshot.fileOutputs = [];
		snapshot.playbackLinks = [];
		source.state = state;
		source.attempts = 3;
		source.error = "Preserved analysis state";
		tx.content.findUnique.mockResolvedValue({
			id: "edited-content",
			title: "Edited title",
			archived: true,
		});
		const upgraded = await requestLibrarySource(prisma, job.id);
		expect(upgraded).toMatchObject({
			id: source.id,
			state,
			attempts: 3,
			error: "Preserved analysis state",
			snapshot: {
				fileOutputs: [
					expect.objectContaining({
						key: "qc-mp4:v180",
						path: expect.stringContaining("/qc/v180.mp4"),
					}),
				],
				playbackLinks: [
					expect.objectContaining({ key: "qc-mp4:v180", kind: "MP4" }),
				],
			},
		});
		await requestLibrarySource(prisma, job.id);
		expect(tx.librarySource.update).toHaveBeenCalledOnce();
		expect(tx.content.create).toHaveBeenCalledOnce();
		expect(tx.contentRevision.create).toHaveBeenCalledOnce();
	});
	it("appends missing QC coordinates without replacing historical file identities", async () => {
		const { job, tx, prisma } = setup({ plan: qcOnlyPlan() });
		const source = await requestLibrarySource(prisma, job.id);
		const historical = {
			key: "mp4:legacy",
			kind: "MP4",
			credentialId: "00000000-0000-4000-8000-000000000002",
			bucket: "archive-output",
			path: "archived/copy.mp4",
		};
		(source.snapshot as Record<string, unknown>).fileOutputs = [historical];
		const upgraded = await requestLibrarySource(prisma, job.id);
		expect(upgraded.snapshot).toHaveProperty("fileOutputs", [
			historical,
			expect.objectContaining({ key: "qc-mp4:v180" }),
		]);
		await requestLibrarySource(prisma, job.id);
		expect(tx.librarySource.update).toHaveBeenCalledOnce();
	});
	it("does not bind a new QC link to a conflicting historical storage identity", async () => {
		const { job, tx, prisma } = setup({ plan: qcOnlyPlan() });
		const source = await requestLibrarySource(prisma, job.id);
		const historical = {
			key: "qc-mp4:v180",
			kind: "MP4",
			credentialId: "00000000-0000-4000-8000-000000000002",
			bucket: "archive-output",
			path: "archived/original.mp4",
		};
		const snapshot = source.snapshot as Record<string, unknown>;
		snapshot.fileOutputs = [historical];
		snapshot.playbackLinks = [];
		const retained = await requestLibrarySource(prisma, job.id);
		expect(retained.snapshot).toMatchObject({
			fileOutputs: [historical],
			playbackLinks: [],
		});
		expect(tx.librarySource.update).not.toHaveBeenCalled();
	});

	it.each([
		"RUNNING",
		"mismatched-plan",
	])("does not backfill an empty QC snapshot with unsafe identity: %s", async (condition) => {
		const { job, tx, prisma } = setup({ plan: qcOnlyPlan() });
		const source = await requestLibrarySource(prisma, job.id);
		const snapshot = source.snapshot as Record<string, unknown>;
		snapshot.fileOutputs = [];
		snapshot.playbackLinks = [];
		if (condition === "RUNNING") source.state = "RUNNING";
		else snapshot.planHash = "another-plan";
		await requestLibrarySource(prisma, job.id);
		expect(tx.librarySource.update).not.toHaveBeenCalled();
	});

	it("fills empty WebM snapshot links and coordinates once without relabeling them MP4", async () => {
		const raw = qcOnlyPlan();
		const plan = {
			...raw,
			renditions: [
				{
					key: "v180",
					codec: "VP9",
					mode: "STANDARD",
					ingestKey: "video",
					width: 640,
					height: 360,
					bitrate: 350000,
					rate: 24,
				},
			],
		};
		const { job, tx, prisma } = setup({ plan });
		const source = await requestLibrarySource(prisma, job.id);
		const snapshot = source.snapshot as Record<string, unknown>;
		snapshot.fileOutputs = [];
		snapshot.playbackLinks = [];
		const upgraded = await requestLibrarySource(prisma, job.id);
		expect(upgraded.snapshot).toMatchObject({
			fileOutputs: [
				expect.objectContaining({
					key: "qc-webm:v180",
					kind: "WEBM",
					path: expect.stringContaining("/qc/v180.webm"),
				}),
			],
			playbackLinks: [
				expect.objectContaining({ key: "qc-webm:v180", kind: "WEBM" }),
			],
		});
		await requestLibrarySource(prisma, job.id);
		expect(tx.librarySource.update).toHaveBeenCalledOnce();
		expect(tx.contentRevision.create).toHaveBeenCalledOnce();
	});
	it("does not reinterpret the stored container kind for a matching file key and path", async () => {
		const raw = qcOnlyPlan();
		const plan = {
			...raw,
			renditions: [
				{
					key: "v180",
					codec: "VP9",
					mode: "STANDARD",
					ingestKey: "video",
					width: 640,
					height: 360,
					bitrate: 350000,
					rate: 24,
				},
			],
		};
		const { job, tx, prisma } = setup({ plan });
		const source = await requestLibrarySource(prisma, job.id);
		const snapshot = source.snapshot as Record<string, unknown>;
		const files = snapshot.fileOutputs as Record<string, unknown>[];
		const historical = { ...files[0], kind: "MP4" };
		snapshot.fileOutputs = [historical];
		snapshot.playbackLinks = [];
		const retained = await requestLibrarySource(prisma, job.id);
		expect(retained.snapshot).toMatchObject({
			fileOutputs: [historical],
			playbackLinks: [],
		});
		expect(tx.librarySource.update).not.toHaveBeenCalled();
	});

	it("upgrades file coordinates once even when the MP4 link is already captured", async () => {
		const { job, tx, prisma } = setup();
		const source = await requestLibrarySource(prisma, job.id);
		delete (source.snapshot as Record<string, unknown>).fileOutputs;
		const upgraded = await requestLibrarySource(prisma, job.id);
		expect(upgraded.snapshot).toHaveProperty("fileOutputs", [
			expect.objectContaining({
				key: "mp4:v180",
				credentialId: planFixture.outputs[0]?.credentialId,
				bucket: "sample-output-bucket",
			}),
		]);
		await requestLibrarySource(prisma, job.id);
		expect(tx.librarySource.update).toHaveBeenCalledOnce();
	});
	it("persists MP4 playback independently of the original job", async () => {
		const { job, prisma } = setup();
		const source = await requestLibrarySource(prisma, job.id);
		expect(source.snapshot).toHaveProperty("playbackLinks", [
			expect.objectContaining({
				key: "mp4:v180",
				kind: "MP4",
				path: expect.stringContaining("180p.mp4"),
			}),
		]);
	});
	it("appends missing MP4 links once while preserving historical links and analysis state", async () => {
		const { job, tx, prisma } = setup();
		const source = await requestLibrarySource(prisma, job.id);
		const historical = {
			key: "hls",
			kind: "HLS",
			label: "Historical HLS",
			url: "https://old.example.test/index.m3u8",
			path: "index.m3u8",
			via: "derived",
		};
		(source.snapshot as Record<string, unknown>).playbackLinks = [historical];
		source.state = "ERROR";
		const upgraded = await requestLibrarySource(prisma, job.id);
		expect(upgraded).toMatchObject({
			state: "ERROR",
			snapshot: {
				playbackLinks: [historical, expect.objectContaining({ kind: "MP4" })],
			},
		});
		await requestLibrarySource(prisma, job.id);
		expect(tx.librarySource.update).toHaveBeenCalledOnce();
		expect(tx.content.create).toHaveBeenCalledOnce();
	});
	it("versions the locked job after automatic capture so a waiting Serializable reset cannot miss the new source", async () => {
		const { job, tx, prisma } = setup();
		await requestLibrarySource(prisma, job.id);
		expect(tx.encodingJob.update).toHaveBeenCalledWith({
			where: { id: job.id },
			data: { libraryCaptureSuppressed: false },
		});
		expect(tx.encodingJob.update.mock.invocationCallOrder[0]).toBeGreaterThan(
			tx.contentRevision.create.mock.invocationCallOrder[0] ?? 0,
		);
	});
	it.each([
		"RUNNING",
		"mismatched-plan",
	])("does not enrich an unsafe legacy capture: %s", async (condition) => {
		const { job, tx, prisma } = setup();
		const source = await requestLibrarySource(prisma, job.id);
		const snapshot = source.snapshot as Record<string, unknown>;
		snapshot.playbackLinks = [];
		if (condition === "RUNNING") source.state = "RUNNING";
		else snapshot.planHash = "another-plan";
		await requestLibrarySource(prisma, job.id);
		expect(tx.librarySource.update).not.toHaveBeenCalled();
	});
	it("does not clear suppression when explicit registration fails after creating the source", async () => {
		const { job, tx, prisma } = setup({ libraryCaptureSuppressed: true });
		tx.contentRevision.create.mockRejectedValueOnce(
			new Error("registration failed"),
		);
		await expect(
			requestLibrarySource(prisma, job.id, { explicit: true }),
		).rejects.toThrow("registration failed");
		expect(tx.encodingJob.update).not.toHaveBeenCalled();
		expect(job.libraryCaptureSuppressed).toBe(true);
	});
	it("rejects a stale automatic capture after reset suppresses the locked job", async () => {
		const { job, tx, prisma } = setup();
		// The sweep selected an eligible job before reset; the locked read is newer.
		tx.$queryRaw.mockImplementationOnce(async () => {
			job.libraryCaptureSuppressed = true;
			return [{ id: job.id }];
		});
		await expect(requestLibrarySource(prisma, job.id)).rejects.toMatchObject({
			status: 409,
			publicMessage: expect.stringContaining("automatic library capture"),
		});
		expect(tx.librarySource.create).not.toHaveBeenCalled();
		expect(tx.content.create).not.toHaveBeenCalled();
		expect(tx.encodingJob.update).not.toHaveBeenCalled();
	});
	it("explicit recapture clears suppression in the same transaction and restores automatic capture", async () => {
		const { job, tx, prisma } = setup({ libraryCaptureSuppressed: true });
		const source = await requestLibrarySource(prisma, job.id, {
			explicit: true,
		});
		expect(tx.encodingJob.update).toHaveBeenCalledWith({
			where: { id: job.id },
			data: { libraryCaptureSuppressed: false },
		});
		expect(tx.encodingJob.update.mock.invocationCallOrder[0]).toBeGreaterThan(
			tx.contentRevision.create.mock.invocationCallOrder[0] ?? 0,
		);
		expect(await requestLibrarySource(prisma, job.id)).toEqual(source);
		expect(tx.librarySource.create).toHaveBeenCalledOnce();
	});
	it("invalid explicit recapture leaves suppression intact", async () => {
		const { job, tx, prisma } = setup({
			libraryCaptureSuppressed: true,
			status: "RUNNING",
		});
		await expect(
			requestLibrarySource(prisma, job.id, { explicit: true }),
		).rejects.toBeInstanceOf(LibrarySourceError);
		expect(tx.encodingJob.update).not.toHaveBeenCalled();
		expect(job.libraryCaptureSuppressed).toBe(true);
	});
	it("locks job before snapshot and persists independent QC/input/source identity without the plan", async () => {
		const { job, tx, prisma } = setup();
		const source = await requestLibrarySource(prisma, job.id);
		expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
			tx.encodingJob.findUnique.mock.invocationCallOrder[0] ?? 0,
		);
		expect(source).toMatchObject({
			originalJobId: job.id,
			encodingId: job.bitmovinEncodingId,
			accountId: job.bitmovinAccountId,
			locales: ["ja", "ko", "en"],
			snapshot: {
				identity: "UNVERIFIED",
				qcVerdict: { pass: true },
				inputs: [
					{ name: "Test S3 Input", path: "big_buck_bunny_1080p_h264.mov" },
				],
				qcEvidence: [
					{ id: "measurement", results: [{ pooled: { mean: 90 } }] },
				],
			},
		});
		expect(source.snapshot).not.toHaveProperty("plan");
		expect(source.snapshot).not.toHaveProperty("credentials");
		expect(tx.credential.findMany).toHaveBeenCalledWith(
			expect.objectContaining({
				select: { id: true, provider: true, config: true },
			}),
		);
	});
	it("same source capture is idempotent", async () => {
		const { job, tx, prisma } = setup();
		const first = await requestLibrarySource(prisma, job.id);
		expect(await requestLibrarySource(prisma, job.id)).toEqual(first);
		expect(tx.librarySource.create).toHaveBeenCalledOnce();
		expect(tx.content.create).toHaveBeenCalledOnce();
		expect(tx.contentRevision.create).toHaveBeenCalledOnce();
	});
	it("persists QC scores without internal native score reuse records", async () => {
		const { job, tx, prisma } = setup();
		const measurement = {
			id: "measurement",
			model: "vmaf_v0.6.1",
			results: [
				{
					id: "fresh",
					pooled: { mean: 90 },
					provenance: {
						localExecution: { requestedDecode: "auto" },
						verifiedNativeScore: { receiptSha256: "a".repeat(64) },
					},
				},
				{
					id: "reused",
					pooled: { mean: 91 },
					provenance: {
						localExecution: { reusedVerifiedResult: true },
						reusedNativeScore: { receiptSha256: "b".repeat(64) },
					},
				},
			],
		};
		const before = structuredClone(measurement);
		tx.vmafJob.findMany.mockResolvedValueOnce([measurement]);
		const source = await requestLibrarySource(prisma, job.id);
		expect(source.snapshot).toHaveProperty("qcEvidence", [
			{
				id: measurement.id,
				model: measurement.model,
				results: [
					{
						id: "fresh",
						pooled: { mean: 90 },
						provenance: { localExecution: { requestedDecode: "auto" } },
					},
					{
						id: "reused",
						pooled: { mean: 91 },
						provenance: { localExecution: { reusedVerifiedResult: true } },
					},
				],
			},
		]);
		expect(measurement).toEqual(before);
	});
	it.each([
		{ additional: undefined, expected: ["en"] },
		{ additional: [], expected: ["en"] },
		{ additional: ["ja"], expected: ["ja", "en"] },
		{ additional: ["ja", "en", "ja"], expected: ["ja", "en"] },
		{ additional: ["ja", "de", "fr"], expected: ["ja", "de", "fr", "en"] },
	])("captures default English alongside additional analysis languages: $additional", async ({
		additional,
		expected,
	}) => {
		const { job, prisma } = setup({
			plan: {
				...planFixture,
				aiSceneAnalysis: {
					...planFixture.aiSceneAnalysis,
					outputLanguageCodes: additional,
				},
			},
		});
		const before = JSON.stringify(job.plan);
		const source = await requestLibrarySource(prisma, job.id);
		expect(source.locales).toEqual(expected);
		expect(source.state).toBe("PENDING");
		expect(JSON.stringify(job.plan)).toBe(before);
	});
	it("explicitly queues the missing default English once for a completed legacy capture without overwriting content", async () => {
		const { job, tx, prisma } = setup({
			plan: {
				...planFixture,
				aiSceneAnalysis: {
					...planFixture.aiSceneAnalysis,
					outputLanguageCodes: ["ja"],
				},
			},
		});
		const legacy = await requestLibrarySource(prisma, job.id);
		legacy.locales = ["ja"];
		legacy.state = "READY";
		legacy.attempts = 5;
		const upgraded = await requestLibrarySource(prisma, job.id, {
			explicit: true,
		});
		expect(upgraded).toMatchObject({
			locales: ["ja", "en"],
			state: "PENDING",
			attempts: 0,
			error: null,
		});
		await requestLibrarySource(prisma, job.id, { explicit: true });
		expect(tx.librarySource.update).toHaveBeenCalledOnce();
		expect(tx.content.create).toHaveBeenCalledOnce();
		expect(tx.contentRevision.create).toHaveBeenCalledOnce();
	});
	it.each([
		undefined,
		false,
	])("enriches a completed legacy locator without automatically queueing missing English: explicit=%s", async (explicit) => {
		const { job, tx, prisma } = setup();
		const legacy = await requestLibrarySource(prisma, job.id);
		delete (legacy.snapshot as Record<string, unknown>).analysisOutput;
		legacy.locales = ["ja", "ko"];
		legacy.state = "READY";
		legacy.attempts = 5;
		const upgraded =
			explicit === undefined
				? await requestLibrarySource(prisma, job.id)
				: await requestLibrarySource(prisma, job.id, { explicit });
		expect(upgraded.snapshot).toHaveProperty("analysisOutput");
		expect(upgraded).toMatchObject({
			locales: ["ja", "ko"],
			state: "READY",
			attempts: 5,
		});
		expect(tx.librarySource.update).toHaveBeenCalledOnce();
		const repaired = await requestLibrarySource(prisma, job.id, {
			explicit: true,
		});
		expect(repaired).toMatchObject({
			locales: ["ja", "ko", "en"],
			state: "PENDING",
			attempts: 0,
		});
		expect(tx.content.create).toHaveBeenCalledOnce();
		expect(tx.contentRevision.create).toHaveBeenCalledOnce();
	});
	it("upgrades a failed legacy capture once without overwriting content", async () => {
		const { job, tx, prisma } = setup();
		const legacy = await requestLibrarySource(prisma, job.id);
		delete (legacy.snapshot as Record<string, unknown>).analysisOutput;
		legacy.state = "ERROR";
		legacy.attempts = 5;
		const upgraded = await requestLibrarySource(prisma, job.id);
		expect(upgraded).toMatchObject({ state: "PENDING", attempts: 0 });
		expect(upgraded.snapshot).toHaveProperty("analysisOutput");
		await requestLibrarySource(prisma, job.id);
		expect(tx.librarySource.update).toHaveBeenCalledOnce();
		expect(tx.content.create).toHaveBeenCalledOnce();
	});
	it("registers an asset before analysis arrives and records its configured output", async () => {
		const { job, tx, prisma } = setup();
		const source = await requestLibrarySource(prisma, job.id);
		expect(source.snapshot).toHaveProperty(
			"analysisOutput.filename",
			planFixture.aiSceneAnalysis.assetDescription.filename,
		);
		expect(tx.content.create).toHaveBeenCalledWith({
			data: {
				registrationKey: source.id,
				title: job.name,
				description: "",
				tags: [],
				locale: "ja",
			},
		});
	});
	it("registers finished non-AISA assets without fabricating analysis or QC pass", async () => {
		const { job, tx, prisma } = setup({
			plan: { ...planFixture, aiSceneAnalysis: undefined },
			qcVerdict: null,
		});
		const source = await requestLibrarySource(prisma, job.id);
		expect(source).toMatchObject({
			locales: [],
			state: "READY",
			snapshot: { qcVerdict: null },
		});
		expect(tx.content.create).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({ locale: "und" }),
			}),
		);
	});
	it("never overwrites or unarchives already registered content", async () => {
		const { job, tx, prisma } = setup();
		tx.content.findUnique.mockResolvedValue({
			id: "existing",
			archived: true,
			title: "Edited title",
		});
		await requestLibrarySource(prisma, job.id);
		expect(tx.content.create).not.toHaveBeenCalled();
		expect(tx.contentRevision.create).not.toHaveBeenCalled();
	});
	it.each([
		{ status: "RUNNING" },
		{ status: "AWAITING_QC" },
		{ status: "QC_FAILED" },
		{ plan: {} },
		{ bitmovinEncodingId: null },
		{ bitmovinAccountId: null },
	])("rejects ineligible job %j without saving pending work", async (overrides) => {
		const { job, tx, prisma } = setup(overrides);
		await expect(requestLibrarySource(prisma, job.id)).rejects.toBeInstanceOf(
			LibrarySourceError,
		);
		expect(tx.librarySource.create).not.toHaveBeenCalled();
	});
});
