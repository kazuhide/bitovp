import { compilePlan, encodingPlanSchema, initStepLog } from "@bitovp/core";
import { autoTriggerKey } from "@bitovp/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { blockedVmafFixture } from "@/test/blocked-vmaf";
import { watchHeadFixture, watchSourceFixture } from "@/test/watch-source";

const ID = "00000000-0000-4000-8000-000000000011";
const JOB = "00000000-0000-4000-8000-000000000022";
const findUnique = vi.fn();
const pointer = vi.fn();
const claim = vi.fn();
const create = vi.fn();
const count = vi.fn();
const encodingUpdate = vi.fn();
const encodingUpdateMany = vi.fn();
const add = vi.fn();
const getJob = vi.fn();
const disabled = vi.fn();
const queryRaw = vi.fn();
const credentialFindMany = vi.fn();
const findReceipt = vi.fn();
const findReservations = vi.fn();
const inspectReceipt = vi.fn();
const headObject = vi.fn();
const measurementOutput = vi.hoisted(() => vi.fn());
const outputConflict = vi.hoisted(() => vi.fn());
vi.mock("@bitovp/db", async (original) => ({
	...(await original<typeof import("@bitovp/db")>()),
	watchMeasurementOutput: measurementOutput,
	watchOutputConflict: outputConflict,
}));
vi.mock("@/lib/server/storage", () => ({
	browserForCredentialId: async () => ({ headObject }),
}));
const transaction = vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
	fn({
		$queryRaw: queryRaw,
		credential: { findMany: credentialFindMany },
		watchedObject: { findFirst: findReceipt, findMany: findReservations },
		vmafJob: { findUnique, updateMany: claim, create, count },
		encodingJob: { update: encodingUpdate, updateMany: encodingUpdateMany },
	}),
);
vi.mock("@/lib/server/context", () => ({
	getServerContext: () => ({
		prisma: {
			watchedObject: { findFirst: inspectReceipt },
			vmafJob: { findUnique: pointer },
			$transaction: transaction,
		},
	}),
}));
vi.mock("@/lib/server/feature-flags", () => ({
	requireQcVmafEnabled: () => disabled(),
}));
vi.mock("@/lib/server/queue", () => ({
	getVmafQueue: () => ({ add, getJob }),
}));

import { POST } from "./route";

const { plan, steps } = blockedVmafFixture();
const azureInput = {
	key: "main",
	kind: "AZURE",
	container: "original",
	credentialId: ID,
	expectedAccountName: "alpha",
};
const azureOutput = {
	key: "origin",
	kind: "AZURE",
	container: "delivery",
	credentialId: JOB,
	expectedAccountName: "bravo",
};
function labPlan(source: "OUTPUT_MP4" | "QC_MIRROR" | "OUTPUT_HLS") {
	const dest = { outputKey: "origin", path: "run/video/" };
	return encodingPlanSchema.parse({
		planVersion: 1,
		name: "Retained outputs",
		bitmovin: {},
		generation: { timing: "POST_ENCODING" },
		inputs: [azureInput],
		outputs: plan.outputs,
		ingest: [plan.ingest[0]],
		renditions: [
			{
				key: "v",
				codec: "H264",
				ingestKey: "video",
				height: 1080,
				bitrate: 3500000,
				rate: 24,
			},
		],
		muxings: [
			{
				key: "v",
				streamKey: "v",
				destination: dest,
				...(source === "OUTPUT_MP4"
					? { kind: "MP4", filename: "clip.mp4" }
					: {
							kind: "FMP4",
							segmentLength: 2,
							initSegmentName: "init.mp4",
							segmentNaming: "seg_%number%.m4s",
						}),
			},
		],
		manifests:
			source === "OUTPUT_HLS"
				? [
						{
							key: "hls",
							kind: "HLS",
							destination: { ...dest, path: "run/" },
							manifestName: "stream.m3u8",
						},
					]
				: [],
		qc: source === "QC_MIRROR" ? { vmaf: true } : undefined,
	});
}
function row(overrides = {}) {
	return {
		id: ID,
		encodingJobId: JOB,
		mode: "VOD",
		status: "ERROR",
		params: {},
		model: "vmaf_v0.6.1",
		triggerKey: autoTriggerKey(JOB),
		encodingJob: {
			id: JOB,
			organizationId: "00000000-0000-4000-8000-000000000033",
			createdBy: null,
			watchedObjects: [],
			queueGeneration: 0,
			status: "FINISHED",
			plan,
			stepLog: steps,
			qcOverriddenAt: null,
		},
		...overrides,
	};
}
const post = () =>
	POST(new Request("http://localhost/retry", { method: "POST" }), {
		params: Promise.resolve({ id: ID }),
	});
