import { readFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { FileQcPublicationAdmission } from "../file-qc/publication-fence";
import fixture from "./__fixtures__/fixed-bitrate-hls-on-aws.plan.json";
import {
	AUDIO_CODECS,
	type EncodingPlanInput,
	encodingPlanSchema,
} from "./schema";
import {
	type EncodingJobCreateData,
	planLocalGpuDisabledIssue,
	type SubmitEncodingJobDeps,
	submitEncodingJob,
	submitFileQcEncodingJob,
} from "./submit";

/**
 *  PR1 — THE cross-pinning test (design §4): the same plan
 * submitted through route-shaped deps and worker-shaped deps must produce
 * BYTE-IDENTICAL create payloads. Everything else pins the pipeline's
 * refusal codes and the enqueue-failure recovery.
 */

const FIXTURE = JSON.parse(
	readFileSync(
		join(
			__dirname,
			"__fixtures__/fixed-bitrate-dash-hls-streamcondition-on-aws.plan.json",
		),
		"utf8",
	),
) as { bitmovin: { accountId?: string } };
const ACCOUNT_ID = "00000000-0000-4000-8000-0000000000aa";
const PLAN = {
	...FIXTURE,
	bitmovin: { ...FIXTURE.bitmovin, accountId: ACCOUNT_ID },
};

function makeDeps(over: Partial<SubmitEncodingJobDeps> = {}) {
	const created: EncodingJobCreateData[] = [];
	const enqueued: string[] = [];
	const failed: string[] = [];
	const deps: SubmitEncodingJobDeps = {
		validationOptions: {},
		recordEgress: vi.fn(async () => {}),
		loadAccountDefaults: async () => ({ defaults: {} }),
		createJob: async (data) => {
			created.push(data);
			return { id: `job-${created.length}` };
		},
		enqueue: async (jobId) => {
			enqueued.push(jobId);
		},
		markEnqueueFailed: async (jobId) => {
			failed.push(jobId);
		},
		...over,
	};
	return { deps, created, enqueued, failed };
}

describe("submitEncodingJob input QC", () => {
	const intakeQc = {
		reportId: ACCOUNT_ID.toUpperCase(),
		targetDigest: "a".repeat(64),
	};
	const source = { ...fixture, bitmovin: PLAN.bitmovin, intakeQc };
	it("requires a server check for every opted-in submitter before egress, persistence and queueing", async () => {
		for (const options of [
			{},
			{ qcVmafEnabled: async () => true },
			{ validateIntakeQc: async () => true },
			{ qcVmafEnabled: async () => true, validateIntakeQc: async () => false },
			{
				qcVmafEnabled: async () => true,
				validateIntakeQc: async () => {
					throw new Error("not available");
				},
			},
		]) {
			const t = makeDeps(options);
			expect(await submitEncodingJob(source, t.deps)).toMatchObject({
				ok: false,
				code: "INTAKE_QC_REQUIRED",
			});
			expect(t.deps.recordEgress).not.toHaveBeenCalled();
			expect(t.created).toEqual([]);
			expect(t.enqueued).toEqual([]);
		}
	});
	it("pins canonical identity, removes all direct reads and requires a capture for each selected stream", async () => {
		const validateIntakeQc = vi.fn(async () => true);
		const t = makeDeps({ qcVmafEnabled: async () => true, validateIntakeQc });
		expect(await submitEncodingJob(source, t.deps)).toMatchObject({ ok: true });
		expect(validateIntakeQc).toHaveBeenCalledOnce();
		expect(t.created[0]?.plan.intakeQc).toEqual({
			...intakeQc,
			reportId: ACCOUNT_ID,
		});
		const entries = t.created[0]?.stepLog ?? [];
		expect(entries.some((op) => op.kind.startsWith("CREATE_INPUT_"))).toBe(
			false,
		);
		const ingest = entries.filter(
			(op) => op.kind === "CREATE_INGEST_INPUT_STREAM",
		);
		expect(ingest).toHaveLength(2);
		for (const op of ingest) {
			expect(op.payload.requireIntakeQcCapture).toBe(true);
			expect(op.refs.inputId).toBeUndefined();
		}
		expect(t.enqueued).toHaveLength(1);
	});
	it("keeps AISA on the start request without adding another source of media", async () => {
		const t = makeDeps({
			qcVmafEnabled: async () => true,
			validateIntakeQc: async () => true,
		});
		expect(
			await submitEncodingJob(
				{
					...source,
					aiSceneAnalysis: {
						assetDescription: {
							filename: "description.json",
							destination: {
								outputKey: "origin",
								path: "private/analysis",
								acl: "PRIVATE",
							},
						},
					},
				},
				t.deps,
			),
		).toMatchObject({ ok: true });
		const entries = t.created[0]?.stepLog ?? [];
		expect(
			entries.filter((e) => e.kind.startsWith("CREATE_INPUT_")),
		).toHaveLength(0);
		expect(
			entries.find((e) => e.kind === "START_ENCODING")?.refs
				.aiAssetDescriptionOutputId,
		).toBe("output:origin");
		expect(
			entries
				.filter((e) => e.kind === "CREATE_INGEST_INPUT_STREAM")
				.map((e) => e.payload.requireIntakeQcCapture),
		).toEqual([true, true]);
	});
	it("refuses disabled QC, unresolved selections, a second origin and different audio paths", async () => {
		const validateIntakeQc = vi.fn(async () => true);
		const t = makeDeps({ qcVmafEnabled: async () => false, validateIntakeQc });
		expect(await submitEncodingJob(source, t.deps)).toMatchObject({
			code: "QC_DISABLED",
		});
		t.deps.qcVmafEnabled = async () => true;
		for (const patch of [
			{ intakeQc: { reportId: "", targetDigest: "" } },
			{ inputs: [...fixture.inputs, { ...fixture.inputs[0], key: "extra" }] },
			{
				ingest: fixture.ingest.map((i, index) =>
					index === 1 ? { ...i, inputPath: "other.mov" } : i,
				),
			},
			{
				ingest: fixture.ingest.map((i) => ({
					...i,
					inputPath: "../ambiguous.mp4",
				})),
			},
		])
			expect(
				(await submitEncodingJob({ ...source, ...patch }, t.deps)).ok,
			).toBe(false);
		expect(validateIntakeQc).not.toHaveBeenCalled();
		expect(t.created).toEqual([]);
	});
});

describe("submitEncodingJob", () => {
	it("refuses a prepared-input plan when this submitter has no server receipt validator", async () => {
		const t = makeDeps();
		const outcome = await submitEncodingJob(
			{
				...PLAN,
				inputTimelinePreparation: {
					taskId: "00000000-0000-4000-8000-000000000001",
					requestHash: "a".repeat(64),
				},
			},
			t.deps,
		);
		expect(outcome).toMatchObject({
			ok: false,
			code: "INPUT_PREPARATION_INVALID",
		});
		expect(t.created).toEqual([]);
		expect(t.enqueued).toEqual([]);
	});
	it("pins native cloud generation6 in the persisted encoding plan", async () => {
		const t = makeDeps({ cloudVmafProfileAvailable: async () => true });
		const qc = {
			vmaf: true,
			model: "vmaf_v1.0.16_3d0h",
			measurementMethod: "FRAME_INDEX_BT709_10BIT",
			execution: { backend: "CLOUD", profileId: "gcp-auto", budgetUsd: 5 },
		};
		const result = await submitEncodingJob({ ...PLAN, qc }, t.deps);
		expect(result.ok).toBe(true);
		expect(t.created[0]?.plan.qc).toMatchObject(qc);
	});

	it.each([
		"local",
		"trim",
		"no-mirrors",
	])("refuses native generation6 %s before encoding creation", async (scenario) => {
		const t = makeDeps({ cloudVmafProfileAvailable: async () => true });
		const execution =
			scenario === "local"
				? { backend: "LOCAL" }
				: { backend: "CLOUD", profileId: "gcp-auto", budgetUsd: 5 };
		const result = await submitEncodingJob(
			{
				...PLAN,
				...(scenario === "trim"
					? {
							trimmingStreams: [
								{
									key: "trim",
									kind: "TIME_BASED",
									sourceKey: "unused",
									offset: 1,
								},
							],
						}
					: {}),
				qc: {
					vmaf: scenario !== "no-mirrors",
					measurementMethod: "FRAME_INDEX_BT709_10BIT",
					execution,
				},
			},
			t.deps,
		);
		expect(result).toMatchObject({
			ok: false,
			code: "VALIDATION",
			issues: expect.arrayContaining([
				expect.objectContaining({ code: "QC_FRAME_INDEX_SOURCE" }),
			]),
		});
		expect(t.created).toEqual([]);
		expect(t.enqueued).toEqual([]);
	});

	it.each([
		["missing resolver", undefined, "QC_CLOUD_UNAVAILABLE"],
		[
			"unknown or disabled profile",
			async (): Promise<boolean> => false,
			"QC_CLOUD_PROFILE_INVALID",
		],
		[
			"lookup failure",
			async (): Promise<boolean> => {
				throw new Error("secret database detail");
			},
			"QC_CLOUD_UNAVAILABLE",
		],
	] as const)("refuses cloud submission for %s before create/enqueue", async (_name, cloudVmafProfileAvailable, code) => {
		const t = makeDeps({ cloudVmafProfileAvailable });
		const outcome = await submitEncodingJob(
			{
				...PLAN,
				qc: {
					vmaf: true,
					execution: { backend: "CLOUD", profileId: "gcp-auto", budgetUsd: 5 },
				},
			},
			t.deps,
		);
		expect(outcome).toMatchObject({ ok: false, code });
		expect(JSON.stringify(outcome)).not.toContain("secret database detail");
		expect(t.created).toEqual([]);
		expect(t.enqueued).toEqual([]);
		expect(t.deps.recordEgress).not.toHaveBeenCalled();
	});

	it("preserves cloud selection through submission when the profile is enabled", async () => {
		const available = vi.fn(async () => true);
		const t = makeDeps({ cloudVmafProfileAvailable: available });
		const execution = { backend: "CLOUD", profileId: "gcp-auto", budgetUsd: 5 };
		const outcome = await submitEncodingJob(
			{ ...PLAN, qc: { vmaf: true, execution } },
			t.deps,
		);
		expect(outcome.ok).toBe(true);
		expect(available).toHaveBeenCalledWith("gcp-auto");
		expect(t.created[0]?.plan.qc?.execution).toEqual(execution);
	});

	it.each([
		undefined,
		{ backend: "LOCAL" },
	])("local/legacy submission skips cloud lookup (%s)", async (execution) => {
		const available = vi.fn(async () => {
			throw new Error("must not read cloud");
		});
		const t = makeDeps({ cloudVmafProfileAvailable: available });
		const outcome = await submitEncodingJob(
			{ ...PLAN, qc: { vmaf: true, ...(execution ? { execution } : {}) } },
			t.deps,
		);
		expect(outcome.ok).toBe(true);
		expect(available).not.toHaveBeenCalled();
		expect(t.created).toHaveLength(1);
	});

	it.each([
		true,
		false,
	])("HLS cross-manifest collision=%s is checked before job creation", async (collision) => {
		const plan = encodingPlanSchema.parse(PLAN);
		const hls = plan.manifests.find((m) => m.kind === "HLS");
		if (!hls) throw new Error("HLS fixture required");
		plan.manifests.push({
			...hls,
			key: "second-hls",
			manifestName: "second.m3u8",
			destination: {
				...hls.destination,
				path: collision ? hls.destination.path : "separate-hls/",
			},
		});
		const { deps, created, enqueued } = makeDeps();
		const result = await submitEncodingJob(plan, deps);
		if (collision) {
			expect(result).toMatchObject({
				ok: false,
				code: "VALIDATION",
				issues: expect.arrayContaining([
					expect.objectContaining({ code: "PLAN_HLS_MEDIA_URI_COLLISION" }),
				]),
			});
			expect(deps.recordEgress).not.toHaveBeenCalled();
		} else {
			expect(result.ok).toBe(true);
		}
		expect(created).toHaveLength(collision ? 0 : 1);
		expect(enqueued).toHaveLength(collision ? 0 : 1);
	});
	it("refuses unselected DASH audio before creating or enqueuing a job", async () => {
		const plan = encodingPlanSchema.parse(PLAN);
		const audioKeys = new Set(
			plan.renditions
				.filter((r) => AUDIO_CODECS.has(r.codec))
				.map((r) => r.key),
		);
		plan.manifests = plan.manifests.filter((m) => m.kind === "DASH");
		plan.muxings = plan.muxings.filter((m) => !audioKeys.has(m.streamKey));
		const { deps, created, enqueued } = makeDeps();
		const result = await submitEncodingJob(plan, deps);
		expect(result).toMatchObject({
			ok: false,
			code: "VALIDATION",
			issues: expect.arrayContaining([
				expect.objectContaining({ code: "PLAN_DASH_AUDIO_UNSELECTED" }),
			]),
		});
		expect(created).toEqual([]);
		expect(enqueued).toEqual([]);
	});
	it("CROSS-PIN: route-shaped and worker-shaped deps produce identical rows", async () => {
		// Two independent dep sets — nothing shared but the plan. If the
		// pipeline consulted anything ambient, the payloads would diverge.
		const route = makeDeps();
		const worker = makeDeps();
		const first = await submitEncodingJob(PLAN, route.deps);
		const second = await submitEncodingJob(PLAN, worker.deps);
		expect(first.ok).toBe(true);
		expect(second.ok).toBe(true);
		expect(route.created).toHaveLength(1);
		expect(worker.created).toHaveLength(1);
		// Deep-equal INCLUDING the compiled step log — the orchestrator
		// replays this; divergence here is two different encodings.
		expect(route.created[0]).toEqual(worker.created[0]);
		expect(route.created[0]?.status).toBe("QUEUED");
		expect(route.created[0]?.totalSteps).toBeGreaterThan(5);
		expect(route.created[0]?.doneSteps).toBe(0);
	});

	it("stamps template provenance when passed, nulls when not (ledger #109)", async () => {
		const withProv = makeDeps({
			provenance: {
				presetId: "11111111-2222-4333-8444-555555555555",
				presetRevision: 3,
			},
		});
		const without = makeDeps();
		await submitEncodingJob(PLAN, withProv.deps);
		await submitEncodingJob(PLAN, without.deps);
		expect(withProv.created[0]?.presetId).toBe(
			"11111111-2222-4333-8444-555555555555",
		);
		expect(withProv.created[0]?.presetRevision).toBe(3);
		// Explicit nulls, not absent keys — the create payload is pinned and a
		// Prisma create with an absent column is the same write, but the pin
		// keeps every caller honest about the full shape.
		expect(without.created[0]?.presetId).toBeNull();
		expect(without.created[0]?.presetRevision).toBeNull();
	});

	it("enqueues under the created row id (BullMQ dedup contract)", async () => {
		const { deps, enqueued } = makeDeps();
		const outcome = await submitEncodingJob(PLAN, deps);
		expect(outcome.ok).toBe(true);
		if (outcome.ok) {
			expect(enqueued).toEqual([outcome.id]);
		}
	});

	it("refuses garbage with PARSE before any IO", async () => {
		const { deps, created } = makeDeps();
		const outcome = await submitEncodingJob({ nope: 1 }, deps);
		expect(outcome).toMatchObject({ ok: false, code: "PARSE" });
		expect(created).toHaveLength(0);
		expect(deps.recordEgress).not.toHaveBeenCalled();
	});

	it("refuses a plan without an account id BEFORE the egress record (route order)", async () => {
		const { deps, created } = makeDeps();
		const outcome = await submitEncodingJob(FIXTURE, deps);
		expect(outcome).toMatchObject({ ok: false, code: "NO_ACCOUNT_ID" });
		expect(deps.recordEgress).not.toHaveBeenCalled();
		expect(created).toHaveLength(0);
	});

	it("refuses a missing account BEFORE validation and egress — the defaults must exist to be validated (ledger #139(e))", async () => {
		// This test used to pin the OPPOSITE order (egress filed first).
		// #139(e) inverted it: account defaults are injected BEFORE
		// validation so the injected values are validated, which requires
		// the account load up front — and an egress record for a submission
		// that named no real account would have audited a plan that could
		// never be submitted in that shape.
		const { deps, created } = makeDeps({
			loadAccountDefaults: async () => null,
		});
		const outcome = await submitEncodingJob(PLAN, deps);
		expect(outcome).toMatchObject({ ok: false, code: "ACCOUNT_MISSING" });
		expect(deps.recordEgress).not.toHaveBeenCalled();
		expect(created).toHaveLength(0);
	});

	it("an enqueue failure marks the row failed THEN rethrows (retry-recoverable)", async () => {
		const { deps, failed } = makeDeps({
			enqueue: async () => {
				throw new Error("redis gone");
			},
		});
		await expect(submitEncodingJob(PLAN, deps)).rejects.toThrow("redis gone");
		expect(failed).toEqual(["job-1"]);
	});

	it("retains the observed job ID without claiming queue acknowledgement when the consumer won the race", async () => {
		const { deps, created } = makeDeps({
			enqueue: async () => {
				throw new Error("ack lost");
			},
			markEnqueueFailed: async () => "retained" as const,
		});
		await expect(submitEncodingJob(PLAN, deps)).resolves.toMatchObject({
			ok: true,
			id: "job-1",
			enqueueConfirmed: false,
		});
		expect(created).toHaveLength(1);
	});

	it("injects account defaults into the PERSISTED plan (replay carries them)", async () => {
		const { deps, created } = makeDeps({
			loadAccountDefaults: async () => ({
				defaults: { fallbackRegions: ["AWS_EU_WEST_1"] },
			}),
		});
		await submitEncodingJob(PLAN, deps);
		expect(created[0]?.plan.bitmovin.fallbackCloudRegions).toEqual([
			"AWS_EU_WEST_1",
		]);
	});
});

describe("File QC and stored delivery commitments", () => {
	const presetId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
	const candidate = encodingPlanSchema.parse(PLAN);
	const constraints = [
		{
			requirement: "Accepted plan name",
			path: "name",
			expect: { eq: candidate.name },
		},
	];
	const usedPreset = {
		...candidate,
		delivery: { specId: presetId.toUpperCase(), onDeviation: "REFUSE" },
	};
	const preset = {
		id: presetId,
		name: "Delivery template",
		spec: { constraints },
	};

	it("resolves the organization's preset UUID and retains the commitment", async () => {
		const load = vi.fn(async () => preset);
		const t = makeDeps({ loadDeliveryPreset: load });
		expect(await submitEncodingJob(usedPreset, t.deps)).toMatchObject({
			ok: true,
		});
		expect(load).toHaveBeenCalledExactlyOnceWith(presetId);
		expect(t.created[0]?.plan.delivery).toEqual(usedPreset.delivery);
	});

	it.each([
		"REFUSE",
		"WARN",
	] as const)("evaluates the stored plan constraints in %s mode", async (onDeviation) => {
		const t = makeDeps({ loadDeliveryPreset: async () => preset });
		const outcome = await submitEncodingJob(
			{
				...usedPreset,
				name: "Deviating candidate",
				delivery: { specId: presetId, onDeviation },
			},
			t.deps,
		);
		if (onDeviation === "REFUSE") {
			expect(outcome).toMatchObject({ ok: false, code: "DELIVERY_DEVIATION" });
			expect(t.enqueued).toEqual([]);
		} else {
			expect(outcome).toMatchObject({
				ok: true,
				issues: expect.arrayContaining([
					expect.objectContaining({
						code: "PLAN_DELIVERY_DEVIATION",
						level: "warning",
					}),
				]),
			});
			expect(t.created[0]?.deliveryWarnings).toEqual([
				expect.objectContaining({
					code: "PLAN_DELIVERY_DEVIATION",
					level: "warning",
				}),
			]);
			expect(t.deps.recordEgress).toHaveBeenCalledWith(
				expect.arrayContaining([
					expect.objectContaining({
						code: "PLAN_DELIVERY_DEVIATION",
						level: "warning",
					}),
				]),
				ACCOUNT_ID,
			);
		}
	});

	it("keeps the saved refusal headline compact and retains every issue", async () => {
		const failedConstraints = Array.from({ length: 6 }, (_, index) => ({
			requirement: `Requirement ${index}`,
			path: "name",
			expect: { eq: `Different name ${index}` },
		}));
		const t = makeDeps({
			loadDeliveryPreset: async () => ({
				...preset,
				spec: { constraints: failedConstraints },
			}),
		});
		expect(await submitEncodingJob(usedPreset, t.deps)).toMatchObject({
			ok: false,
			code: "DELIVERY_DEVIATION",
			message: "Plan does not meet the saved delivery specification",
			issues: failedConstraints.map(() => ({
				code: "PLAN_DELIVERY_DEVIATION",
				level: "error",
				message: "Delivery requirement at name was not satisfied",
				path: "name",
			})),
		});
		expect(t.created).toEqual([]);
		expect(t.enqueued).toEqual([]);
	});

	it("refuses corrupted saved spec metadata even when plan deviations are advisory", async () => {
		const t = makeDeps({
			loadDeliveryPreset: async () => ({
				...preset,
				spec: { constraints, formatVersion: 2, artifactConstraints: [] },
			}),
		});
		const outcome = await submitEncodingJob(
			{
				...candidate,
				delivery: { specId: presetId, onDeviation: "WARN" },
			},
			t.deps,
		);
		expect(outcome).toMatchObject({
			ok: false,
			code: "DELIVERY_DEVIATION",
			issues: [expect.objectContaining({ code: "PLAN_DELIVERY_SPEC_INVALID" })],
		});
		expect(t.created).toEqual([]);
	});

	it("refuses an unavailable stored UUID even when plan deviations are advisory", async () => {
		const t = makeDeps({ loadDeliveryPreset: async () => null });
		const outcome = await submitEncodingJob(
			{
				...candidate,
				delivery: { specId: presetId, onDeviation: "WARN" },
			},
			t.deps,
		);
		expect(outcome).toMatchObject({
			ok: false,
			code: "DELIVERY_DEVIATION",
			issues: [
				expect.objectContaining({
					code: "PLAN_DELIVERY_SPEC_UNKNOWN",
					level: "error",
				}),
			],
		});
		expect(t.created).toEqual([]);
		expect(t.enqueued).toEqual([]);
	});

	it("retains a historical delivery commitment without consulting the current preset", async () => {
		const load = vi.fn(async () => null);
		const t = makeDeps({
			loadDeliveryPreset: load,
			skipDeliveryCommitment: true,
		});
		expect(await submitEncodingJob(usedPreset, t.deps)).toMatchObject({
			ok: true,
		});
		expect(load).not.toHaveBeenCalled();
	});

	it("parses the File QC contract and refuses execution before admission side effects", async () => {
		const plan = encodingPlanSchema.parse({
			...candidate,
			qc: { vmaf: false, fileQc: { profileId: presetId } },
		});
		expect(plan.qc?.fileQc).toEqual({
			profileId: presetId,
			onFail: "MARK_ONLY",
			compareWithSource: true,
		});
		expect(candidate.qc).toBeUndefined();
		const loadAccount = vi.fn(async () => ({ defaults: {} }));
		const t = makeDeps({
			loadAccountDefaults: loadAccount,
			skipDeliveryCommitment: true,
		});
		expect(await submitEncodingJob(plan, t.deps)).toMatchObject({
			ok: false,
			code: "FILE_QC_UNAVAILABLE",
		});
		expect(loadAccount).not.toHaveBeenCalled();
		expect(t.deps.recordEgress).not.toHaveBeenCalled();
		expect(t.created).toEqual([]);
	});
});

const SOURCE_CREDENTIAL = "00000000-0000-4000-8000-000000000010";
const STAGING_CREDENTIAL = "00000000-0000-4000-8000-000000000011";
const DELIVERY_CREDENTIAL = "00000000-0000-4000-8000-000000000012";
const ORGANIZATION = "00000000-0000-4000-8000-000000000013";

const singleFilePlan = {
	planVersion: 1,
	name: "Qualified file",
	bitmovin: { accountId: ACCOUNT_ID },
	inputs: [
		{
			key: "source",
			kind: "S3",
			bucket: "source-media",
			credentialId: SOURCE_CREDENTIAL,
		},
	],
	outputs: [
		{
			key: "delivery",
			kind: "S3",
			bucket: "delivery-media",
			credentialId: DELIVERY_CREDENTIAL,
		},
	],
	ingest: [
		{
			key: "picture",
			inputKey: "source",
			inputPath: "source.mp4",
			selectionMode: "VIDEO_RELATIVE",
		},
		{
			key: "sound",
			inputKey: "source",
			inputPath: "source.mp4",
			selectionMode: "AUDIO_RELATIVE",
		},
	],
	renditions: [
		{
			key: "picture",
			ingestKey: "picture",
			codec: "H264",
			height: 720,
			bitrate: 2_000_000,
		},
		{
			key: "sound",
			ingestKey: "sound",
			codec: "AAC",
			bitrate: 128_000,
			rate: 48_000,
		},
	],
	muxings: [
		{
			key: "mp4",
			kind: "MP4",
			streamKey: "picture",
			additionalStreamKeys: ["sound"],
			filename: "deliver.mp4",
			destination: {
				outputKey: "delivery",
				path: "/finished/",
				acl: "PRIVATE",
			},
		},
	],
	generation: { timing: "POST_ENCODING" },
	qc: { vmaf: false, fileQc: { onFail: "BLOCK_PUBLISH" } },
} satisfies EncodingPlanInput;

const qualifiedAdmission: FileQcPublicationAdmission = {
	staging: {
		orgId: ORGANIZATION,
		credentialId: STAGING_CREDENTIAL,
		object: {
			namespaceId: "s3:aws",
			bucket: "private-staging",
			key: "bitovp-file-qc-staging/encode.mp4",
		},
	},
	stagingOwnerAccountId: "100000000001",
	destination: {
		orgId: ORGANIZATION,
		credentialId: DELIVERY_CREDENTIAL,
		object: {
			namespaceId: "s3:aws",
			bucket: "delivery-media",
			key: "finished/deliver.mp4",
		},
	},
	destinationOwnerAccountId: "100000000002",
	referenceReportId: "00000000-0000-4000-8000-000000000014",
	referenceTarget: {
		orgId: ORGANIZATION,
		credentialId: SOURCE_CREDENTIAL,
		namespaceId: "s3:aws",
		bucket: "source-media",
		key: "source.mp4",
		objectVersion: "a".repeat(64),
		sha256: "b".repeat(64),
		profileDigest: "c".repeat(64),
		algorithmVersion: "file-qc-v1",
	},
	outputToReferenceOffsetSeconds: { num: 0, den: 1 },
	profileSnapshot: {
		formatVersion: 1,
		rules: { formatVersion: 1, standardProfile: "STANDARD_FULL_GUARD" },
	},
	presetRevision: null,
	algorithmVersion: "file-qc-v1",
};

describe("submitFileQcEncodingJob", () => {
	it("acknowledges a durable admission with unconfirmed Redis delivery", async () => {
		const unavailable = new Error("Redis delivery was unconfirmed");
		const enqueue = vi.fn(async () => {
			throw unavailable;
		});
		const t = makeDeps({ enqueue });
		const createAdmittedJob = vi.fn(async (_data: EncodingJobCreateData) => ({
			id: "admitted-job",
		}));

		await expect(
			submitFileQcEncodingJob(singleFilePlan, qualifiedAdmission, {
				...t.deps,
				createAdmittedJob,
			}),
		).resolves.toMatchObject({
			ok: true,
			id: "admitted-job",
			enqueueConfirmed: false,
		});
		expect(createAdmittedJob).toHaveBeenCalledOnce();
		expect(createAdmittedJob.mock.calls[0]?.[0].status).toBe("QUEUED");
		expect(enqueue).toHaveBeenCalledExactlyOnceWith("admitted-job");
		expect(t.failed).toEqual([]);
	});

	it("uses ordinary defaults and validation, then queues only the committed staged plan", async () => {
		const t = makeDeps({
			loadAccountDefaults: async () => ({
				defaults: { schedulingPriority: 70 },
			}),
		});
		const createAdmittedJob = vi.fn(
			async (
				_data: EncodingJobCreateData,
				_context: FileQcPublicationAdmission,
			) => ({ id: "admitted-job" }),
		);
		const unqualified = await submitEncodingJob(singleFilePlan, t.deps);
		expect(unqualified).toMatchObject({
			ok: false,
			code: "FILE_QC_UNAVAILABLE",
		});
		expect(
			await submitFileQcEncodingJob(singleFilePlan, qualifiedAdmission, {
				...t.deps,
				createAdmittedJob,
			}),
		).toMatchObject({ ok: true, id: "admitted-job" });
		expect(createAdmittedJob).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				plan: expect.objectContaining({
					bitmovin: expect.objectContaining({ schedulingPriority: 70 }),
					outputs: [expect.objectContaining(singleFilePlan.outputs[0])],
				}),
				status: "QUEUED",
			}),
			qualifiedAdmission,
		);
		const staged = createAdmittedJob.mock.calls[0]?.[0].stepLog;
		expect(staged?.filter((step) => step.kind === "CREATE_OUTPUT_S3")).toEqual([
			expect.objectContaining({
				payload: expect.objectContaining({
					bucketName: "private-staging",
					credentialId: STAGING_CREDENTIAL,
				}),
			}),
		]);
		expect(JSON.stringify(staged)).not.toMatch(
			/delivery-media|finished\/deliver|deliver\.mp4/u,
		);
		expect(t.created).toEqual([]);
		expect(t.enqueued).toEqual(["admitted-job"]);
	});

	it("refuses unsafe or incomplete admission and never queues a declined database write", async () => {
		const t = makeDeps();
		const createAdmittedJob = vi.fn(async () => null);
		const internal = { ...t.deps, createAdmittedJob };
		for (const unsupported of [
			{
				...singleFilePlan,
				qc: { vmaf: false, fileQc: { onFail: "MARK_ONLY" } },
			},
			{
				...singleFilePlan,
				qc: {
					vmaf: false,
					fileQc: { onFail: "BLOCK_PUBLISH", compareWithSource: false },
				},
			},
			{
				...singleFilePlan,
				muxings: [{ ...singleFilePlan.muxings[0], fragmentDuration: 2 }],
			},
		]) {
			expect(
				await submitFileQcEncodingJob(
					unsupported,
					qualifiedAdmission,
					internal,
				),
			).toMatchObject({ ok: false, code: "FILE_QC_UNAVAILABLE" });
		}
		expect(
			await submitFileQcEncodingJob(
				singleFilePlan,
				{ ...qualifiedAdmission, stagingOwnerAccountId: "" },
				internal,
			),
		).toMatchObject({ ok: false, code: "FILE_QC_UNAVAILABLE" });
		expect(createAdmittedJob).not.toHaveBeenCalled();
		expect(t.deps.recordEgress).not.toHaveBeenCalled();
		expect(
			await submitFileQcEncodingJob(
				singleFilePlan,
				qualifiedAdmission,
				internal,
			),
		).toMatchObject({ ok: false, code: "FILE_QC_UNAVAILABLE" });
		expect(createAdmittedJob).toHaveBeenCalledOnce();
		expect(t.created).toEqual([]);
		expect(t.enqueued).toEqual([]);
	});
});

