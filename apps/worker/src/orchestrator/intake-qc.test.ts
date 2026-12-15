import { randomUUID } from "node:crypto";
import {
	compilePlan,
	encodingPlanSchema,
	FILE_QC_ALGORITHM_VERSION,
	initStepLog,
	intakeQcSource,
	redactSecrets,
	redactStepRequest,
	verificationRequestSha256,
} from "@bitovp/core";
import {
	type AppPrismaClient,
	parseFileQcProfileSnapshot,
	readIntakeQc,
	TENANT_ORGANIZATION,
} from "@bitovp/db";
import { fileQcStorageNamespace } from "@bitovp/storage";
import { afterEach, describe, expect, it, vi } from "vitest";
import fixture from "../../../../packages/core/src/plan/__fixtures__/fixed-bitrate-hls-on-aws.plan.json";
import { evaluateFileQcSignals } from "../file-qc/evaluate-signals";
import { createFileQcParser } from "../file-qc/parser";
import { normalizeFileQcStructure } from "../file-qc/structure";
import { createEncodingInputCapture } from "../library/input-capture";
import { type ExecutorContext, executeStep } from "./executor";
import { verifyEncodingIntake, verifyIntakeQcJournal } from "./intake-qc";
import type { SdkOps } from "./sdk-ops";

const store = vi.hoisted(() => ({
	endpoint: vi.fn(async () => {}),
	head: vi.fn(),
	dispose: vi.fn(),
}));
vi.mock("@bitovp/storage", async (original) => ({
	...(await original<typeof import("@bitovp/storage")>()),
	assertGenericS3ObjectEndpointAllowed: store.endpoint,
	createBrowserForCredential: () => ({
		headObject: store.head,
		dispose: store.dispose,
	}),
}));
const config = {
	baseUrl: "https://capture.example.test",
	secret: "test-fixture-signed-gateway-only-0123456789",
};
const organizationId = randomUUID();
const jobId = randomUUID();
const encodingId = randomUUID();
const sourceIdentity = {
	versionId: "locked-1",
	etag: '"original"',
	size: 4200,
};
const sha256 = "b".repeat(64);

