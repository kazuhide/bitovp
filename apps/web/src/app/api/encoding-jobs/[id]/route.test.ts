import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	compilePlan,
	curlForStep,
	encodingPlanSchema,
	objectInputReceipts,
} from "@bitovp/core";
import { buildPlan, tryImportPresetIntoWizard } from "@bitovp/core/wizard";
import { beforeEach, describe, expect, it, vi } from "vitest";

const readEncodingObservations = vi.hoisted(() => vi.fn(async () => new Map()));
vi.mock("@/lib/server/encoding-observation", () => ({
	readEncodingObservations,
}));
const findUnique = vi.fn();
const jobUpdate = vi.fn();
const mergeSnapshot = vi.fn();
const clientFor = vi.fn();
const credentialFindMany = vi.fn();
const fileQcFindFirst = vi.fn();
const settingFindUnique = vi.fn();
const authenticatedTenant = vi.fn();

vi.mock("@/lib/server/bitmovin", () => ({
	bitmovinClientForAccount: (...args: unknown[]) => clientFor(...args),
}));
vi.mock("@bitovp/db", async (orig) => ({
	...(await orig<Record<string, unknown>>()),
	mergeEncodingJobSnapshot: (...args: unknown[]) => mergeSnapshot(...args),
}));
const jobDeleteMany = vi.fn();
const vmafDeleteMany = vi.fn();
const vmafFindFirst = vi.fn();
const vmafCount = vi.fn();
const auditCreate = vi.fn();
const lockJob = vi.fn();
const snapshotJobs = vi.fn();
const findCapturedSource = vi.fn();

// Interactive $transaction: invoke the callback with a tx exposing the same
// model methods the route uses (vmafJob.count/deleteMany, encodingJob.deleteMany).
const tx = {
	libraryEvidenceReceipt: { count: vi.fn(async () => 0) },
	$queryRaw: lockJob,
	librarySource: { findUnique: findCapturedSource },
	vodClipOperation: {
		deleteMany: vi.fn(async () => ({ count: 0 })),
	},
	vmafJob: { deleteMany: vmafDeleteMany, count: vmafCount },
	encodingJob: { deleteMany: jobDeleteMany, findMany: snapshotJobs },
};
const $transaction = vi.fn((cb: (t: typeof tx) => Promise<unknown>) => cb(tx));

vi.mock("@/lib/server/context", () => ({
	getServerContext: () => ({
		tenant: authenticatedTenant(),
		prisma: {
			appSetting: { findUnique: settingFindUnique },
			fileQcJob: { findFirst: fileQcFindFirst },
			libraryEvidenceReceipt: { count: vi.fn(async () => 0) },
			vodClipOperation: { findMany: vi.fn(async () => []) },
			encodingJob: { findUnique, deleteMany: jobDeleteMany, update: jobUpdate },
			credential: { findMany: credentialFindMany },
			vmafJob: {
				deleteMany: vmafDeleteMany,
				findFirst: vmafFindFirst,
				count: vmafCount,
			},
			auditLog: { create: auditCreate },
			$transaction,
		},
	}),
}));

import { DELETE, GET } from "./route";

const JOB_ID = "00000000-0000-4000-8000-0000000000aa";

function ctx(id: string) {
	return { params: Promise.resolve({ id }) };
}
function delReq() {
	return new Request(`http://test/api/encoding-jobs/${JOB_ID}`, {
		method: "DELETE",
	});
}

it("round-trips a literal S3 caption key through Viewer detail and Copy and Edit with a historical receipt", async () => {
	const inputPath = "archive/scene.ts?key=wide";
	const unsafe = "/private/scene.ts?key=PRIVATE_FIXTURE";
	const fixture = JSON.parse(
		readFileSync(
			join(
				__dirname,
				"../../../../../../../packages/core/src/plan/__fixtures__/fixed-bitrate-hls-vtt-on-aws.plan.json",
			),
			"utf8",
		),
	);
	const { fileType: _, ...file } = fixture.fileStreams[0];
	const plan = encodingPlanSchema.parse({
		...fixture,
		inputs: [
			...fixture.inputs,
			{ key: "web", kind: "HTTPS", host: "media.invalid", name: "Web" },
		],
		fileStreams: [],
		captionStreams: [{ ...file, kind: "CEA608", channel: "CC1", inputPath }],
	});
	const ops = compilePlan(plan);
	const caption = ops.find((op) => op.kind === "CREATE_CEA608_INPUT_STREAM");
	if (!caption) throw Error("missing caption");
	const stored = [
		{
			step: caption.refs?.inputId,
			kind: "CREATE_INPUT_S3",
			resourceId: "s3-input",
			status: "DONE",
			refs: {},
			payload: {},
		},
		{
			...caption,
			status: "DONE",
			resourceId: "caption-id",
			response: { id: "caption-id" },
			request: {
				inputPath,
				metadataInputPath: "scene.json?download=PRIVATE_FIXTURE",
				refs: { encodingId: "enc", inputId: "s3-input" },
			},
		},
	];
	const mixedPlan = {
		...plan,
		ingest: [
			...plan.ingest,
			{
				key: "http-file",
				inputKey: "web",
				selectionMode: "AUTO",
				position: 0,
				inputPath: unsafe,
			},
		],
	};
	findUnique.mockResolvedValueOnce(
		timesRow({ plan: mixedPlan, stepLog: stored }),
	);
	const response = await GET(new Request("http://test"), ctx(JOB_ID));
	const data = await response.json();
	expect(data.plan.captionStreams[0].inputPath).toBe(inputPath);
	expect(data.stepLog[1].request.inputPath).toBe(inputPath);
	expect(data.stepLog[1].payload.inputPath).toBe(inputPath);
	expect(JSON.stringify(data)).not.toContain("PRIVATE_FIXTURE");
	findUnique.mockResolvedValueOnce(timesRow({ plan, stepLog: stored }));
	const copied = await (
		await GET(new Request("http://test"), ctx(JOB_ID))
	).json();
	const imported = tryImportPresetIntoWizard(copied.plan);
	if (!imported.ok) throw Error("Copy & Edit rejected the public plan");
	expect(buildPlan(imported.state).captionStreams?.[0]?.inputPath).toBe(
		inputPath,
	);
});