beforeEach(() => {
	vi.resetAllMocks();
	outputConflict.mockResolvedValue(false);
	disabled.mockResolvedValue(null);
	pointer.mockResolvedValue({
		encodingJobId: JOB,
		encodingJob: row().encodingJob,
	});
	findUnique.mockResolvedValue(row());
	claim.mockResolvedValue({ count: 1 });
	encodingUpdateMany.mockResolvedValue({ count: 1 });
	count.mockResolvedValue(0);
	create.mockResolvedValue({ id: "new-report" });
	getJob.mockResolvedValue(null);
});
describe("local VMAF-only retry", () => {
	it.each([
		"admitted",
		"busy",
		"output prefix taken",
		"output prefix taken for banding",
		"lost link",
		"new link",
		"new attempt",
		"changed version",
		"changed purpose",
		"queue failed",
		"generation lost",
	] as const)("guards watch gate reactivation before transferring the automatic trigger (%s)", async (scenario) => {
		const job = {
			...row().encodingJob,
			status: "QC_FAILED",
			createdBy: "worker:watch-sweep",
			watchedObjects: [{ id: "receipt", watchRuleId: "rule" }],
		};
		const initial =
			scenario === "new link"
				? { ...job, createdBy: "session", watchedObjects: [] }
				: job;
		const banding = scenario === "output prefix taken for banding";
		pointer.mockResolvedValue({
			encodingJobId: JOB,
			encodingJob: initial,
			params:
				scenario === "changed purpose" || banding ? { kind: "BANDING" } : {},
		});
		findUnique.mockResolvedValue(
			row({
				params: banding ? { kind: "BANDING" } : {},
				encodingJob: {
					...job,
					...(scenario === "lost link" ? { watchedObjects: [] } : {}),
					...(scenario === "new attempt" ? { queueGeneration: 1 } : {}),
				},
			}),
		);
		queryRaw.mockResolvedValue([{ enabled: true, maxConcurrentJobs: 1 }]);
		inspectReceipt.mockResolvedValue(watchSourceFixture());
		headObject.mockResolvedValue(
			scenario === "changed version"
				? { ...watchHeadFixture(), versionId: "later" }
				: watchHeadFixture(),
		);
		findReceipt
			.mockResolvedValueOnce(watchSourceFixture())
			.mockResolvedValue(null);
		encodingUpdateMany.mockResolvedValue({
			count: scenario === "generation lost" ? 0 : 1,
		});
		if (scenario === "queue failed")
			add.mockRejectedValueOnce(new Error("queue failed"));
		findReservations.mockResolvedValue(
			scenario === "busy" ? [{ objectKey: "in/two.mp4" }] : [],
		);
		const outputTaken = scenario.startsWith("output prefix taken");
		outputConflict.mockResolvedValueOnce(outputTaken);
		const response = await post();
		if (outputTaken) {
			expect(headObject).toHaveBeenCalledTimes(banding ? 0 : 1);
			expect(queryRaw).toHaveBeenCalledOnce();
			expect(queryRaw.mock.calls[0]?.[0].join("")).toMatch(
				/"WatchRule"[\s\S]+FOR UPDATE/,
			);
			expect(queryRaw).toHaveBeenCalledBefore(outputConflict);
			expect(outputConflict).toHaveBeenCalledWith(
				expect.objectContaining({ $queryRaw: queryRaw }),
				"receipt",
			);
			expect(encodingUpdateMany).not.toHaveBeenCalled();
		}
		if (scenario === "queue failed") {
			expect(response.status).toBe(500);
			expect(encodingUpdateMany.mock.calls[1]?.[0]).toMatchObject({
				where: {
					id: JOB,
					status: "AWAITING_QC",
					queueGeneration: 1,
					watchHandoff: null,
					watchContinuationId: null,
					attemptClaimedAt: null,
				},
				data: { status: "QC_FAILED" },
			});
			return;
		}
		if (scenario === "generation lost") {
			expect(response.status).toBe(409);
			expect(add).not.toHaveBeenCalled();
			return;
		}
		if (scenario !== "admitted") {
			expect(response.status).toBe(409);
			expect(await response.json()).toMatchObject({
				details: {
					code:
						scenario === "busy"
							? "WATCH_RULE_CAPACITY"
							: scenario === "changed version"
								? "WATCH_SOURCE_CHANGED"
								: "WATCH_UPLOAD_CHANGED",
				},
			});
			expect(claim).not.toHaveBeenCalled();
			expect(encodingUpdate).not.toHaveBeenCalled();
			expect(create).not.toHaveBeenCalled();
			expect(add).not.toHaveBeenCalled();
			return;
		}
		expect(response.status).toBe(201);
		expect(transaction).toHaveBeenCalledWith(expect.any(Function), {
			isolationLevel: "ReadCommitted",
		});
		const locks = queryRaw.mock.calls.map(([sql]) => sql.join(""));
		expect(locks[0]).toMatch(/"WatchRule"[\s\S]+FOR UPDATE/);
		expect(locks[1]).toMatch(/"EncodingJob".*FOR UPDATE/);
		expect(create.mock.calls[0]?.[0].data.params).toMatchObject({
			watchParentStatus: "AWAITING_QC",
			watchQueueGeneration: 1,
		});
		expect(encodingUpdateMany).toHaveBeenCalledWith(
			expect.objectContaining({
				where: expect.objectContaining({
					status: "QC_FAILED",
					queueGeneration: 0,
					watchHandoff: null,
					attemptClaimedAt: null,
				}),
				data: expect.objectContaining({
					status: "AWAITING_QC",
					queueGeneration: { increment: 1 },
					watchContinuationId: null,
				}),
			}),
		);
	});

	it.each([
		{},
		{ kind: "BANDING" },
	])("detached Watch QC gate requires an original receipt even for %j", async (params) => {
		const failed = row({
			encodingJob: {
				...row().encodingJob,
				status: "QC_FAILED",
				watchSourceDetached: true,
				createdBy: null,
				watchedObjects: [{ id: "later", watchRuleId: "rule" }],
			},
			params,
		});
		pointer.mockResolvedValue(failed);
		findUnique.mockResolvedValue(failed);
		const res = await post();
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({
			details: { code: "WATCH_RECEIPT_MISSING" },
		});
		expect(inspectReceipt).not.toHaveBeenCalled();
		expect(encodingUpdateMany).not.toHaveBeenCalled();
		expect(create).not.toHaveBeenCalled();
		expect(add).not.toHaveBeenCalled();
	});

	it.each([
		"missing",
		"changed",
		"current",
		"output only",
		"output only Lab",
		"superseded",
		"superseded output only",
	])("validates the reference for a completed Watch job before retry (%s)", async (scenario) => {
		const job = {
			...row().encodingJob,
			createdBy: "worker:watch-sweep",
			watchedObjects:
				scenario === "missing" ? [] : [{ id: "receipt", watchRuleId: "rule" }],
		};
		const failed = row({
			encodingJob: job,
			...(scenario === "output only Lab"
				? { triggerKey: `lab-manual:${JOB}:CAMBI:1`, model: "CAMBI" }
				: {}),
			params: scenario.includes("output only") ? { kind: "BANDING" } : {},
		});
		pointer.mockResolvedValue(failed);
		findUnique.mockResolvedValue(failed);
		queryRaw.mockResolvedValue([{ enabled: false, maxConcurrentJobs: 1 }]);
		measurementOutput.mockResolvedValue(
			scenario.startsWith("superseded") ? "superseded" : "current",
		);
		inspectReceipt.mockResolvedValue(watchSourceFixture());
		headObject.mockResolvedValue(
			scenario === "changed"
				? { ...watchHeadFixture(), etag: "later" }
				: watchHeadFixture(),
		);
		findReceipt.mockResolvedValue(watchSourceFixture());
		const res = await post();
		expect(outputConflict).not.toHaveBeenCalled();
		const accepted =
			scenario === "current" || scenario.startsWith("output only");
		expect(res.status).toBe(accepted ? 201 : 409);
		if (scenario.startsWith("superseded")) {
			expect(await res.json()).toMatchObject({
				details: { code: "WATCH_UPLOAD_CHANGED" },
			});
			expect(claim).not.toHaveBeenCalled();
			expect(transaction).toHaveBeenCalledWith(expect.any(Function), {
				isolationLevel: "ReadCommitted",
			});
		}
		expect(add).toHaveBeenCalledTimes(accepted ? 1 : 0);
		expect(create).toHaveBeenCalledTimes(accepted ? 1 : 0);
		if (accepted)
			expect(create.mock.calls[0]?.[0].data.params).toMatchObject({
				watchParentStatus: "FINISHED",
				watchQueueGeneration: 0,
			});
		expect(headObject).toHaveBeenCalledTimes(
			["changed", "current", "superseded"].includes(scenario) ? 1 : 0,
		);
		expect(encodingUpdateMany).not.toHaveBeenCalled();
	});

	it.each([
		"alpha",
		"bravo",
		null,
	])("checks the Azure account before moving gate ownership (current=%s)", async (current) => {
		const stored = row();
		pointer.mockResolvedValue({
			encodingJobId: JOB,
			encodingJob: { ...stored.encodingJob, status: "QC_FAILED" },
		});
		const azure = encodingPlanSchema.parse({
			...plan,
			outputs: plan.outputs.map(({ key }) => ({
				key,
				kind: "AZURE",
				container: "videos",
				credentialId: JOB,
				expectedAccountName: "alpha",
			})),
		});
		const stepLog = initStepLog(compilePlan(azure)).map((step) => ({
			...step,
			status: step.phase === "post-qc" ? "PENDING" : "DONE",
		}));
		findUnique.mockResolvedValue({
			...stored,
			encodingJob: {
				...stored.encodingJob,
				plan: azure,
				status: "QC_FAILED",
				stepLog,
			},
		});
		credentialFindMany.mockResolvedValue(
			current ? [{ id: JOB, config: { accountName: current } }] : [],
		);
		const response = await post();
		expect(credentialFindMany).toHaveBeenCalledOnce();
		if (current === "alpha") {
			expect(response.status).toBe(201);
			expect(claim).toHaveBeenCalledOnce();
			expect(add).toHaveBeenCalledOnce();
		} else {
			expect(response.status).toBe(409);
			expect(claim).not.toHaveBeenCalled();
			expect(encodingUpdate).not.toHaveBeenCalled();
			expect(create).not.toHaveBeenCalled();
			expect(add).not.toHaveBeenCalled();
		}
	});
	it.each([
		"QC_MIRROR",
		"OUTPUT_MP4",
	] as const)("uses only the selected %s outputs for Banding Lab retries", async (source) => {
		const original = labPlan(source);
		const manual = {
			triggerKey: `lab-manual:${JOB}:CAMBI:1`,
			model: "CAMBI",
			params: { kind: "BANDING", banding: true, source },
		};
		const encodingJob = { ...row().encodingJob, plan: original };
		credentialFindMany.mockResolvedValue([
			{ id: ID, config: { accountName: "rotated" } },
			{ id: JOB, config: { accountName: "rotated" } },
		]);
		const failed = row({ ...manual, encodingJob });
		pointer.mockResolvedValue(failed);
		findUnique.mockResolvedValue(failed);
		expect((await post()).status).toBe(201);
		expect(create.mock.calls[0]?.[0].data.params).toMatchObject(manual.params);
		expect(credentialFindMany).not.toHaveBeenCalled();
		for (const outputs of [
			[azureOutput],
			[
				{ ...azureOutput, expectedAccountName: undefined },
				{ ...azureOutput, key: "other", credentialId: ID },
			],
		]) {
			findUnique.mockResolvedValue(
				row({
					...manual,
					encodingJob: { ...encodingJob, plan: { ...original, outputs } },
				}),
			);
			expect((await post()).status).toBe(409);
		}
		expect(credentialFindMany).toHaveBeenCalledWith(
			expect.objectContaining({
				where: { provider: "AZURE_BLOB", id: { in: [JOB] } },
			}),
		);
		expect(claim).toHaveBeenCalledOnce();
		expect(add).toHaveBeenCalledOnce();
	});
	it.each([
		"QC_MIRROR",
		"OUTPUT_MP4",
		"OUTPUT_HLS",
	] as const)("requires the actual Azure reference and retains the %s source on combined Lab retries", async (source) => {
		const original = labPlan(source);
		const hdr = source === "OUTPUT_HLS";
		const model = hdr ? "hdr_vmaf_v1.1.8_3d0h_2160" : "vmaf_v0.6.1";
		const params = {
			execution: { backend: "LOCAL", localMode: "CPU" },
			source,
			banding: true,
			...(hdr ? { hdrReferenceColor: "P3_D65_PQ_RGB_FULL", psnr: false } : {}),
		};
		const failed = row({
			triggerKey: `lab-manual:${JOB}:${model}:1`,
			model,
			params,
			encodingJob: {
				...row().encodingJob,
				plan: {
					...original,
					outputs: [...original.outputs, { ...azureOutput, key: "unused" }],
				},
			},
		});
		pointer.mockResolvedValue(failed);
		findUnique.mockResolvedValue(failed);
		credentialFindMany.mockResolvedValue([
			{ id: ID, config: { accountName: "rotated" } },
		]);
		expect((await post()).status).toBe(409);
		expect(claim).not.toHaveBeenCalled();
		credentialFindMany.mockResolvedValue([
			{ id: ID, config: { accountName: "alpha" } },
		]);
		expect((await post()).status).toBe(201);
		expect(credentialFindMany).toHaveBeenLastCalledWith(
			expect.objectContaining({
				where: { provider: "AZURE_BLOB", id: { in: [ID] } },
			}),
		);
		expect(create.mock.calls[0]?.[0].data).toMatchObject({
			model,
			params,
			...(hdr ? { scoringVersion: 14 } : {}),
		});
		expect(add).toHaveBeenCalledOnce();
	});
	it.each([
		{ source: "UNKNOWN" },
		{ source: "QC_MIRROR" },
		{ hdrReferenceColor: "INVALID" },
		{ execution: { backend: "LOCAL", localMode: "AUTO" } },
		{ psnr: true },
		{ kind: "BANDING" },
	])("refuses malformed HDR retry intent before claiming the old report %j", async (patch) => {
		const model = "hdr_vmaf_v1.1.8_3d0h_2160";
		const failed = row({
			triggerKey: `lab-manual:${JOB}:${model}:1`,
			model,
			encodingJob: { ...row().encodingJob, plan: labPlan("OUTPUT_HLS") },
			params: {
				source: "OUTPUT_HLS",
				execution: { backend: "LOCAL", localMode: "CPU" },
				...patch,
			},
		});
		pointer.mockResolvedValue(failed);
		findUnique.mockResolvedValue(failed);
		credentialFindMany.mockResolvedValue([
			{ id: ID, config: { accountName: "alpha" } },
		]);
		expect((await post()).status).toBe(409);
		expect(claim).not.toHaveBeenCalled();
		expect(add).not.toHaveBeenCalled();
	});
	it("preserves explicit reference preparation while regenerating proof and native selection", async () => {
		findUnique.mockResolvedValue(
			row({
				triggerKey: `lab-manual:${JOB}:model:1`,
				params: {
					execution: { backend: "LOCAL", localMode: "AUTO" },
					source: "QC_MIRROR",
					referencePreparation: "LOSSLESS_DISPLAY_SCALE_REMUX",
					localSelection: { backend: "cuda" },
					localScoring: { backend: "cuda" },
					referencePreparationEvidence: { frameCount: 1 },
				},
			}),
		);
		expect((await post()).status).toBe(201);
		expect(create.mock.calls[0]?.[0].data.params).toEqual({
			execution: { backend: "LOCAL", localMode: "AUTO" },
			source: "QC_MIRROR",
			referencePreparation: "LOSSLESS_DISPLAY_SCALE_REMUX",
			retryOf: ID,
		});
	});
	it.each([
		{
			referencePreparation: "UNKNOWN",
			localMode: "AUTO",
			kind: undefined,
			automatic: false,
			method: undefined,
		},
		{
			referencePreparation: "LOSSLESS_DISPLAY_SCALE_REMUX",
			localMode: "CPU",
			kind: undefined,
			automatic: false,
			method: undefined,
		},
		{
			referencePreparation: "LOSSLESS_DISPLAY_SCALE_REMUX",
			localMode: "AUTO",
			kind: "BANDING",
			automatic: false,
			method: undefined,
		},
		{
			referencePreparation: "LOSSLESS_DISPLAY_SCALE_REMUX",
			localMode: "AUTO",
			kind: undefined,
			automatic: true,
			method: undefined,
		},
		{
			referencePreparation: "LOSSLESS_DISPLAY_SCALE_REMUX",
			localMode: "AUTO",
			kind: undefined,
			automatic: false,
			method: "FRAME_INDEX_BT709_10BIT",
		},
	])("rejects unsupported reference preparation retry intent %# before claiming history", async (item) => {
		findUnique.mockResolvedValue(
			row({
				triggerKey: item.automatic
					? autoTriggerKey(JOB)
					: `lab-manual:${JOB}:model:1`,
				params: {
					execution: { backend: "LOCAL", localMode: item.localMode },
					referencePreparation: item.referencePreparation,
					...(item.kind ? { kind: item.kind } : {}),
					...(item.method ? { measurementMethod: item.method } : {}),
				},
			}),
		);
		expect((await post()).status).toBe(409);
		expect(claim).not.toHaveBeenCalled();
		expect(create).not.toHaveBeenCalled();
		expect(add).not.toHaveBeenCalled();
	});
	it("retains the Banding discriminator and generation when retrying CAMBI evidence", async () => {
		findUnique.mockResolvedValue(
			row({
				model: "CAMBI",
				params: {
					kind: "BANDING",
					source: "OUTPUT_MP4",
					execution: { backend: "LOCAL", localMode: "AUTO" },
					bandingSelection: { backend: "cuda" },
				},
			}),
		);
		expect((await post()).status).toBe(201);
		expect(create.mock.calls[0]?.[0].data).toMatchObject({
			model: "CAMBI",
			scoringVersion: 11,
			params: {
				kind: "BANDING",
				source: "OUTPUT_MP4",
				execution: { backend: "LOCAL", localMode: "AUTO" },
				retryOf: ID,
			},
		});
		expect(create.mock.calls[0]?.[0].data.params).not.toHaveProperty(
			"bandingSelection",
		);
	});

	it("keeps optional Banding for combined VMAF retries", async () => {
		findUnique.mockResolvedValue(
			row({ params: { banding: true, psnr: true } }),
		);
		expect((await post()).status).toBe(201);
		expect(create.mock.calls[0]?.[0].data.params).toMatchObject({
			banding: true,
			psnr: true,
		});
	});
	it("preserves an explicit Banding-off choice over a combined parent on retry", async () => {
		findUnique.mockResolvedValue(
			row({
				params: {
					banding: false,
					psnr: true,
					execution: { backend: "LOCAL", localMode: "CPU" },
				},
				encodingJob: {
					...row().encodingJob,
					plan: { ...plan, qc: { ...plan.qc, banding: true } },
				},
			}),
		);
		expect((await post()).status).toBe(201);
		expect(create.mock.calls[0]?.[0].data.params).toMatchObject({
			banding: false,
			psnr: true,
			execution: { backend: "LOCAL", localMode: "CPU" },
			retryOf: ID,
		});
	});
	it.each([
		"CPU",
		"AUTO",
	] as const)("preserves %s intent while creating a fresh measurement", async (localMode) => {
		const execution = { backend: "LOCAL", localMode };
		findUnique.mockResolvedValue(
			row({
				params: {
					execution,
					localSelection: { backend: "cuda", requested: localMode },
					localScoring: { backend: "cuda" },
				},
			}),
		);
		expect((await post()).status).toBe(201);
		expect(create.mock.calls[0]?.[0].data.params).toEqual({
			execution,
			retryOf: ID,
		});
	});
	it("retries only the measurement of existing outputs with a retired video preset", async () => {
		const previous = structuredClone(row());
		const video = previous.encodingJob.plan.renditions.find(
			(r) => r.codec === "H264",
		);
		if (!video) throw new Error("Missing H264 fixture");
		Object.assign(video, { presetConfiguration: "VOD_HIGH_SPEED" });
		findUnique.mockResolvedValue(previous);
		expect((await post()).status).toBe(201);
		expect(add).toHaveBeenCalledWith(
			"vmaf",
			{ vmafJobId: "new-report" },
			expect.objectContaining({ jobId: "new-report" }),
		);
		expect(encodingUpdate).not.toHaveBeenCalled();
	});

	it("keeps failed evidence and creates only a local VMAF queue item", async () => {
		expect((await post()).status).toBe(201);
		expect(create).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({
					triggerKey: autoTriggerKey(JOB),
					params: { execution: { backend: "LOCAL" }, retryOf: ID },
					status: "PENDING",
				}),
			}),
		);
		expect(add).toHaveBeenCalledWith(
			"vmaf",
			{ vmafJobId: "new-report" },
			expect.objectContaining({ jobId: "new-report" }),
		);
		expect(encodingUpdate).not.toHaveBeenCalled();
		expect(transaction).toHaveBeenCalledWith(expect.any(Function), {
			isolationLevel: "Serializable",
		});
		expect(queryRaw).toHaveBeenCalled();
	});
	it.each([
		[0, 2],
		[1, 2],
		[2, 3],
	])("transfers an ordinary failed QC gate from generation %i to %i", async (queueGeneration, next) => {
		const failed = row();
		failed.encodingJob.status = "QC_FAILED";
		failed.encodingJob.queueGeneration = queueGeneration;
		pointer.mockResolvedValue({
			encodingJobId: JOB,
			encodingJob: failed.encodingJob,
		});
		findUnique.mockResolvedValue(failed);
		expect((await post()).status).toBe(201);
		expect(encodingUpdate).not.toHaveBeenCalled();
		expect(encodingUpdateMany.mock.calls[0]?.[0]).toMatchObject({
			where: {
				id: JOB,
				status: "QC_FAILED",
				queueGeneration,
				watchSourceDetached: false,
				watchHandoff: null,
				attemptClaimedAt: null,
			},
			data: {
				status: "AWAITING_QC",
				error: null,
				queueGeneration: { increment: next - queueGeneration },
				watchContinuationId: null,
			},
		});
		expect(create.mock.calls[0]?.[0].data.params).not.toHaveProperty(
			"watchQueueGeneration",
		);
	});
	it("does not enqueue a replacement for an ordinary gate that changed owners", async () => {
		const failed = row();
		failed.encodingJob.status = "QC_FAILED";
		pointer.mockResolvedValue({
			encodingJobId: JOB,
			encodingJob: failed.encodingJob,
		});
		findUnique.mockResolvedValue(failed);
		encodingUpdateMany.mockResolvedValueOnce({ count: 0 });
		const response = await post();
		expect(response.status).toBe(409);
		expect(await response.json()).not.toHaveProperty(
			"details.code",
			"WATCH_UPLOAD_CHANGED",
		);
		expect(add).not.toHaveBeenCalled();
	});
	it("rejects unfinished pre-QC work instead of restarting encoding", async () => {
		const failed = row();
		failed.encodingJob.status = "QC_FAILED";
		pointer.mockResolvedValue({
			encodingJobId: JOB,
			encodingJob: failed.encodingJob,
		});
		failed.encodingJob.stepLog = steps.map((step, i) =>
			i === 0 ? { ...step, status: "PENDING" } : step,
		);
		findUnique.mockResolvedValue(failed);
		expect((await post()).status).toBe(409);
		expect(create).not.toHaveBeenCalled();
	});
	it.each([
		"active",
		"waiting",
		"delayed",
		"waiting-children",
	])("refuses a previous queue item in %s", async (state) => {
		getJob.mockResolvedValue({ getState: async () => state });
		expect((await post()).status).toBe(409);
		expect(create).not.toHaveBeenCalled();
	});
	it.each([
		"PENDING",
		"RUNNING",
		"FINISHED",
	])("refuses report state %s", async (status) => {
		findUnique.mockResolvedValue(row({ status }));
		expect((await post()).status).toBe(409);
		expect(add).not.toHaveBeenCalled();
	});
	it("refuses cloud retry rather than spending from an old budget", async () => {
		findUnique.mockResolvedValue(
			row({
				params: {
					execution: { backend: "CLOUD", profileId: "gcp", budgetUsd: 10 },
				},
			}),
		);
		expect((await post()).status).toBe(409);
		expect(add).not.toHaveBeenCalled();
	});
	it("refuses an active sibling and a duplicate claim", async () => {
		count.mockResolvedValueOnce(1);
		expect((await post()).status).toBe(409);
		claim.mockResolvedValueOnce({ count: 0 });
		expect((await post()).status).toBe(409);
		expect(create).not.toHaveBeenCalled();
	});
	it("refuses a report whose ownership already moved to a retry", async () => {
		findUnique.mockResolvedValue(row({ triggerKey: `retry-history:${ID}` }));
		expect((await post()).status).toBe(409);
		expect(add).not.toHaveBeenCalled();
	});
	it("keeps the previous report when a retained plan uses ambiguous mirror keys", async () => {
		const previous = row();
		findUnique.mockResolvedValue(
			row({
				triggerKey: `lab-manual:${JOB}:model:1`,
				params: { source: "OUTPUT_MP4" },
				encodingJob: {
					...previous.encodingJob,
					plan: {
						...plan,
						qc: { ...plan.qc, mirrorPath: "same-for-every-result" },
					},
				},
			}),
		);
		const response = await post();
		expect(response.status).toBe(409);
		expect(await response.text()).toMatch(/ambiguous QC mirror/i);
		expect(create).not.toHaveBeenCalled();
		expect(add).not.toHaveBeenCalled();
	});
	it("retains output-source and PSNR choice for a manual measurement", async () => {
		findUnique.mockResolvedValue(
			row({
				triggerKey: `lab-manual:${JOB}:model:1`,
				params: { source: "OUTPUT_MP4", psnr: true },
				encodingJob: {
					...row().encodingJob,
					plan: { ...labPlan("OUTPUT_MP4"), inputs: plan.inputs },
				},
			}),
		);
		expect((await post()).status).toBe(201);
		expect(create.mock.calls[0]?.[0].data).toMatchObject({
			params: { source: "OUTPUT_MP4", psnr: true },
			triggerKey: `lab-manual:${JOB}:vmaf_v0.6.1:retry-${ID}`,
		});
	});

	it("does not rewind a replacement already claimed when enqueue acknowledgement fails", async () => {
		const failed = row();
		failed.encodingJob.status = "QC_FAILED";
		pointer.mockResolvedValue({
			encodingJobId: JOB,
			encodingJob: failed.encodingJob,
		});
		findUnique.mockResolvedValue(failed);
		claim
			.mockResolvedValueOnce({ count: 1 })
			.mockResolvedValueOnce({ count: 0 });
		add.mockRejectedValueOnce(new Error("redis acknowledgement lost"));
		expect((await post()).status).toBe(500);
		expect(encodingUpdateMany).toHaveBeenCalledOnce();
		expect(encodingUpdateMany.mock.calls[0]?.[0].where.status).toBe(
			"QC_FAILED",
		);
	});
	it("turns a concurrent serializable conflict into an actionable 409", async () => {
		transaction.mockRejectedValueOnce({ code: "P2034" });
		expect((await post()).status).toBe(409);
		expect(add).not.toHaveBeenCalled();
	});
	it("makes an enqueue failure actionable again without overriding a worker claim", async () => {
		const failed = row();
		failed.encodingJob.status = "QC_FAILED";
		pointer.mockResolvedValue({
			encodingJobId: JOB,
			encodingJob: failed.encodingJob,
		});
		findUnique.mockResolvedValue(failed);
		add.mockRejectedValueOnce(new Error("redis unavailable"));
		expect((await post()).status).toBe(500);
		expect(claim).toHaveBeenLastCalledWith(
			expect.objectContaining({
				where: { id: "new-report", status: "PENDING" },
				data: expect.objectContaining({ status: "ERROR" }),
			}),
		);
		expect(encodingUpdateMany).toHaveBeenCalledWith(
			expect.objectContaining({
				where: {
					id: JOB,
					status: "AWAITING_QC",
					queueGeneration: 2,
					watchHandoff: null,
					watchContinuationId: null,
					attemptClaimedAt: null,
				},
				data: expect.objectContaining({ status: "QC_FAILED" }),
			}),
		);
	});
});