describe("LOCAL/AUTO submission guard", () => {
	it("blocks exactly the active local automatic measurements", () => {
		const executions = [
			undefined,
			{ backend: "LOCAL" },
			{ backend: "LOCAL", localMode: "AUTO" },
			{ backend: "LOCAL", localMode: "CPU" },
			{ backend: "CLOUD", profileId: "test", budgetUsd: 3 },
		] as const;
		fc.assert(
			fc.property(
				fc.constantFrom(undefined, false, true),
				fc.boolean(),
				fc.boolean(),
				fc.boolean(),
				fc.constantFrom(...executions),
				(gpu, vmaf, psnr, banding, execution) => {
					const plan = {
						qc: { vmaf, psnr, banding, execution, model: "vmaf_v0.6.1" },
					};
					const refused =
						gpu === false &&
						(vmaf || psnr || banding) &&
						execution === executions[2];
					const issue = planLocalGpuDisabledIssue(plan, gpu);
					expect(issue?.code).toBe(refused ? "LOCAL_GPU_DISABLED" : undefined);
				},
			),
			{ numRuns: 256 },
		);
	});
	it.each([
		undefined,
		true,
		false,
	])("applies the same gate before egress for new, preset, rerun and Watch admissions (gpu %s)", async (localGpuEnabled) => {
		const plan = {
			...PLAN,
			qc: { vmaf: true, execution: { backend: "LOCAL", localMode: "AUTO" } },
		};
		for (const mode of [
			{},
			{ skipDeliveryCommitment: true },
			{ provenance: { presetId: ACCOUNT_ID, presetRevision: 3 } },
		]) {
			const t = makeDeps({ ...mode, localGpuEnabled });
			const outcome = await submitEncodingJob(plan, t.deps);
			if (localGpuEnabled === false) {
				expect(outcome).toMatchObject({
					ok: false,
					code: "LOCAL_GPU_DISABLED",
				});
				expect(t.deps.recordEgress).not.toHaveBeenCalled();
				expect(t.created).toHaveLength(0);
				expect(t.enqueued).toHaveLength(0);
			} else {
				expect(outcome.ok).toBe(true);
				expect(t.created).toHaveLength(1);
				expect(t.enqueued).toHaveLength(1);
			}
		}
	});
});