it("publishes a Dolby object key only for its authored input and fulfilled provider receipt", async () => {
	const path = "///reels:day@night/take.mxf",
		sensitive = "\u0001//fixture:PRIVATE_DOLBY_REFERENCE@local.invalid/take";
	const job = timesRow({
		plan: {
			inputs: [
				{ key: "store", kind: "S3" },
				{ key: "network", kind: "HTTPS" },
			],
			dolbyStreams: [
				{ kind: "VISION", inputKey: "store", videoInputPath: path },
				{ kind: "VISION", inputKey: "network", videoInputPath: path },
			],
		},
		stepLog: [
			{
				step: "input:store",
				kind: "CREATE_INPUT_S3",
				status: "DONE",
				resourceId: "store-id",
			},
			...[
				["store-id", path],
				["other", sensitive],
				["other", path],
			].map(([id, videoInputPath]) => ({
				kind: "CREATE_DOLBY_VISION_INPUT_STREAM",
				status: "DONE",
				resourceId: "vision-id",
				response: { id: "vision-id" },
				refs: { inputId: "input:store" },
				payload: { videoInputPath },
				request: { videoInputPath, refs: { inputId: id } },
			})),
			{
				kind: "CREATE_DOLBY_VISION_INPUT_STREAM",
				status: "DONE",
				resourceId: "vision-id",
				response: { id: "other" },
				refs: { inputId: "input:store" },
				payload: { videoInputPath: path },
				request: { videoInputPath: path, refs: { inputId: "store-id" } },
			},
			{
				kind: "CREATE_DOLBY_VISION_INPUT_STREAM",
				status: "DONE",
				resourceId: "vision-id",
				response: { id: "vision-id" },
				refs: { inputId: "input:store" },
				payload: { videoInputPath: "different" },
				request: { videoInputPath: path, refs: { inputId: "store-id" } },
			},
		],
	});
	findUnique.mockResolvedValueOnce(job);
	const response = await GET(
		new Request(`http://test/api/encoding-jobs/${JOB_ID}`),
		ctx(JOB_ID),
	);
	expect(response.status).toBe(200);
	const body = await response.json();
	expect(
		body.plan.dolbyStreams.map(
			(item: { videoInputPath: string }) => item.videoInputPath,
		),
	).toEqual([path, ""]);
	expect(
		body.stepLog
			.slice(1)
			.map(
				(row: { request: { videoInputPath: string } }) =>
					row.request.videoInputPath,
			),
	).toEqual([path, "[REDACTED]", "[REDACTED]", "[REDACTED]", "[REDACTED]"]);
	expect(JSON.stringify(body)).not.toContain("PRIVATE_DOLBY_REFERENCE");
});

it.each([
	["S3", "reels/take.mxf?auth=review", "[REDACTED]", true],
	[
		"S3",
		"///reels:file@day@night/take.mxf",
		"///reels:[REDACTED]@day@night/take.mxf",
		true,
	],
	["S3", "[REDACTED]", "[REDACTED]", true],
	["HTTPS", "reels/take.mxf?ticket=PRIVATE_ACCESS", "[REDACTED]", false],
	[
		"S3",
		"https://fixture.invalid/take?ticket=PRIVATE_ACCESS",
		"[REDACTED]",
		false,
	],
] as const)("replays only the confirmed public recording returned by job detail (%s, %s)", async (kind, original, actual, available) => {
	const row = timesRow({
		plan: {
			inputs: [{ kind, key: "store" }],
			dolbyStreams: [
				{
					kind: "VISION",
					key: "source",
					inputKey: "store",
					videoInputPath: original,
				},
			],
		},
		stepLog: [
			{
				step: "input:store",
				kind: `CREATE_INPUT_${kind}`,
				status: "DONE",
				resourceId: "in-id",
				response: { id: "in-id" },
				payload: {},
				refs: {},
			},
			{
				step: "dolby:source",
				kind: "CREATE_DOLBY_VISION_INPUT_STREAM",
				status: "DONE",
				resourceId: "dv-id",
				response: { id: "dv-id" },
				refs: { inputId: "input:store", encodingId: "encoding" },
				payload: { videoInputPath: original },
				request: {
					videoInputPath: actual,
					refs: { inputId: "in-id", encodingId: "enc-id" },
				},
			},
		],
	});
	findUnique.mockResolvedValueOnce(row);
	const response = await GET(
		new Request(`http://test/api/encoding-jobs/${JOB_ID}`),
		ctx(JOB_ID),
	);
	expect(response.status).toBe(200);
	const projected = await response.json();
	const result = curlForStep(projected.stepLog[1], {
		plan: projected.plan,
		objectInputs: objectInputReceipts(projected.stepLog),
	});
	expect(result.ok).toBe(available);
	if (result.ok) expect(result.command).toContain(original);
	else expect(JSON.stringify(projected)).not.toContain("PRIVATE_ACCESS");
});

