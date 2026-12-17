import {
	compilePlan,
	type EncodingPlan,
	encodingPlanSchema,
	initStepLog,
	validatePlan,
} from "@bitovp/core";
import type { VodInputTimelinePlacedClip } from "@bitovp/core/vod-input-timeline";
import { buildPlan, DEFAULT_WIZARD_STATE } from "@bitovp/core/wizard";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { watchHeadFixture, watchSourceFixture } from "@/test/watch-source";

const findUnique = vi.fn();
const findPreset = vi.fn();
const findAccounts = vi.fn();
const updateMany = vi.fn();
const update = vi.fn();
const queueAdd = vi.fn();
const lockRule = vi.fn();
const findReceipt = vi.fn();
const findReceipts = vi.fn();
const inspectReceipt = vi.fn();
const headObject = vi.fn();
const outputConflict = vi.hoisted(() => vi.fn());
vi.mock("@bitovp/db", async (original) => ({
	...(await original<typeof import("@bitovp/db")>()),
	watchOutputConflict: outputConflict,
}));
vi.mock("@/lib/server/storage", () => ({
	browserForCredentialId: async () => ({ headObject }),
}));
const transaction = vi.fn(async (run: (tx: unknown) => Promise<unknown>) =>
	run({
		$queryRaw: lockRule,
		watchedObject: { findFirst: findReceipt, findMany: findReceipts },
		encodingJob: { updateMany },
	}),
);

vi.mock("@/lib/server/context", () => ({
	getServerContext: () => ({
		prisma: {
			credential: { findMany: findAccounts },
			watchedObject: { findFirst: inspectReceipt },
			encodingJob: {
				findUnique: async (args: unknown) => {
					const row = await findUnique(args);
					return row && { watchedObjects: [], queueGeneration: 0, ...row };
				},
				updateMany,
				update,
			},
			$transaction: transaction,
			preset: { findFirst: findPreset },
		},
	}),
}));

vi.mock("@/lib/server/queue", () => ({
	getOrchestratorQueue: () => ({ add: queueAdd }),
}));

import { POST } from "./route";

const ID = "00000000-0000-4000-8000-0000000000aa";
const params = { params: Promise.resolve({ id: ID }) };
const req = () => new Request("http://test", { method: "POST" });

function nativeQcPlan(only = false): EncodingPlan {
	return encodingPlanSchema.parse({
		planVersion: 1,
		name: "native HEVCv2 retained failed plan",
		bitmovin: {},
		generation: { timing: "JUST_IN_TIME" },
		inputs: [{ key: "main", kind: "S3", credentialId: ID, bucket: "input" }],
		outputs: [
			{ key: "origin", kind: "S3", credentialId: ID, bucket: "output" },
		],
		ingest: [
			{
				key: "video",
				inputKey: "main",
				inputPath: "bbb.mov",
				selectionMode: "VIDEO_RELATIVE",
				position: 0,
			},
		],
		renditions: [
			{
				key: "v1080",
				codec: "H265",
				ingestKey: "video",
				width: 1920,
				height: 1080,
				bitrate: 2_000_000,
				rate: 24,
				mode: "STANDARD",
			},
		],
		muxings: [
			{
				key: "video",
				kind: "FMP4",
				streamKey: "v1080",
				segmentLength: 4,
				destination: { outputKey: "origin", path: "video/1080/" },
			},
		],
		internal: { hevcV2: { bcfVersion: "v2.325.0-461-g85df7fd6c6" } },
		qc: { vmaf: false, banding: true, only },
	});
}