it("refuses to silently extend an expired absolute deadline", async () => {
	findUnique.mockResolvedValue(
		row({
			params: {
				execution: { backend: "LOCAL", deadlineAt: "2020-01-01T00:00:00Z" },
			},
		}),
	);
	const response = await post();
	expect(response.status).toBe(409);
	expect(await response.text()).toContain("deadline");
	expect(create).not.toHaveBeenCalled();
	expect(add).not.toHaveBeenCalled();
});
it("retains a future absolute deadline across retry", async () => {
	const execution = { backend: "LOCAL", deadlineAt: "2099-01-01T00:00:00Z" };
	findUnique.mockResolvedValue(row({ params: { execution } }));
	expect((await post()).status).toBe(201);
	expect(create).toHaveBeenCalledWith(
		expect.objectContaining({
			data: expect.objectContaining({
				params: expect.objectContaining({ execution }),
			}),
		}),
	);
});

it("CPU-only refuses to retry a saved automatic measurement before claiming", async ({
	onTestFinished,
}) => {
	vi.stubEnv("BITOVP_LOCAL_GPU_ENABLED", "false");
	onTestFinished(() => {
		vi.unstubAllEnvs();
	});
	findUnique.mockResolvedValue(
		row({ params: { execution: { backend: "LOCAL", localMode: "AUTO" } } }),
	);
	const res = await post();
	expect(res.status).toBe(409);
	expect(await res.json()).toMatchObject({
		details: { code: "LOCAL_GPU_DISABLED" },
	});
	expect(create).not.toHaveBeenCalled();
	expect(claim).not.toHaveBeenCalled();
	expect(add).not.toHaveBeenCalled();
});