it.each([
	"S3",
	"S3_ROLE_BASED",
])("protects an HTTPS query and preserves the same literal %s object key in the saved plan and resource history", async (storageKind) => {
	const inputPath = "clips/source.mxf?ticket=VIEWER_TEST";
	const inputs = [
		{ key: "storage", kind: storageKind },
		{ key: "web", kind: "HTTPS" },
	];
	findUnique.mockResolvedValueOnce(
		timesRow({
			plan: {
				inputs,
				fileStreams: [
					{ key: "subtitles", inputKey: "storage", fileType: "VTT", inputPath },
				],
				ingest: inputs.map((source) => ({
					key: source.key,
					inputKey: source.key,
					inputPath,
				})),
			},
			stepLog: inputs.flatMap((source) => [
				{
					step: `input:${source.key}`,
					kind: `CREATE_INPUT_${source.kind}`,
					status: "DONE",
					resourceId: source.key,
					response: { id: source.key },
				},
				{
					step: `ingest:${source.key}`,
					kind: "CREATE_INGEST_INPUT_STREAM",
					status: "DONE",
					resourceId: "done",
					response: { id: "done" },
					refs: { inputId: `input:${source.key}` },
					payload: { inputPath },
					request: {
						inputPath,
						refs: { inputId: source.key, encodingId: "enc" },
					},
				},
			]),
		}),
	);
	const response = await GET(
		new Request(`http://test/api/encoding-jobs/${JOB_ID}`),
		ctx(JOB_ID),
	);
	expect(response.status).toBe(200);
	const body = await response.json();
	expect(
		body.plan.ingest.map((r: { inputPath: string }) => r.inputPath),
	).toEqual([inputPath, ""]);
	expect(body.plan.fileStreams[0].inputPath).toBe(inputPath);
	expect(body.plan.withheldSourcePaths).toEqual([
		[{ collection: "ingest", index: 1, field: "inputPath" }],
	]);
	expect(body.stepLog[1].request.inputPath).toBe(inputPath);
	expect(JSON.stringify(body.stepLog[3])).not.toContain("VIEWER_TEST");
});

it.each([
	"https://fixture.invalid/picture.mxf?signature=URL_FIXTURE_PRIVATE",
	"https:/fixture:URL_FIXTURE_PRIVATE@fixture.invalid/picture.mxf",
])("withholds historical HDR object credentials from the viewer plan, native requests, snapshots and echoed errors", async (video) => {
	const metadata = "//fixture:LOGIN_FIXTURE_PRIVATE@fixture.invalid/scene.json";
	const paths = { videoInputPath: video, metadataInputPath: metadata };
	const job = timesRow({
		plan: { hdr10PlusStreams: [{ key: "hdr-key", ...paths }] },
		stepLog: [
			{
				kind: "CREATE_HDR10_PLUS_INPUT_STREAM",
				payload: { ...paths },
				request: { body: paths },
				response: { echo: video, message: "provider?\nkey=NESTED_FIXTURE" },
				error:
					"Reader failed https://fixture.invalid/different?\nkey=STEP_FIXTURE",
			},
			{
				kind: "WAIT_FOR_ENCODING",
				response: {
					messages: [
						"Ready",
						"See https://fixture.invalid/log?sig=WARNING_FIXTURE",
						{ text: "See https://fixture.invalid/other?sig=OBJECT_FIXTURE" },
					],
				},
			},
		],
		snapshots: { debug: metadata },
		error: "Could not read " + video,
	});
	findUnique.mockResolvedValueOnce(job);
	const res = await GET(
		new Request("http://test/api/encoding-jobs/" + JOB_ID),
		ctx(JOB_ID),
	);
	expect(res.status).toBe(200);
	const body = await res.json();
	expect(JSON.stringify(body)).not.toMatch(
		/URL_FIXTURE_PRIVATE|LOGIN_FIXTURE_PRIVATE|STEP_FIXTURE|NESTED_FIXTURE|WARNING_FIXTURE|OBJECT_FIXTURE/,
	);
	expect(body.stepLog[1].response.messages).toEqual([
		"Ready",
		"[withheld]",
		{ text: "[withheld]" },
	]);
	expect(body.plan.hdr10PlusStreams[0]).toMatchObject({
		key: "hdr-key",
		videoInputPath: "",
		metadataInputPath: "",
	});
	expect(job.plan).toEqual({
		hdr10PlusStreams: [{ key: "hdr-key", ...paths }],
	});
});
beforeEach(() => {
	vi.clearAllMocks();
	authenticatedTenant.mockReturnValue(undefined);
	settingFindUnique.mockResolvedValue(null);
	fileQcFindFirst.mockResolvedValue(null);
	lockJob.mockResolvedValue([]);
	snapshotJobs.mockResolvedValue([]);
	findCapturedSource.mockResolvedValue(null);
	vmafDeleteMany.mockResolvedValue({ count: 0 });
	// The guarded parent delete affects 1 row by default (terminal row present).
	jobDeleteMany.mockResolvedValue({ count: 1 });
	// Default: no VMAF report is mid-scoring, so nothing blocks the delete.
	vmafFindFirst.mockResolvedValue(null);
	vmafCount.mockResolvedValue(0);
	auditCreate.mockResolvedValue({});
	credentialFindMany.mockResolvedValue([]);
	jobUpdate.mockResolvedValue({});
	mergeSnapshot.mockResolvedValue(1);
	clientFor.mockResolvedValue(null);
});