function independentConcatenationPlan(aligned = false): EncodingPlan {
	const clip = (
		n: number,
		sourceKey: string,
		startMs: number,
		inMs: number,
		outMs: number,
	): VodInputTimelinePlacedClip => ({
		id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
		sourceKey,
		startMs,
		inMs,
		outMs,
	});
	const videoClips = [
		clip(2, "bbb", 0, 10_000, 18_000),
		clip(3, "normalized", 8000, 0, 2000),
		clip(4, "still", 10_000, 0, 2000),
		clip(5, "normalized", 12_000, 4000, 8000),
		clip(6, "bbb", 16_000, 60_000, 68_000),
	];
	return encodingPlanSchema.parse(
		buildPlan({
			...structuredClone(DEFAULT_WIZARD_STATE),
			name: "Retained five-video/three-audio qualification",
			accountId: ID,
			inputFiles: ["bbb", "normalized", "still"].map((key) => ({
				key,
				inputKey: "source",
				kind: "S3",
				credentialId: ID,
				bucket: "input",
				path: `${key}.mp4`,
			})),
			output: {
				...DEFAULT_WIZARD_STATE.output,
				credentialId: ID,
				bucket: "output",
			},
			videos: [{ height: 360, bitrate: 400_000 }],
			audios: [{ bitrate: 96_000, rate: 48_000 }],
			manifests: { hls: false, dash: false },
			inputTimeline: {
				schemaVersion: 2,
				id: ID,
				audioEnabled: true,
				durationMs: 24_000,
				videoClips,
				audioClips: aligned
					? structuredClone(videoClips)
					: [
							clip(7, "bbb", 0, 10_000, 18_000),
							clip(8, "normalized", 8000, 0, 8000),
							clip(9, "bbb", 16_000, 60_000, 68_000),
						],
			},
		}),
	);
}

const failedStart = [
	{
		step: "start",
		kind: "START_ENCODING",
		status: "FAILED",
		payload: {},
		refs: { encodingId: "encoding" },
		error: "provider rejected start",
	},
];