async function setup(
	provider: "GENERIC_S3" | "AWS_S3" = "GENERIC_S3",
	aisa = false,
) {
	vi.stubEnv("BITOVP_CAPTURE_INPUT_BASE_URL", config.baseUrl);
	vi.stubEnv("BITOVP_CAPTURE_INPUT_SECRET", config.secret);
	vi.stubEnv("STORAGE_ENDPOINT_ALLOWED_HOSTS", "storage.example.test");
	store.head.mockResolvedValue(sourceIdentity);
	const plan = encodingPlanSchema.parse({
		...fixture,
		...(aisa
			? {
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
				}
			: {}),
		inputs: fixture.inputs.map((input) => ({
			...input,
			kind: provider === "AWS_S3" ? "S3" : "GENERIC_S3",
		})),
	});
	const source = intakeQcSource(plan);
	if (!source) throw new Error("Missing fixture");
	const { credentialId, bucket, objectKey } = source;
	const credential = {
		provider,
		config:
			provider === "AWS_S3"
				? { region: "us-east-1" }
				: { host: "storage.example.test" },
		secret: {},
	};
	const namespaceId = fileQcStorageNamespace(credential);
	const profileSnapshot = parseFileQcProfileSnapshot({
		formatVersion: 1,
		rules: { formatVersion: 1, standardProfile: "FULL_SIGNAL_REVIEW" },
	});
	const target = {
		orgId: organizationId,
		credentialId,
		namespaceId,
		bucket,
		key: objectKey,
		objectVersion: verificationRequestSha256(sourceIdentity),
		sha256,
		profileDigest: profileSnapshot.profileDigest,
		algorithmVersion: FILE_QC_ALGORITHM_VERSION,
	};
	// Exercise the worker's own structure, parser and serialized report shapes.
	const structure = normalizeFileQcStructure(
		{
			format: { format_name: "mov", duration: "12" },
			program_version: { version: "7.1" },
			streams: [
				{
					index: 0,
					codec_type: "video",
					codec_name: "h264",
					height: 180,
					width: 320,
					avg_frame_rate: "25/1",
				},
				{
					index: 1,
					codec_type: "audio",
					codec_name: "aac",
					sample_rate: "48000",
					channels: 2,
				},
			],
		},
		{
			media: {
				track: [
					{ "@type": "General", Format: "MPEG-4" },
					{ "@type": "Audio", Format: "AAC" },
				],
			},
		},
	);
	const parser = createFileQcParser({
		videoTracks: [0],
		audioTracks: [{ stream: 1, isDolbyE: false }],
		durationMs: 12000,
		requireActiveArea: true,
		requireExactVideoEnd: true,
	});
	parser.writeStderr(
		[
			"[idet@v0 @ 0x2] [info] Repeated Fields: Neither: 300 Top: 0 Bottom: 0",
			"[idet@v0 @ 0x2] [info] Multi frame detection: TFF: 0 BFF: 0 Progressive: 300 Undetermined: 0",
			"[activeareadetect@v0 @ 0x3] [info] pts:0 tb=1/25 size=320x180 active=320:180:0:0",
			"[tpad@v0 @ 0x4] [info] Decoded video frame end: pts=300 tb=1/25",
			"",
		].join("\n"),
	);
	parser.writeStderr(
		"[ebur128@a0 @ 0x1] [info] Summary:\n  Integrated loudness:\n    I: -23.0 LUFS\n\n  Loudness range:\n    LRA: 3 LU\n\n  True peak:\n    Peak: -4 dBFS\n",
	);
	parser.writeProgress("out_time_us=12000000\nprogress=end\n");
	const observedVideoTimeline = {
		clock: "FILTER_PRESENTATION" as const,
		streamIndex: 0,
		timeBase: { num: 1, den: 25 },
		frameCount: 300,
		firstPts: 0,
		lastPts: 299,
		cadenceTicks: 1,
	};
	const report = await evaluateFileQcSignals({
		profile: profileSnapshot.rules,
		structure,
		artifactConstraints: [],
		signal: new AbortController().signal,
		analysis: parser.finish(),
		direction: "INTAKE",
		requiresSignals: true,
		observedVideoTimeline,
	});
	const row = {
		...report,
		id: randomUUID(),
		organizationId,
		credentialId,
		namespaceId,
		bucket,
		objectKey,
		direction: "INTAKE",
		mode: "FULL",
		status: "FINISHED",
		createdAt: new Date(100),
		finishedAt: new Date(500),
		cancelRequestedAt: null,
		profileSnapshot,
		sourceIdentity,
		targetSha256: sha256,
		targetBytes: 4200n,
		qcProfileId: null,
		qcProfileRevision: null,
		provenance: {
			target,
			runtime: { ...structure.tools, ffmpegVersion: "7.1" },
		},
		structuralProbe: { ...structure, observedVideoTimeline },
	};
	const receipts: Array<{ id: string; proofHash: string; proof: unknown }> = [];
	const prisma = {
		[TENANT_ORGANIZATION]: organizationId,
		$transaction: vi.fn(async (run: (tx: unknown) => unknown) =>
			run({ fileQcJob: { findFirst: async () => row } }),
		),
		appSetting: {
			findUnique: vi.fn(async () => ({ value: { qcVmaf: true } })),
		},
		encodingJob: {
			findUnique: vi.fn(async () => ({
				id: jobId,
				organizationId,
				bitmovinEncodingId: encodingId,
				plan,
			})),
		},
		libraryEvidenceReceipt: {
			findMany: vi.fn(async () => receipts),
			create: vi.fn(async ({ data }) => {
				receipts.push(data);
				return data;
			}),
		},
	} as unknown as AppPrismaClient;
	const result = await readIntakeQc(prisma, source);
	expect(result.status).toBe("PASSED");
	if (result.status !== "PASSED") throw new Error(result.status);
	plan.intakeQc = result.selection;
	const entries = initStepLog(compilePlan(plan));
	const sdk = {
		createHttpsInput: vi.fn(async () => randomUUID()),
		createIngestInputStream: vi.fn(async () => randomUUID()),
	};
	const capture = createEncodingInputCapture({
		prisma,
		browserFor: vi.fn(),
		config,
	});
	const ctx: ExecutorContext = {
		sdk: sdk as unknown as SdkOps,
		ids: new Map(),
		resolveCredential: vi.fn(async () => credential),
		poll: { timeoutMs: 1000, intervalMs: 100, sleep: async () => {} },
		captureIngestInput: async (request) =>
			capture({
				...request,
				sdk: ctx.sdk,
				organizationId,
				jobId,
				checkpoint: async () => {},
			}),
	};
	const check = (beforeStart: boolean) =>
		verifyEncodingIntake({
			prisma,
			resolveCredential: ctx.resolveCredential,
			jobId,
			organizationId,
			plan,
			entries,
			beforeStart,
		});
	const ingest = entries.filter(
		(op) => op.kind === "CREATE_INGEST_INPUT_STREAM",
	);
	async function provision() {
		for (const entry of entries) {
			if (entry.kind === "CREATE_ENCODING") {
				entry.resourceId = encodingId;
				entry.status = "DONE";
				ctx.ids.set(entry.step, encodingId);
			}
			if (entry.kind === "CREATE_INGEST_INPUT_STREAM") {
				const step = await executeStep(entry, ctx);
				entry.status = "DONE";
				entry.resourceId = step.resourceId;
				entry.request = redactStepRequest(entry, step.request, entries);
				entry.response = redactSecrets(step.response);
			}
		}
	}
	return { check, entries, ctx, row, plan, ingest, provision, receipts, sdk };
}
afterEach(() => {
	vi.unstubAllEnvs();
	vi.clearAllMocks();
});
describe("pre-charge intake QC", () => {
	it.each([
		"AWS_S3",
		"GENERIC_S3",
	] as const)("pins both streams from the measured %s object and rechecks immediately before START", async (provider) => {
		const t = await setup(provider);
		await t.check(false);
		await t.provision();
		await t.check(true);
		expect(t.ingest).toHaveLength(2);
		expect(t.receipts).toHaveLength(2);
		expect(t.sdk.createIngestInputStream).toHaveBeenCalledTimes(2);
		expect(store.head).toHaveBeenCalledTimes(2);
		expect(store.dispose).toHaveBeenCalledTimes(2);
		expect(store.endpoint).toHaveBeenCalledTimes(
			provider === "GENERIC_S3" ? 2 : 0,
		);
		expect(JSON.stringify(t.entries)).not.toContain(config.secret);
		for (const receipt of t.receipts)
			expect(receipt.proof).toMatchObject({
				profile: "PINNED_QC_INPUT_V1",
				provider,
				selection: t.plan.intakeQc,
				storage: {
					expect: {
						etag: sourceIdentity.etag,
						versionId: sourceIdentity.versionId,
					},
				},
			});
		store.head.mockResolvedValueOnce({
			...sourceIdentity,
			versionId: "replaced",
		});
		await expect(t.check(true)).rejects.toThrow("Input QC");
		t.row.status = "CANCELED";
		await expect(t.check(true)).rejects.toThrow("Input QC");
	});
	it("revalidates pinned Generic S3 streams for an AISA-enabled START", async () => {
		const t = await setup("GENERIC_S3", true);
		await t.check(false);
		await t.provision();
		await t.check(true);
		expect(t.receipts).toHaveLength(2);
		store.head.mockResolvedValueOnce({
			...sourceIdentity,
			versionId: "replaced",
		});
		await expect(t.check(true)).rejects.toThrow("Input QC");
	});
	it("fails on a missing or modified proof, a direct input fallback, or an untrusted journal", async () => {
		const t = await setup();
		const first = t.ingest[0];
		if (!first) throw new Error("Missing ingest");
		await expect(t.check(true)).rejects.toThrow("Input QC");
		await t.provision();
		await expect(
			executeStep(first, { ...t.ctx, captureIngestInput: undefined }),
		).rejects.toThrow("INPUT_QC_CAPTURE_REQUIRED");
		const original = first.request;
		first.request = { ...(original as object), position: 1 };
		await expect(t.check(true)).rejects.toThrow("Input QC");
		first.request = original;
		const receipt = t.receipts[0];
		if (!receipt) throw new Error("Missing receipt");
		receipt.proofHash = "a".repeat(64);
		await expect(t.check(true)).rejects.toThrow("Input QC");
		first.payload.requireIntakeQcCapture = false;
		expect(() => verifyIntakeQcJournal(t.plan, t.entries)).toThrow("Input QC");
	});
	it("refuses a blocked Generic S3 endpoint, gateway misconfiguration before any SDK call", async () => {
		const t = await setup();
		store.endpoint.mockRejectedValueOnce(new Error("storage location"));
		await expect(t.check(false)).rejects.toThrow("Input QC");
		vi.stubEnv("BITOVP_CAPTURE_INPUT_SECRET", "");
		await expect(t.check(false)).rejects.toThrow("Input QC");
		expect(store.head).not.toHaveBeenCalled();
		expect(t.sdk.createHttpsInput).not.toHaveBeenCalled();
	});
});