/** A row whose enrichment arms are the subject . */
function timesRow(over: Record<string, unknown> = {}) {
	return {
		id: JOB_ID,
		status: "FINISHED",
		plan: {},
		snapshots: null,
		bitmovinEncodingId: "enc-1",
		bitmovinAccountId: "00000000-0000-4000-8000-0000000000bb",
		...over,
	};
}

it("passes the authorized job step log to resolve multiple encodings on detail only", async () => {
	const stepLog = [
		{
			step: "enc-1",
			kind: "CREATE_ENCODING",
			resourceId: "enc-1",
			status: "DONE",
		},
	];
	findUnique.mockResolvedValueOnce(
		timesRow({ bitmovinEncodingId: null, stepLog }),
	);
	const evidence = {
		registered: true,
		stages: [{ encodingId: "enc-1", type: "Encoding", progress: 20 }],
	};
	readEncodingObservations.mockResolvedValueOnce(new Map([[JOB_ID, evidence]]));
	const response = await GET(new Request("http://test"), ctx(JOB_ID));
	expect(readEncodingObservations).toHaveBeenCalledExactlyOnceWith(
		expect.anything(),
		[{ id: JOB_ID, bitmovinEncodingId: null, stepLog }],
	);
	expect((await response.json()).encodingObservation).toEqual(evidence);
});

describe("GET /api/encoding-jobs/[id] File QC publication", () => {
	const organizationId = "00000000-0000-4000-8000-000000000001";
	const reportId = "00000000-0000-4000-8000-000000000002";
	const privateObject = "private-staging/encoded.mp4";
	const url = `http://test/api/encoding-jobs/${JOB_ID}`;
	const step = {
		step: "muxing:output",
		kind: "CREATE_MUXING_MP4",
		status: "DONE",
		payload: { filename: privateObject },
		refs: { outputId: "output:file-qc-staging" },
		request: { outputPath: privateObject },
		response: { path: privateObject },
		error: privateObject,
	};

	it("projects only publication state and a scoped output report for an authorized Viewer", async () => {
		authenticatedTenant.mockReturnValue({ organizationId, role: "VIEWER" });
		settingFindUnique.mockResolvedValue({ value: { qcVmaf: true } });
		fileQcFindFirst.mockResolvedValue({ id: reportId });
		findUnique.mockResolvedValueOnce(
			timesRow({
				organizationId,
				status: "RUNNING",
				fileQcPublicationPhase: "AWAITING_FILE_QC",
				fileQcPublicationReportId: reportId,
				fileQcPublicationContext: { key: privateObject },
				activeFileQcStagingCredentialId: "private-stage-credential",
				activeFileQcDestinationCredentialId: "private-destination-credential",
				activeFileQcIntakeReportId: "private-intake-report",
				fileQcPromotionIntent: { key: privateObject },
				fileQcPublicationReceipt: { key: privateObject },
				stepLog: [step],
				snapshots: { provider: { key: privateObject } },
				error: privateObject,
			}),
		);
		const response = await GET(new Request(url), ctx(JOB_ID));
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(readEncodingObservations).not.toHaveBeenCalled();
		expect(body).not.toHaveProperty("encodingObservation");
		expect(body.fileQcPublication).toEqual({
			phase: "AWAITING_FILE_QC",
			reportId,
		});
		expect(fileQcFindFirst).toHaveBeenCalledExactlyOnceWith({
			where: {
				id: reportId,
				organizationId,
				encodingJobId: JOB_ID,
				direction: "OUTPUT",
			},
			select: { id: true },
		});
		expect(body.playbackLinks).toEqual([]);
		expect(body.stepLog).toEqual([
			{
				step: step.step,
				kind: step.kind,
				status: step.status,
				refs: step.refs,
				payload: {},
			},
		]);
		expect(body.error).toBeNull();
		for (const field of [
			"fileQcPublicationPhase",
			"fileQcPublicationContext",
			"fileQcPromotionIntent",
			"fileQcPublicationReceipt",
			"fileQcPublicationReportId",
			"activeFileQcStagingCredentialId",
			"activeFileQcDestinationCredentialId",
			"activeFileQcIntakeReportId",
		])
			expect(body).not.toHaveProperty(field);
		expect(JSON.stringify(body)).not.toContain(privateObject);
	});

	it.each([
		{
			scenario: "QC disabled",
			qcVmaf: false,
			tenantOrganization: organizationId,
			lookup: false,
		},
		{
			scenario: "wrong tenant",
			qcVmaf: true,
			tenantOrganization: "other-tenant",
			lookup: false,
		},
		{
			scenario: "report no longer retained",
			qcVmaf: true,
			tenantOrganization: organizationId,
			lookup: true,
		},
	])("keeps the state without an inaccessible report when $scenario", async ({
		qcVmaf,
		tenantOrganization,
		lookup,
	}) => {
		authenticatedTenant.mockReturnValue({
			organizationId: tenantOrganization,
			role: "VIEWER",
		});
		settingFindUnique.mockResolvedValue({ value: { qcVmaf } });
		findUnique.mockResolvedValueOnce(
			timesRow({
				organizationId,
				status: "QC_FAILED",
				fileQcPublicationPhase: "BLOCKED",
				fileQcPublicationReportId: reportId,
			}),
		);
		const response = await GET(new Request(url), ctx(JOB_ID));
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body.fileQcPublication).toEqual({
			phase: "BLOCKED",
			reportId: null,
		});
		expect(JSON.stringify(body)).not.toContain(reportId);
		expect(fileQcFindFirst).toHaveBeenCalledTimes(Number(lookup));
	});

	it("does not query File QC for ordinary VOD detail", async () => {
		findUnique.mockResolvedValueOnce(timesRow({ stepLog: [step] }));
		const response = await GET(new Request(url), ctx(JOB_ID));
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body.stepLog).toEqual([step]);
		expect(body).not.toHaveProperty("fileQcPublication");
		expect(fileQcFindFirst).not.toHaveBeenCalled();
		expect(settingFindUnique).not.toHaveBeenCalled();
	});
});

