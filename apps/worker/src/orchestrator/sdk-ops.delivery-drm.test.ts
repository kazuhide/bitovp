import {
	compilePlan,
	encodingPlanSchema,
	encodingTemplateExportUnavailableReason,
	planToEncodingTemplateYaml,
	validatePlan,
} from "@bitovp/core";
import {
	buildPlan,
	DEFAULT_WIZARD_STATE,
	tryImportPresetIntoWizard,
	type WizardDrmRow,
	type WizardState,
} from "@bitovp/core/wizard";
import { afterEach, expect, it, vi } from "vitest";
import { executeStep } from "./executor";
import { createBitmovinSdkOps } from "./sdk-ops";

const fixtureId = "00000000-0000-4000-8000-000000000010";
const contentKey = "01".repeat(16);
const kid = "02".repeat(16);
const iv = "03".repeat(16);
const pssh = "Zml4dHVyZSBwc3No";
const laUrl = "https://licenses.example.test/playready";
const common = {
	muxingKey: "v360",
	credentialId: fixtureId,
	acl: "PRIVATE" as const,
	path: "protected",
};

const aes = {
	...common,
	kind: "AES",
	method: "AES_128",
	iv,
	keyFileUri: "video.key",
} satisfies WizardDrmRow;
const widevine = {
	...common,
	kind: "WIDEVINE",
	kid,
	pssh,
} satisfies WizardDrmRow;
const playready = {
	...common,
	kind: "PLAYREADY",
	kid,
	pssh,
	laUrl,
	method: "MPEG_CENC",
} satisfies WizardDrmRow;

const routeCases = [
	{
		row: aes,
		muxing: "TS",
		fields: { method: "AES_128", iv, keyFileUri: "video.key" },
	},
	{ row: widevine, muxing: "FMP4", fields: { kid, pssh } },
	{ row: widevine, muxing: "MP4", fields: { kid, pssh } },
	{
		row: playready,
		muxing: "FMP4",
		fields: { kid, pssh, laUrl, method: "MPEG_CENC" },
	},
	{
		row: playready,
		muxing: "MP4",
		fields: { kid, pssh, laUrl, method: "MPEG_CENC" },
	},
] as const;

function wizardState(
	row: WizardDrmRow,
	muxing: "TS" | "FMP4" | "MP4",
): WizardState {
	const defaults = DEFAULT_WIZARD_STATE;
	const hls = row.kind === "AES";
	return {
		...defaults,
		name: "Protected wizard encoding",
		inputFiles: [
			{
				key: "main",
				inputKey: "main",
				kind: "S3",
				name: "Source",
				credentialId: fixtureId,
				bucket: "source-example",
				path: "clip.mov",
			},
		],
		output: {
			...defaults.output,
			credentialId: fixtureId,
			bucket: "output-example",
			basePath: "event",
		},
		videos: [
			{
				height: 360,
				bitrate: 300_000,
				codec: "H264",
				muxing:
					muxing === "MP4"
						? {
								kind: muxing,
								filename: "video.mp4",
								fragmentDuration: 4,
								manifestType: "DASH_ON_DEMAND",
							}
						: { kind: muxing },
			},
		],
		audios: hls
			? [{ bitrate: 96_000, rate: 48_000, muxing: { kind: "TS" } }]
			: [],
		manifests: {
			hls,
			dash: !hls,
			hlsOptions: hls
				? { drmKind: "AES", videoMuxingKind: "TS", audioMuxingKind: "TS" }
				: undefined,
			dashOptions:
				row.kind === "WIDEVINE" || row.kind === "PLAYREADY"
					? { drmKind: row.kind, onDemand: muxing === "MP4" }
					: undefined,
		},
		drm: hls
			? [row, { ...row, muxingKey: "a96", path: "protected/audio" }]
			: [row],
	};
}

afterEach(() => vi.unstubAllGlobals());