beforeEach(() => {
	vi.clearAllMocks();
	outputConflict.mockResolvedValue(false);
	vi.stubEnv("MASTER_KEY", Buffer.alloc(32, 7).toString("base64"));
	updateMany.mockResolvedValue({ count: 1 });
	queueAdd.mockResolvedValue({});
});

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("POST /api/encoding-jobs/[id]/retry", () => {
	it.each([
		{ createdBy: "worker:watch-sweep", watchSourceDetached: false },
		{ createdBy: "worker:watch", watchSourceDetached: false },
		{ createdBy: null, watchSourceDetached: true },
		{
			createdBy: "legacy-operator",
			watchSourceDetached: true,
			watchedObjects: [{ id: "replaced", watchRuleId: "rule" }],
		},
	])("refuses a Watch job after losing its original receipt ($createdBy)", async (job) => {
		findUnique.mockResolvedValueOnce({
			id: ID,
			status: "ERROR",
			stepLog: [],
			...job,
			queueGeneration: 0,
		});
		const response = await POST(req(), params);
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			details: { code: "WATCH_RECEIPT_MISSING" },
		});
		expect(updateMany).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
		expect(inspectReceipt).not.toHaveBeenCalled();
	});
	it.each([
		"deleted rule",
		"lost link",
		"completed re-arm",
		"active sibling",
		"disabled rule",
		"full rule",
		"same key",
		"measuring same key",
		"different key sharing the output prefix",
		"replaced upload",
		"latest failure",
		"queue unavailable",
	] as const)("checks the current watch upload under its tenant rule lock before claiming a retry (%s)", async (scenario) => {
		const organizationId = "00000000-0000-4000-8000-0000000000bb";
		const watchRuleId = "00000000-0000-4000-8000-0000000000cc";
		const link = { id: "00000000-0000-4000-8000-0000000000dd", watchRuleId };
		findUnique.mockResolvedValueOnce({
			id: ID,
			organizationId,
			watchedObjects: [link],
			status: "ERROR",
			queueGeneration: 2,
			stepLog: [],
		});
		lockRule.mockResolvedValueOnce(
			scenario === "deleted rule"
				? []
				: [
						{
							id: watchRuleId,
							enabled: scenario !== "disabled rule",
							maxConcurrentJobs: scenario === "full rule" ? 1 : 2,
						},
					],
		);
		const source = {
			...watchSourceFixture(),
			id: link.id,
			watchRuleId,
			objectKey: "in/one.mp4",
			contentId: "s3-upload#rearm-1#rearm-2",
			createdAt: new Date(2),
		};
		inspectReceipt.mockResolvedValue(source);
		headObject.mockResolvedValue(
			scenario === "replaced upload"
				? { ...watchHeadFixture(), versionId: "later" }
				: watchHeadFixture(),
		);
		findReceipts.mockImplementation(async ({ select }) =>
			select.objectKey
				? [
						{
							objectKey:
								scenario === "same key" ? source.objectKey : "in/other.mp4",
						},
					]
				: [],
		);
		findReceipt
			.mockReset()
			.mockResolvedValueOnce(scenario === "lost link" ? null : source)
			.mockResolvedValueOnce({
				createdAt: new Date(scenario === "completed re-arm" ? 3 : 2),
			})
			.mockResolvedValueOnce(
				scenario === "active sibling" ? { id: "older" } : null,
			)
			.mockResolvedValueOnce(
				scenario === "measuring same key" ? { id: "measuring" } : null,
			);
		if (scenario === "different key sharing the output prefix")
			outputConflict.mockResolvedValueOnce(true);
		if (scenario === "queue unavailable")
			queueAdd.mockRejectedValueOnce(new Error("queue unavailable"));
		const response = await POST(req(), params);
		const [sql, rule, tenant] = lockRule.mock.calls[0] as [
			TemplateStringsArray,
			string,
			string,
		];
		expect(sql.join("")).toContain("FOR UPDATE");
		expect([rule, tenant]).toEqual([watchRuleId, organizationId]);
		expect(transaction).toHaveBeenCalledWith(expect.any(Function), {
			isolationLevel: "ReadCommitted",
		});
		if (scenario !== "deleted rule" && scenario !== "disabled rule") {
			expect(findReceipt.mock.calls[0]?.[0].where).toEqual({
				...link,
				organizationId,
				encodingJobId: ID,
				state: { in: ["SUBMITTED", "ERROR"] },
			});
		}
		if (scenario !== "latest failure" && scenario !== "queue unavailable") {
			expect(response.status).toBe(409);
			if (scenario === "different key sharing the output prefix") {
				expect(outputConflict).toHaveBeenCalledWith(
					expect.objectContaining({ $queryRaw: lockRule }),
					link.id,
				);
				expect(lockRule).toHaveBeenCalledBefore(outputConflict);
			}
			if (scenario === "measuring same key")
				expect(findReceipt).toHaveBeenLastCalledWith({
					where: {
						watchRuleId,
						objectKey: source.objectKey,
						encodingJob: {
							is: {
								vmafJobs: {
									some: { mode: "VOD", status: { in: ["PENDING", "RUNNING"] } },
								},
							},
						},
					},
					select: { id: true },
				});
			const conflicts: Record<string, string> = {
				"disabled rule": "WATCH_RULE_DISABLED",
				"full rule": "WATCH_RULE_CAPACITY",
				"same key": "WATCH_OBJECT_BUSY",
				"measuring same key": "WATCH_OBJECT_BUSY",
				"replaced upload": "WATCH_SOURCE_CHANGED",
			};
			expect(await response.json()).toMatchObject({
				details: { code: conflicts[scenario] ?? "WATCH_UPLOAD_CHANGED" },
			});
			expect(updateMany).not.toHaveBeenCalled();
			expect(queueAdd).not.toHaveBeenCalled();
			return;
		}
		if (scenario === "queue unavailable") {
			expect(response.status).toBe(500);
			expect(updateMany.mock.calls[1]?.[0]).toMatchObject({
				where: {
					id: ID,
					status: "QUEUED",
					queueGeneration: 3,
					watchHandoff: "RETRY",
					attemptClaimedAt: null,
				},
				data: { watchHandoff: null, status: "ERROR" },
			});
		} else {
			expect(response.status).toBe(200);
		}
		expect(outputConflict).toHaveBeenCalledBefore(updateMany);
		expect(findReceipts).toHaveBeenCalledWith({
			where: {
				watchRuleId,
				state: { in: ["SUBMITTED", "ERROR"] },
				OR: [
					{ state: "SUBMITTED", encodingJobId: null },
					{
						encodingJob: {
							is: { status: { in: ["QUEUED", "RUNNING", "AWAITING_QC"] } },
						},
					},
				],
			},
			select: { objectKey: true },
			take: 2,
		});
		expect(findReceipt.mock.calls[1]?.[0].where).toEqual({
			watchRuleId,
			objectKey: source.objectKey,
			contentId: { startsWith: "s3-upload#rearm-" },
		});
		expect(updateMany.mock.calls[0]?.[0].where).toMatchObject({
			id: ID,
			queueGeneration: 2,
			watchHandoff: null,
			watchSourceDetached: false,
			attemptClaimedAt: null,
			watchedObjects: { some: { id: link.id } },
		});
		expect(updateMany.mock.calls[0]?.[0].data).toMatchObject({
			watchHandoff: "RETRY",
			watchContinuationId: null,
			queueGeneration: { increment: 1 },
		});
		expect(queueAdd).toHaveBeenCalledWith(
			"orchestrate",
			{ encodingJobId: ID, queueGeneration: 3 },
			expect.objectContaining({ jobId: `${ID}-watch-3` }),
		);
		expect(queueAdd).toHaveBeenCalledTimes(1);
	});

	it.each([
		"S3",
		"GCS",
		"malformed plan",
		"missing plan",
	] as const)("stops a delivery overwriting a retained QC mirror before retry (%s)", async (mode) => {
		const plan = nativeQcPlan();
		delete plan.internal;
		if (mode === "GCS")
			plan.outputs = [
				{
					key: "origin",
					kind: "GCS",
					name: "GCS",
					bucket: "media",
					credentialId: ID,
				},
			];
		const parsed = encodingPlanSchema.parse({
			...plan,
			muxings: [
				{
					key: "file",
					kind: "MP4",
					streamKey: "v1080",
					filename: "v1080.mp4",
					destination: { outputKey: "origin", path: "media/qc" },
				},
			],
			qc: { ...plan.qc, mirrorPath: "media" },
		});
		const stepLog = initStepLog(compilePlan(parsed));
		expect(stepLog.some(({ step }) => step === "qc-muxing:v1080")).toBe(true);
		findUnique.mockResolvedValueOnce({
			id: ID,
			status: "ERROR",
			plan:
				mode === "missing plan"
					? null
					: mode === "malformed plan"
						? { ...parsed, generation: null }
						: parsed,
			stepLog,
		});
		const response = await POST(req(), params);
		expect(response.status).toBe(409);
		if (mode === "S3" || mode === "GCS")
			expect(await response.json()).toMatchObject({
				details: { code: "PLAN_QC_MIRROR_OUTPUT_COLLISION" },
			});
		expect(updateMany).not.toHaveBeenCalled();
		expect(update).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});

	it.each([
		["unstarted", false],
		["attempted", false],
		["completed", false],
		["unstarted", true],
		["attempted", true],
		["completed", true],
	] as const)("defers cloud input rechecks only for a retained START (%s, Azure pin changed: %s)", async (phase, changedPin) => {
		const plan = independentConcatenationPlan();
		plan.bitmovin.encoderVersion = "3.0.0";
		plan.inputTimelinePreparation = {
			taskId: ID,
			requestHash: "a".repeat(64),
			mode: "CLOUD_CONCATENATION",
		};
		if (changedPin) {
			const input = plan.inputs[0];
			if (!input) throw new Error("missing input");
			const credentialId = "00000000-0000-4000-8000-0000000000bb";
			plan.inputs[0] = {
				kind: "AZURE",
				key: input.key,
				name: input.name,
				credentialId,
				container: "input",
				expectedAccountName: "original",
			};
			findAccounts.mockResolvedValue([
				{ id: credentialId, config: { accountName: "rotated" } },
			]);
		}
		const stepLog = initStepLog(compilePlan(plan));
		const start = stepLog.find((row) => row.kind === "START_ENCODING");
		const create = stepLog.find((row) => row.kind === "CREATE_ENCODING");
		if (!start || !create) throw new Error("missing lifecycle");
		create.status = "DONE";
		create.resourceId = "remote-encoding";
		start.status = phase === "completed" ? "DONE" : "FAILED";
		if (phase !== "unstarted") start.startedAt = "2026-12-17T00:00:00Z";
		findUnique.mockResolvedValueOnce({
			id: ID,
			status: "ERROR",
			plan,
			stepLog,
			bitmovinEncodingId: create.resourceId,
		});
		const response = await POST(req(), params);
		if (phase === "unstarted") {
			expect(response.status).toBe(409);
			expect(await response.json()).toMatchObject({
				details: {
					code: changedPin
						? "AZURE_OUTPUT_ACCOUNT_CHANGED"
						: "INPUT_PREPARATION_INVALID",
				},
			});
			expect(updateMany).not.toHaveBeenCalled();
			expect(queueAdd).not.toHaveBeenCalled();
		} else {
			expect(response.status).toBe(200);
			expect(findAccounts).not.toHaveBeenCalled();
			expect(queueAdd).toHaveBeenCalledOnce();
			expect(updateMany).toHaveBeenCalledWith(
				expect.objectContaining({
					data: expect.objectContaining({
						stepLog: expect.arrayContaining([
							expect.objectContaining({
								kind: "START_ENCODING",
								startedAt: start.startedAt,
								status: phase === "completed" ? "DONE" : "PENDING",
							}),
						]),
					}),
				}),
			);
		}
	});
	it("does not reset steps or enqueue a prepared-input retry without current owned evidence", async () => {
		const plan = nativeQcPlan();
		plan.inputTimelinePreparation = { taskId: ID, requestHash: "a".repeat(64) };
		findUnique.mockResolvedValueOnce({
			id: ID,
			status: "ERROR",
			plan,
			stepLog: failedStart,
		});
		const response = await POST(req(), params);
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			details: { code: "INPUT_PREPARATION_INVALID" },
		});
		expect(updateMany).not.toHaveBeenCalled();
		expect(update).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});
	it.each([
		"failed start",
		"failed await after completed start",
	])("refuses the retained unqualified five-video/three-audio plan with %s before changing or enqueueing it", async (shape) => {
		const plan = independentConcatenationPlan();
		expect(
			plan.concatenationStreams.map((item) => item.sources.length),
		).toEqual([5, 3]);
		expect(validatePlan(plan)).toContainEqual(
			expect.objectContaining({
				code: "PLAN_CONCATENATION_AV_UNQUALIFIED",
				level: "error",
			}),
		);
		const stepLog = [
			{
				step: "encoding",
				kind: "CREATE_ENCODING",
				status: "DONE",
				payload: {},
				refs: {},
				resourceId: "retained-encoding",
			},
			{
				...failedStart[0],
				status: shape === "failed start" ? "FAILED" : "DONE",
			},
			{
				step: "await",
				kind: "AWAIT_ENCODING",
				status: shape === "failed start" ? "PENDING" : "FAILED",
				payload: {},
				refs: { encodingId: "retained-encoding" },
			},
		];
		const row = { id: ID, status: "ERROR", plan, stepLog };
		const snapshot = structuredClone(row);
		findUnique.mockResolvedValueOnce(row);
		const response = await POST(req(), params);
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			details: { code: "PLAN_CONCATENATION_AV_UNQUALIFIED" },
			error: expect.stringContaining("corrected new job"),
		});
		expect(row).toEqual(snapshot);
		expect(updateMany).not.toHaveBeenCalled();
		expect(update).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});

	it("preserves retry of a qualified aligned AV concatenation", async () => {
		const plan = independentConcatenationPlan(true);
		expect(
			validatePlan(plan).filter((issue) => issue.level === "error"),
		).toEqual([]);
		findUnique.mockResolvedValueOnce({
			id: ID,
			status: "ERROR",
			plan,
			stepLog: failedStart,
		});
		expect((await POST(req(), params)).status).toBe(200);
		expect(transaction).not.toHaveBeenCalled();
		expect(updateMany).toHaveBeenCalledOnce();
		expect(queueAdd).toHaveBeenCalledOnce();
	});

	it.each([
		"generated QC mirror",
		"two delivery muxings",
	])("refuses retained native HEVCv2 with %s before claiming or enqueueing", async (shape) => {
		const plan = nativeQcPlan();
		if (shape === "two delivery muxings") {
			delete plan.qc;
			const muxing = plan.muxings[0];
			if (!muxing) throw new Error("Missing muxing fixture");
			plan.muxings.push({ ...muxing, key: "second-delivery" });
		}
		findUnique.mockResolvedValueOnce({
			id: ID,
			status: "ERROR",
			plan,
			stepLog: failedStart,
		});
		const response = await POST(req(), params);
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			details: { code: "PLAN_INTERNAL_HEVC_V2_MULTIPLE_MUXINGS" },
			error: expect.stringContaining("SMART_PASS"),
		});
		expect(updateMany).not.toHaveBeenCalled();
		expect(update).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});

	it.each([
		"native QC-only",
		"ordinary HEVCv1",
		"native legacy unrelated validation error",
	])("preserves compiled retry semantics for %s", async (shape) => {
		const plan = nativeQcPlan(shape !== "ordinary HEVCv1");
		if (shape === "ordinary HEVCv1") delete plan.internal;
		if (shape === "native legacy unrelated validation error") {
			plan.ingest = [];
			expect(validatePlan(plan).some((issue) => issue.level === "error")).toBe(
				true,
			);
		}
		findUnique.mockResolvedValueOnce({
			id: ID,
			status: "ERROR",
			plan,
			stepLog: failedStart,
		});
		const response = await POST(req(), params);
		expect(response.status).toBe(200);
		expect(updateMany).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({
					status: "QUEUED",
					queueGeneration: { increment: 2 },
					stepLog: [
						expect.objectContaining({
							step: "start",
							status: "PENDING",
							refs: { encodingId: "encoding" },
						}),
					],
				}),
			}),
		);
		expect(queueAdd).toHaveBeenCalledOnce();
	});

	it.each([
		[0, 2],
		[1, 2],
		[2, 3],
	])("binds an ordinary retry from generation %i to generation %i", async (queueGeneration, next) => {
		findUnique.mockResolvedValueOnce({
			id: ID,
			status: "ERROR",
			queueGeneration,
			stepLog: failedStart,
		});
		const response = await POST(req(), params);
		expect(response.status).toBe(200);
		expect(updateMany).toHaveBeenCalledWith(
			expect.objectContaining({
				where: expect.objectContaining({ queueGeneration }),
				data: expect.objectContaining({
					queueGeneration: { increment: next - queueGeneration },
				}),
			}),
		);
		expect(queueAdd).toHaveBeenCalledWith(
			"orchestrate",
			{ encodingJobId: ID },
			expect.objectContaining({ jobId: `${ID}-retry-g${next}` }),
		);
	});
	it("refuses irreversible remote STOP intent even if the job remains ERROR", async () => {
		findUnique.mockResolvedValueOnce({
			id: ID,
			status: "ERROR",
			stepLog: [],
			remoteStopRequestedAt: new Date("2026-09-01T00:00:00Z"),
		});
		const res = await POST(req(), params);
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({
			error: expect.stringContaining("re-run-as-new"),
		});
		expect(updateMany).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});
	it("404s unknown jobs", async () => {
		findUnique.mockResolvedValueOnce(null);
		expect((await POST(req(), params)).status).toBe(404);
	});

	it("409s when the job is not in ERROR", async () => {
		findUnique.mockResolvedValueOnce({ id: ID, status: "RUNNING" });
		expect((await POST(req(), params)).status).toBe(409);
		expect(queueAdd).not.toHaveBeenCalled();
	});

	it("resets failed steps, claims atomically, and re-enqueues", async () => {
		findUnique.mockResolvedValueOnce({
			id: ID,
			createdBy: "session",
			status: "ERROR",
			queueGeneration: 2,
			stepLog: [
				{
					step: "input:main",
					kind: "CREATE_INPUT_S3",
					payload: {},
					refs: {},
					status: "DONE",
					resourceId: "bm-1",
				},
				{
					step: "encoding",
					kind: "CREATE_ENCODING",
					payload: {},
					refs: {},
					status: "FAILED",
					error: "boom",
				},
			],
		});
		const res = await POST(req(), params);
		expect(res.status).toBe(200);

		const args = updateMany.mock.calls[0]?.[0] as {
			where: unknown;
			data: { stepLog: { step: string; status: string }[] };
		};
		expect(args.where).toEqual({
			id: ID,
			createdBy: "session",
			watchSourceDetached: false,
			watchedObjects: { none: {} },
			status: "ERROR",
			remoteStopRequestedAt: null,
			queueGeneration: 2,
		});
		// rev431: a retry may resume the same encoding, so any stop/CREATED
		// confirmation for its pointer is cleared with the QUEUED flip
		expect(
			(args.data as { encoderStoppedConfirmedFor?: unknown })
				.encoderStoppedConfirmedFor,
		).toBeNull();
		expect(args.data.stepLog.find((s) => s.step === "input:main")?.status).toBe(
			"DONE",
		);
		expect(args.data.stepLog.find((s) => s.step === "encoding")?.status).toBe(
			"PENDING",
		);
		expect(queueAdd).toHaveBeenCalled();
	});

	it("retries a plan whose historical delivery preset was deleted", async () => {
		findUnique.mockResolvedValueOnce({
			id: ID,
			status: "ERROR",
			plan: {
				...nativeQcPlan(),
				internal: undefined,
				delivery: { specId: ID, onDeviation: "WARN" },
			},
			stepLog: [],
		});
		findPreset.mockResolvedValueOnce(null);
		const response = await POST(req(), params);
		expect(await response.json()).toEqual({ id: ID, status: "QUEUED" });
		expect(response.status).toBe(200);
		expect(findPreset).not.toHaveBeenCalled();
		expect(updateMany).toHaveBeenCalledOnce();
		expect(queueAdd).toHaveBeenCalledOnce();
	});

	it("refuses an explicit File QC plan before claiming a retry", async () => {
		const historical = nativeQcPlan();
		findUnique.mockResolvedValueOnce({
			id: ID,
			status: "ERROR",
			plan: {
				...historical,
				qc: { ...historical.qc, fileQc: { profileId: ID } },
			},
			stepLog: [],
		});
		const response = await POST(req(), params);
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			details: { code: "FILE_QC_UNAVAILABLE" },
		});
		expect(updateMany).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});

	it("409s when another retry reached ERROR again after the saved log was checked", async () => {
		findUnique.mockResolvedValueOnce({
			id: ID,
			status: "ERROR",
			queueGeneration: 2,
			stepLog: [],
		});
		updateMany.mockImplementationOnce(async ({ where }) => ({
			count: where.queueGeneration === 2 ? 0 : 1,
		}));
		expect((await POST(req(), params)).status).toBe(409);
		expect(queueAdd).not.toHaveBeenCalled();
	});

	it("returns a failed enqueue to ERROR only for this still-unclaimed retry", async () => {
		findUnique.mockResolvedValueOnce({
			id: ID,
			status: "ERROR",
			queueGeneration: 7,
			stepLog: [],
		});
		queueAdd.mockRejectedValueOnce(new Error("redis down"));
		const res = await POST(req(), params);
		expect(res.status).toBe(500);
		expect(updateMany).toHaveBeenNthCalledWith(2, {
			where: {
				id: ID,
				status: "QUEUED",
				queueGeneration: 8,
				attemptClaimedAt: null,
			},
			data: expect.objectContaining({ status: "ERROR" }),
		});
		expect(update).not.toHaveBeenCalled();
	});

	it.each([
		{ status: "RUNNING", queueGeneration: 8, attemptClaimedAt: new Date() },
		{ status: "FINISHED", queueGeneration: 8, attemptClaimedAt: null },
		{ status: "QUEUED", queueGeneration: 9, attemptClaimedAt: null },
		{ status: "QUEUED", queueGeneration: 8, attemptClaimedAt: new Date() },
	])("does not overwrite $status generation $queueGeneration if the queue acknowledgement is lost", async (current) => {
		findUnique.mockResolvedValueOnce({
			id: ID,
			status: "ERROR",
			queueGeneration: 7,
			stepLog: [],
		});
		queueAdd.mockRejectedValueOnce(new Error("lost acknowledgement"));
		updateMany
			.mockResolvedValueOnce({ count: 1 })
			.mockImplementationOnce(({ where }) => ({
				count: Object.entries(where).every(
					([key, value]) => Reflect.get({ id: ID, ...current }, key) === value,
				)
					? 1
					: 0,
			}));
		const res = await POST(req(), params);
		expect(res.status).toBe(500);
		expect(await res.json()).toMatchObject({
			details: { code: "QUEUE_ACK_UNCONFIRMED" },
		});
		expect(updateMany).toHaveBeenCalledTimes(2);
		expect(update).not.toHaveBeenCalled();
	});
});

it("CPU-only refuses a GPU-era saved job before claiming retry or changing any row", async ({
	onTestFinished,
}) => {
	vi.stubEnv("BITOVP_LOCAL_GPU_ENABLED", "false");
	onTestFinished(() => {
		vi.unstubAllEnvs();
	});
	findUnique.mockResolvedValueOnce({
		id: ID,
		status: "ERROR",
		plan: {
			...nativeQcPlan(),
			qc: { vmaf: true, execution: { backend: "LOCAL", localMode: "AUTO" } },
		},
		stepLog: failedStart,
	});
	const res = await POST(req(), params);
	expect(res.status).toBe(409);
	expect(await res.json()).toMatchObject({
		details: { code: "LOCAL_GPU_DISABLED" },
	});
	expect(transaction).not.toHaveBeenCalled();
	expect(updateMany).not.toHaveBeenCalled();
	expect(update).not.toHaveBeenCalled();
	expect(queueAdd).not.toHaveBeenCalled();
});