describe("GET /api/encoding-jobs/[id]", () => {
	it("keeps the original actor without exposing the internal Watch recovery guard", async () => {
		findUnique.mockResolvedValueOnce(
			timesRow({ watchSourceDetached: true, createdBy: "legacy-operator" }),
		);
		const res = await GET(
			new Request(`http://test/api/encoding-jobs/${JOB_ID}`),
			ctx(JOB_ID),
		);
		expect(res.status).toBe(200);
		const detail = await res.json();
		expect(detail.createdBy).toBe("legacy-operator");
		expect(detail).not.toHaveProperty("watchSourceDetached");
	});

	it("400s a non-uuid id before touching the DB", async () => {
		const res = await GET(
			new Request("http://test/api/encoding-jobs/nope"),
			ctx("nope"),
		);
		expect(res.status).toBe(400);
		expect(findUnique).not.toHaveBeenCalled();
	});

	it("404s a missing job", async () => {
		findUnique.mockResolvedValueOnce(null);
		const res = await GET(
			new Request(`http://test/api/encoding-jobs/${JOB_ID}`),
			ctx(JOB_ID),
		);
		expect(res.status).toBe(404);
		// Deriving links for a row that does not exist would be a wasted query
		// against a null plan.
		expect(credentialFindMany).not.toHaveBeenCalled();
	});

	it("derives the playback links server-side and returns them with the row", async () => {
		/**
		 * The client used to compute these, which meant fetching every credential
		 * and shipping its config to the browser .
		 */
		const credentialId = "00000000-0000-4000-8000-000000000002";
		findUnique.mockResolvedValueOnce({
			id: JOB_ID,
			status: "FINISHED",
			plan: {
				planVersion: 1,
				name: "j",
				bitmovin: { cloudRegion: "AWS_AP_NORTHEAST_1" },
				generation: { timing: "JUST_IN_TIME" },
				inputs: [
					{ key: "main", kind: "S3", name: "in", bucket: "b", credentialId },
				],
				outputs: [
					{ key: "origin", kind: "S3", name: "out", bucket: "o", credentialId },
				],
				ingest: [
					{
						key: "video",
						inputKey: "main",
						inputPath: "a.mp4",
						position: 0,
						selectionMode: "VIDEO_RELATIVE",
					},
				],
				renditions: [
					{
						key: "v",
						codec: "H264",
						ingestKey: "video",
						height: 360,
						bitrate: 300000,
					},
				],
				muxings: [
					{
						key: "v",
						kind: "FMP4",
						streamKey: "v",
						segmentLength: 4,
						destination: { outputKey: "origin", path: "out/v/" },
					},
				],
				manifests: [
					{
						key: "hls",
						kind: "HLS",
						name: "HLS",
						manifestName: "stream.m3u8",
						destination: {
							outputKey: "origin",
							path: "out/",
							acl: "PUBLIC_READ",
						},
					},
				],
				// `storageSummaries` iterates these unconditionally, so omitting them
				// made it THROW and `credentialRefsForPlan` return `{}` from its catch —
				// my "wiring" assertion was checking the fallback path, and a route that
				// hardcoded `credentialRefs: {}` would have passed it (review finding).
				drm: [],
				thumbnails: [],
				sprites: [],
			},
		});
		credentialFindMany.mockResolvedValue([
			{
				id: credentialId,
				label: "eu-account",
				provider: "AWS_S3",
				config: { region: "eu-west-1" },
				// ON the row, so the no-secret assertion below can actually fail: without
				// it the string could never appear however leaky the implementation, which
				// made that assertion vacuous independently of the path problem above.
				encryptedSecret: "SHOULD-NEVER-APPEAR",
			},
		]);

		const res = await GET(
			new Request(`http://test/api/encoding-jobs/${JOB_ID}`),
			ctx(JOB_ID),
		);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.playbackLinks).toEqual([
			{
				key: "hls",
				kind: "HLS",
				label: "HLS",
				path: "out/stream.m3u8",
				url: "https://o.s3.eu-west-1.amazonaws.com/out/stream.m3u8",
				via: "derived",
			},
		]);
		// The route's OTHER derived field, now on its HAPPY path: the plan above
		// carries every collection `storageSummaries` touches, so the derivation
		// actually runs and this asserts CONTENTS rather than shape.
		expect(body.credentialRefs).toEqual({
			[credentialId]: { label: "eu-account", provider: "AWS_S3" },
		});
		// Load-bearing now: the mocked row carries `encryptedSecret`, so a route that
		// spread the credential row would fail here. It could not before — the row had
		// no such key and the data path never ran.
		expect(JSON.stringify(body)).not.toContain("SHOULD-NEVER-APPEAR");
		expect(JSON.stringify(body)).not.toContain("encryptedSecret");
	});
});