it.each(
	routeCases,
)("submits $row.kind on $muxing with vaulted key, ACL, output and manifest binding", async ({
	row,
	muxing,
	fields,
}) => {
	const wizard = wizardState(row, muxing);
	const plan = encodingPlanSchema.parse(buildPlan(wizard));
	expect(validatePlan(plan).filter(({ level }) => level === "error")).toEqual(
		[],
	);
	expect(tryImportPresetIntoWizard(plan).ok).toBe(true);
	if (muxing === "MP4") {
		expect(encodingTemplateExportUnavailableReason(plan)).toBe(
			"DASH_ON_DEMAND_MP4_DRM",
		);
	} else {
		const yaml = planToEncodingTemplateYaml(plan);
		expect(yaml).toContain(
			`/muxings/${muxing.toLowerCase()}/v360/drm/${row.kind.toLowerCase()}/v360-${row.kind.toLowerCase()}`,
		);
		expect(yaml).not.toContain(contentKey);
	}
	const operations = compilePlan(plan);
	const operation = operations.find(
		(item) => item.step === `drm:v360-${row.kind.toLowerCase()}`,
	);
	if (!operation) throw new Error("Missing DRM create");
	const ids = new Map(
		operations.map((entry) => [entry.step, `provider-${entry.step}`]),
	);
	const resolveCredential = vi.fn(async () => ({
		provider: "DRM_CENC" as const,
		config: {},
		secret: { key: contentKey },
	}));
	const audit = vi.fn(async () => {});
	const transport = vi.fn(async (_url: string, _init: RequestInit) =>
		Response.json({ data: { result: { id: "created" } } }),
	);
	vi.stubGlobal("fetch", transport);
	const ctx = {
		sdk: createBitmovinSdkOps({ apiKey: "synthetic" }, audit),
		ids,
		resolveCredential,
		poll: { intervalMs: 1, timeoutMs: 10, sleep: vi.fn() },
	};
	expect((await executeStep(operation, ctx)).resourceId).toBe("created");
	expect(resolveCredential).toHaveBeenCalledWith(fixtureId);
	const [url, init] = transport.mock.calls[0] ?? [];
	if (!url || !init) throw new Error("Missing DRM request");
	expect(new URL(url).pathname).toBe(
		`/v1/encoding/encodings/${ids.get(String(operation.refs.encodingId))}/muxings/${muxing.toLowerCase()}/${ids.get(String(operation.refs.muxingId))}/drm/${row.kind.toLowerCase()}`,
	);
	expect(init.method).toBe("POST");
	expect(JSON.parse(String(init.body))).toEqual({
		type: row.kind,
		key: contentKey,
		...fields,
		outputs: [
			{
				outputId: ids.get(String(operation.refs.outputId)),
				outputPath: "event/protected",
				acl: [{ permission: "PRIVATE" }],
			},
		],
	});
	const bindings = operations.filter(
		(op) =>
			op.kind === "CREATE_HLS_STREAM_INFO" ||
			op.kind === "CREATE_HLS_AUDIO_MEDIA" ||
			op.kind === "CREATE_DASH_CONTENT_PROTECTION" ||
			op.kind === "CREATE_DASH_REPRESENTATION_MP4",
	);
	expect(bindings.map((op) => op.kind)).toEqual(
		muxing === "TS"
			? ["CREATE_HLS_STREAM_INFO", "CREATE_HLS_AUDIO_MEDIA"]
			: [
					muxing === "MP4"
						? "CREATE_DASH_REPRESENTATION_MP4"
						: "CREATE_DASH_CONTENT_PROTECTION",
				],
	);
	for (const [index, binding] of bindings.entries()) {
		const audio = binding.kind === "CREATE_HLS_AUDIO_MEDIA";
		const drmId = ids.get(audio ? "drm:a96-aes" : operation.step);
		expect(drmId).toBeDefined();
		await executeStep(binding, ctx);
		const [manifestUrl, manifestInit] = transport.mock.calls[index + 1] ?? [];
		if (!manifestUrl || !manifestInit)
			throw new Error("Missing manifest binding");
		expect(new URL(manifestUrl).pathname).toMatch(
			muxing === "TS"
				? audio
					? /\/media\/audio$/
					: /\/streams$/
				: muxing === "MP4"
					? /\/representations\/mp4\/drm$/
					: /\/representations\/fmp4\/[^/]+\/contentprotection$/,
		);
		const body = JSON.parse(String(manifestInit.body));
		expect(body.drmId).toBe(drmId);
		if (muxing === "FMP4") {
			expect(body.encodingId).toBe(ids.get(String(binding.refs.encodingId)));
			expect(body.muxingId).toBe(ids.get(String(binding.refs.muxingId)));
		}
		if (muxing === "TS")
			expect(body.segmentPath).toBe(audio ? "protected/audio" : "protected");
		if (muxing === "MP4") expect(body.filePath).toBe("protected/video.mp4");
	}
	if (muxing === "FMP4") {
		const representation = operations.find(
			(op) => op.kind === "CREATE_DASH_REPRESENTATION_FMP4",
		);
		expect(representation?.payload.segmentPath).toBe("protected");
	}
	expect(
		JSON.stringify({ plan, operations, audit: audit.mock.calls }),
	).not.toContain(contentKey);
});

it("requires a manifest to bind an encrypted-only delivery leg", () => {
	const wizard = wizardState(aes, "TS");
	wizard.manifests.hlsOptions = {
		videoMuxingKind: "TS",
		audioMuxingKind: "TS",
	};
	const missingBinding = encodingPlanSchema.parse(buildPlan(wizard));
	expect(validatePlan(missingBinding)).toContainEqual(
		expect.objectContaining({
			code: "PLAN_DRM_MANUAL_MANIFEST_REQUIRED",
			path: "manifests[0].drmKind",
		}),
	);
});

it.each([
	{
		material: "key",
		secret: contentKey,
		params: {
			kind: "AES",
			muxingKind: "TS",
			key: contentKey,
			method: "AES_128",
			keyFileUri: "video.key",
		},
	},
	{
		material: "key seed",
		secret: "ABCD".repeat(10),
		params: {
			kind: "PLAYREADY",
			muxingKind: "FMP4",
			keySeed: "ABCD".repeat(10),
		},
	},
])("keeps an echoed $material out of the provider error and audit", async ({
	secret,
	params,
}) => {
	const audit = vi.fn(async () => {});
	const transport = vi.fn(async () =>
		Response.json(
			{
				requestId: secret,
				status: "ERROR",
				data: {
					code: 1001,
					message: secret,
					developerMessage: secret,
				},
			},
			{ status: 400 },
		),
	);
	vi.stubGlobal("fetch", transport);
	const sdk = createBitmovinSdkOps({ apiKey: "synthetic" }, audit);
	const failure = await sdk
		.createTypedMuxingDrm("encoding", "muxing", {
			...params,
			destination: { outputId: "output", outputPath: "event/" },
		})
		.catch((error: unknown) => error);
	expect(String(failure)).toContain("DRM creation failed");
	expect(String(failure)).not.toContain(secret);
	expect(audit.mock.calls).toHaveLength(1);
	expect(JSON.stringify({ failure, audit: audit.mock.calls })).not.toContain(
		secret,
	);
});