describe("GET …/[id] — encoder-startup enrichment (ledger #166)", () => {
	it("burned stamps short-circuit: no Bitmovin call, the snapshot answers", async () => {
		findUnique.mockResolvedValueOnce(
			timesRow({
				snapshots: {
					encodingTimes: {
						queuedAt: "2026-08-24T00:00:00.000Z",
						runningAt: "2026-08-24T00:09:32.000Z",
					},
				},
			}),
		);
		const res = await GET(
			new Request(`http://test/api/encoding-jobs/${JOB_ID}`),
			ctx(JOB_ID),
		);
		const body = (await res.json()) as {
			encodingTimes?: { queuedAt?: string; runningAt?: string };
		};
		expect(body.encodingTimes?.runningAt).toBe("2026-08-24T00:09:32.000Z");
		expect(clientFor).not.toHaveBeenCalled();
		expect(mergeSnapshot).not.toHaveBeenCalled();
	});

	it("first sight BURNS queuedAt→runningAt into snapshots (C7: Bitmovin purges, the number must not)", async () => {
		findUnique.mockResolvedValueOnce(timesRow());
		clientFor.mockResolvedValueOnce({
			encoding: {
				encodings: {
					get: vi.fn().mockResolvedValue({
						queuedAt: new Date("2026-08-24T00:00:00Z"),
						runningAt: new Date("2026-08-24T00:09:32Z"),
						finishedAt: new Date("2026-08-24T00:19:00Z"),
					}),
				},
			},
		});
		const res = await GET(
			new Request(`http://test/api/encoding-jobs/${JOB_ID}`),
			ctx(JOB_ID),
		);
		const body = (await res.json()) as {
			encodingTimes?: { queuedAt?: string; runningAt?: string };
		};
		expect(body.encodingTimes).toEqual({
			queuedAt: "2026-08-24T00:00:00.000Z",
			runningAt: "2026-08-24T00:09:32.000Z",
			finishedAt: "2026-08-24T00:19:00.000Z",
		});
		// The burn rides mergeEncodingJobSnapshot (jsonb || merge, terminal-
		// only, no @updatedAt bump) — a plain update would re-commit the
		// three traps its docstring records, so update must stay UNCALLED.
		expect(mergeSnapshot).toHaveBeenCalledTimes(1);
		const [, mergeId, patch] = mergeSnapshot.mock.calls[0] as [
			unknown,
			string,
			Record<string, unknown>,
		];
		expect(mergeId).toBe(JOB_ID);
		expect(patch).toEqual({
			encodingTimes: {
				queuedAt: "2026-08-24T00:00:00.000Z",
				runningAt: "2026-08-24T00:09:32.000Z",
				finishedAt: "2026-08-24T00:19:00.000Z",
			},
		});
		expect(jobUpdate).not.toHaveBeenCalled();
	});

	it("an ACTIVE row (QUEUED/RUNNING) never reaches Bitmovin — the 5s detail poll must not become ~120 gets (review-295 S1)", async () => {
		findUnique.mockResolvedValueOnce(timesRow({ status: "RUNNING" }));
		const res = await GET(
			new Request(`http://test/api/encoding-jobs/${JOB_ID}`),
			ctx(JOB_ID),
		);
		expect(res.status).toBe(200);
		expect(clientFor).not.toHaveBeenCalled();
		expect(mergeSnapshot).not.toHaveBeenCalled();
	});

	it("a merge that applies 0 rows is ignored: the GET still carries the number (review-295 N3)", async () => {
		// The terminal-only predicate (a delete racing the window, or a
		// Retry flipping the row back to QUEUED mid-window) makes the merge
		// a no-op — the response must not care, and nothing must pretend
		// the burn landed. (This test's original second half — "the next
		// read re-asks" with call counts — was VACUOUS: the stub never
		// modeled persistence, so the counts measured the stub, not the
		// route; flipping the merge to 1 left everything green. review-295
		// N7, whose own round-2 probe carried the same hole in verbatim.
		// The discriminating half now lives in the next test.)
		findUnique.mockResolvedValue(timesRow());
		mergeSnapshot.mockResolvedValue(0);
		const encGet = vi.fn().mockResolvedValue({
			queuedAt: new Date("2026-08-24T00:00:00Z"),
			runningAt: new Date("2026-08-24T00:09:32Z"),
		});
		clientFor.mockResolvedValue({
			encoding: { encodings: { get: encGet } },
		});
		const first = await GET(
			new Request(`http://test/api/encoding-jobs/${JOB_ID}`),
			ctx(JOB_ID),
		);
		expect(first.status).toBe(200);
		const firstBody = (await first.json()) as {
			encodingTimes?: { runningAt?: string };
		};
		expect(firstBody.encodingTimes?.runningAt).toBe("2026-08-24T00:09:32.000Z");
	});

	it("a burn that APPLIED short-circuits the next read — the pair discriminates stub from route (review-295 N7)", async () => {
		// The stub models persistence this time: the second findUnique is
		// CONFIGURED to return the burned row — the route never inspects the
		// merge's return value (review-297b N1: the two mocks are
		// independent; mergeSnapshot's 1 below is scenery here and the
		// 0-arm is where that return is load-bearing). One Bitmovin call
		// total — a route that stopped trusting burned stamps would make
		// two and fail here, which is exactly what the vacuous version
		// could not detect.
		const fresh = {
			queuedAt: "2026-08-24T00:00:00.000Z",
			runningAt: "2026-08-24T00:09:32.000Z",
		};
		findUnique
			.mockResolvedValueOnce(timesRow())
			.mockResolvedValueOnce(timesRow({ snapshots: { encodingTimes: fresh } }));
		mergeSnapshot.mockResolvedValue(1);
		const encGet = vi.fn().mockResolvedValue({
			queuedAt: new Date("2026-08-24T00:00:00Z"),
			runningAt: new Date("2026-08-24T00:09:32Z"),
		});
		clientFor.mockResolvedValue({
			encoding: { encodings: { get: encGet } },
		});
		const first = await GET(
			new Request(`http://test/api/encoding-jobs/${JOB_ID}`),
			ctx(JOB_ID),
		);
		expect(first.status).toBe(200);
		const second = await GET(
			new Request(`http://test/api/encoding-jobs/${JOB_ID}`),
			ctx(JOB_ID),
		);
		expect(second.status).toBe(200);
		const secondBody = (await second.json()) as {
			encodingTimes?: { runningAt?: string };
		};
		expect(secondBody.encodingTimes?.runningAt).toBe(
			"2026-08-24T00:09:32.000Z",
		);
		expect(encGet).toHaveBeenCalledTimes(1);
		expect(mergeSnapshot).toHaveBeenCalledTimes(1);
	});

	it("a terminal row whose encoding never reached RUNNING (queuedAt only) returns it without burning", async () => {
		findUnique.mockResolvedValueOnce(timesRow({ status: "ERROR" }));
		clientFor.mockResolvedValueOnce({
			encoding: {
				encodings: {
					get: vi.fn().mockResolvedValue({
						queuedAt: new Date("2026-08-24T00:00:00Z"),
					}),
				},
			},
		});
		const res = await GET(
			new Request(`http://test/api/encoding-jobs/${JOB_ID}`),
			ctx(JOB_ID),
		);
		const body = (await res.json()) as {
			encodingTimes?: { queuedAt?: string; runningAt?: string };
		};
		expect(body.encodingTimes?.queuedAt).toBe("2026-08-24T00:00:00.000Z");
		expect(body.encodingTimes?.runningAt).toBeUndefined();
		expect(mergeSnapshot).not.toHaveBeenCalled();
	});

	it("purged/unreachable → the GET still 200s with the number simply absent", async () => {
		findUnique.mockResolvedValueOnce(timesRow());
		clientFor.mockResolvedValueOnce({
			encoding: {
				encodings: {
					get: vi.fn().mockRejectedValue(new Error("410 gone")),
				},
			},
		});
		const res = await GET(
			new Request(`http://test/api/encoding-jobs/${JOB_ID}`),
			ctx(JOB_ID),
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { encodingTimes?: unknown };
		expect(body.encodingTimes).toBeUndefined();
		expect(mergeSnapshot).not.toHaveBeenCalled();
	});

	it("a DRAFT row (no encoding id) never reaches Bitmovin", async () => {
		findUnique.mockResolvedValueOnce(
			timesRow({ bitmovinEncodingId: null, status: "DRAFT" }),
		);
		const res = await GET(
			new Request(`http://test/api/encoding-jobs/${JOB_ID}`),
			ctx(JOB_ID),
		);
		expect(res.status).toBe(200);
		expect(clientFor).not.toHaveBeenCalled();
	});
});

describe("DELETE /api/encoding-jobs/[id]", () => {
	it("requires durable capture before deleting completed AISA history", async () => {
		const job = timesRow({ plan: { aiSceneAnalysis: {} } });
		findUnique.mockResolvedValue(job);
		snapshotJobs.mockResolvedValue([job]);
		const refused = await DELETE(delReq(), ctx(JOB_ID));
		expect(refused.status).toBe(409);
		expect((await refused.json()).error).toMatch(/Capture AI Scene Analysis/);
		expect(jobDeleteMany).not.toHaveBeenCalled();
		expect(vmafDeleteMany).not.toHaveBeenCalled();
		expect(clientFor).not.toHaveBeenCalled();
		findCapturedSource.mockResolvedValue({ id: "source-1" });
		expect((await DELETE(delReq(), ctx(JOB_ID))).status).toBe(200);
		expect(jobDeleteMany).toHaveBeenCalledTimes(1);
		expect(
			lockJob.mock.calls.filter(([sql]) =>
				String(sql).includes('FROM "EncodingJob" WHERE id'),
			),
		).toHaveLength(2);
		expect(
			lockJob.mock.calls.filter(([sql]) =>
				String(sql).includes("FOR UPDATE OF s"),
			),
		).toHaveLength(1);
	});
	it("400s a non-uuid id before touching the DB", async () => {
		const res = await DELETE(delReq(), ctx("nope"));
		expect(res.status).toBe(400);
		expect(findUnique).not.toHaveBeenCalled();
		expect(jobDeleteMany).not.toHaveBeenCalled();
	});

	it("404s a missing job", async () => {
		findUnique.mockResolvedValueOnce(null);
		const res = await DELETE(delReq(), ctx(JOB_ID));
		expect(res.status).toBe(404);
		expect(jobDeleteMany).not.toHaveBeenCalled();
	});

	it.each([
		"QUEUED",
		"RUNNING",
		"AWAITING_QC",
	])("409s an active job (%s) without deleting", async (status) => {
		findUnique.mockResolvedValueOnce({
			id: JOB_ID,
			status,
			bitmovinAccountId: null,
		});
		const res = await DELETE(delReq(), ctx(JOB_ID));
		expect(res.status).toBe(409);
		if (status === "AWAITING_QC")
			expect(await res.json()).toMatchObject({
				details: { code: "VMAF_REPORT_REQUIRED" },
			});
		expect($transaction).not.toHaveBeenCalled();
		expect(jobDeleteMany).not.toHaveBeenCalled();
	});

	it.each([
		"PENDING",
		"RUNNING",
	])("409s a terminal job whose VMAF report is still %s, deleting nothing", async (vmafStatus) => {
		// The encoding job only has to be TERMINAL, so a VMAF run triggered on
		// a just-finished encode makes this the happy path. The old cascade ran
		// an unguarded vmafJob.deleteMany and destroyed the in-flight report —
		// the very row deleteVmafJobLocally refuses to delete directly.
		findUnique.mockResolvedValueOnce({
			id: JOB_ID,
			status: "FINISHED",
			bitmovinAccountId: null,
		});
		vmafFindFirst.mockResolvedValueOnce({ status: vmafStatus });
		const res = await DELETE(delReq(), ctx(JOB_ID));
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({
			error: `A VMAF report for this job is still ${vmafStatus} — wait for it to finish before deleting`,
			details: { code: "VMAF_MEASUREMENT_ACTIVE" },
		});
		expect($transaction).not.toHaveBeenCalled();
		expect(vmafDeleteMany).not.toHaveBeenCalled();
		expect(jobDeleteMany).not.toHaveBeenCalled();
	});

	it.each([
		"DRAFT",
		"FINISHED",
		"ERROR",
		"CANCELED",
	])("deletes a terminal job (%s) and cascades its VMAF jobs", async (status) => {
		findUnique.mockResolvedValueOnce({
			id: JOB_ID,
			status,
			bitmovinAccountId: null,
		});
		vmafDeleteMany.mockResolvedValueOnce({ count: 2 });
		const res = await DELETE(delReq(), ctx(JOB_ID));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ id: JOB_ID, deleted: true });
		// Dependents (VmafJobs; FK is SetNull, not Cascade) deleted FIRST, then the
		// status-guarded parent delete — both inside one interactive transaction.
		// Only TERMINAL reports go: one still being scored blocks the delete
		// instead of being destroyed mid-run (matches deleteVmafJobLocally).
		expect(vmafDeleteMany).toHaveBeenCalledWith({
			where: {
				encodingJobId: JOB_ID,
				status: { in: ["FINISHED", "ERROR"] },
			},
		});
		expect(jobDeleteMany).toHaveBeenCalledWith({
			where: {
				id: JOB_ID,
				status: { notIn: ["QUEUED", "RUNNING", "AWAITING_QC"] },
			},
		});
		expect($transaction).toHaveBeenCalledTimes(1);
	});

	it("rolls back and 409s when the row races out of a terminal state (guarded delete hits 0 rows)", async () => {
		// findUnique still sees a terminal row, but between the read and the atomic
		// deleteMany the row left the terminal set (e.g. /retry claimed ERROR→QUEUED
		// concurrently): the guard matches 0 rows → the whole tx rolls back.
		findUnique.mockResolvedValueOnce({
			id: JOB_ID,
			status: "ERROR",
			bitmovinAccountId: null,
		});
		vmafDeleteMany.mockResolvedValueOnce({ count: 1 });
		jobDeleteMany.mockResolvedValueOnce({ count: 0 });
		const res = await DELETE(delReq(), ctx(JOB_ID));
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({
			error: expect.stringMatching(/changed state/i),
		});
		// The dependents' deleteMany was issued inside the tx, but the rollback
		// (thrown sentinel) undoes it — and no audit row is written for a 409.
		expect(auditCreate).not.toHaveBeenCalled();
	});

	it("writes an audit record (best-effort) with the cascade count", async () => {
		findUnique.mockResolvedValueOnce({
			id: JOB_ID,
			status: "FINISHED",
			bitmovinAccountId: "00000000-0000-4000-8000-00000000000a",
		});
		vmafDeleteMany.mockResolvedValueOnce({ count: 3 });
		await DELETE(delReq(), ctx(JOB_ID));
		expect(auditCreate).toHaveBeenCalledTimes(1);
		const arg = auditCreate.mock.calls[0]?.[0] as {
			data: Record<string, unknown>;
		};
		expect(arg.data).toMatchObject({
			method: "DELETE",
			path: `/api/encoding-jobs/${JOB_ID}`,
			statusCode: 200,
			bitmovinAccountId: "00000000-0000-4000-8000-00000000000a",
		});
		expect(arg.data.response).toMatchObject({ deletedVmafJobs: 3 });
	});
});
