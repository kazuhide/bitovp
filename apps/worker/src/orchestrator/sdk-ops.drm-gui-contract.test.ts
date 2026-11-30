import { compilePlan, encodingPlanSchema, validatePlan } from "@bitovp/core";
import {
	buildPlan,
	DEFAULT_WIZARD_STATE,
	type WizardDrmRow,
	type WizardMuxingKind,
} from "@bitovp/core/wizard";
import { afterEach, expect, it, vi } from "vitest";
import { executeStep } from "./executor";
import { createBitmovinSdkOps } from "./sdk-ops";

const fixtureId = "00000000-0000-4000-8000-000000000010";
const key = "01".repeat(16);
const kid = "02".repeat(16);
const iv = "03".repeat(16);
const systemIds = ["edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"];
const credentialSecret = {
	url: "https://keys.example.test/speke",
	username: "synthetic-user",
	password: "synthetic-password",
	apiKey: "synthetic-api-key",
	roleArn: "arn:aws:iam::123456789012:role/speke",
	gatewayRegion: "eu-west-1",
	externalId: "synthetic-external-id",
	externalIdMode: "CUSTOM",
};
const label = "Encrypted delivery";
const description = "DRM for the event distribution";

const supported = {
	CENC: ["FMP4", "MP4", "WEBM", "PROGRESSIVE_WEBM"],
	FAIRPLAY: ["FMP4", "TS", "PROGRESSIVE_TS"],
	SPEKE: ["FMP4", "MP4", "TS", "PROGRESSIVE_TS", "WEBM", "PROGRESSIVE_WEBM"],
} as const;

const routes = (Object.keys(supported) as (keyof typeof supported)[]).flatMap(
	(kind) => supported[kind].map((muxingKind) => ({ kind, muxingKind })),
);

function drmRow(kind: keyof typeof supported): WizardDrmRow {
	const common = {
		muxingKey: "v360",
		credentialId: fixtureId,
		path: "protected",
		acl: "PRIVATE" as const,
		name: label,
		description,
	};
	switch (kind) {
		case "CENC":
			return {
				...common,
				kind,
				kid,
				encryptionMode: "CBC",
				widevinePssh: "d2lkZXZpbmU=",
				playReadyPssh: "cGxheXJlYWR5",
				playReadyLaUrl: "https://licenses.example.test/playready",
				fairPlayIv: iv,
				fairPlayUri: "skd://synthetic",
			};
		case "FAIRPLAY":
			return { ...common, kind, iv, uri: "skd://synthetic" };
		case "SPEKE":
			return {
				...common,
				kind,
				systemIds,
				contentId: "event-archive",
				kid,
				iv,
			};
	}
}

function compileDrm(
	row: WizardDrmRow,
	muxingKind: WizardMuxingKind,
	webmCodec: "VP9" | "AV1" = "VP9",
) {
	const defaults = DEFAULT_WIZARD_STATE;
	const plan = encodingPlanSchema.parse(
		buildPlan({
			...defaults,
			name: "DRM transport fixture",
			inputFiles: [
				{
					key: "main",
					inputKey: "main",
					kind: "S3",
					name: "Source",
					credentialId: fixtureId,
					bucket: "test-source",
					path: "clip.mov",
				},
			],
			output: {
				...defaults.output,
				credentialId: fixtureId,
				bucket: "test-output",
				basePath: "event",
			},
			videos: [
				{
					height: 360,
					bitrate: 300_000,
					codec: muxingKind.endsWith("WEBM") ? webmCodec : "H264",
					muxing: {
						kind: muxingKind,
						...(muxingKind === "MP4" ? { filename: "video.mp4" } : {}),
					},
				},
			],
			audios: [],
			manifests: { hls: false, dash: false },
			drm: [row],
		}),
	);
	expect(validatePlan(plan).filter((issue) => issue.level === "error")).toEqual(
		[],
	);
	const operations = compilePlan(plan);
	const operation = operations.find(
		({ step }) => step === `drm:${row.muxingKey}-${row.kind.toLowerCase()}`,
	);
	if (!operation) throw new Error("DRM creation was dropped by the compiler");
	return {
		operation,
		ids: new Map(
			operations.map((entry) => [entry.step, `provider-${entry.step}`]),
		),
	};
}

function publicFields(row: WizardDrmRow) {
	switch (row.kind) {
		case "CENC":
			return {
				key,
				kid,
				encryptionMode: "CBC",
				ivSize: "16_BYTES",
				widevine: { pssh: "d2lkZXZpbmU=" },
				playReady: {
					laUrl: "https://licenses.example.test/playready",
					pssh: "cGxheXJlYWR5",
				},
				fairPlay: { iv, uri: "skd://synthetic" },
			};
		case "FAIRPLAY":
			return { key, iv, uri: "skd://synthetic" };
		case "SPEKE":
			return {
				contentId: "event-archive",
				kid,
				iv,
				systemIds,
				provider: credentialSecret,
			};
	}
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

const wrmHeaderCustomAttributes =
	'<Tenant id="fixture">event</Tenant><Asset>demo</Asset>';
const additionalInformation = { wrmHeaderCustomAttributes };
const playReadySeed = "ABCD".repeat(10);

it.each([
	["CLEARKEY", "FMP4"],
	["CLEARKEY", "MP4"],
	["PLAYREADY", "FMP4"],
	["PLAYREADY", "MP4"],
	["CENC", "FMP4"],
	["CENC", "MP4"],
	["CENC", "WEBM"],
] as const)("submits $0 metadata through the native $1 SDK endpoint", async (kind, muxingKind) => {
	const common = {
		muxingKey: "v360",
		credentialId: fixtureId,
		kid,
		path: "protected/verified",
		acl: "PRIVATE" as const,
	};
	const laUrl = "https://licenses.example.test/playready";
	const row: WizardDrmRow =
		kind === "CENC"
			? {
					...common,
					kind,
					playReadyLaUrl: laUrl,
					playReadyWrmHeaderCustomAttributes: wrmHeaderCustomAttributes,
				}
			: kind === "PLAYREADY"
				? {
						...common,
						kind,
						method: "MPEG_CENC",
						keySource: "KEY_SEED",
						laUrl,
						wrmHeaderCustomAttributes,
					}
				: { ...common, kind };
	const { operation, ids } = compileDrm(row, muxingKind, "AV1");
	const transport = vi.fn(async (_url: string, _init: RequestInit) =>
		Response.json({ data: { result: { id: "created" } } }),
	);
	vi.stubGlobal("fetch", transport);
	const audit = vi.fn(async () => {});
	const secret: Record<string, string> =
		kind === "PLAYREADY" ? { keySeed: playReadySeed } : { key };
	const result = await executeStep(operation, {
		sdk: createBitmovinSdkOps({ apiKey: "synthetic" }, audit),
		ids,
		resolveCredential: vi.fn(async () => ({
			provider: kind === "PLAYREADY" ? "DRM_PLAYREADY_KEY_SEED" : "DRM_CENC",
			config: {},
			secret,
		})),
		poll: { intervalMs: 1, timeoutMs: 10, sleep: vi.fn() },
	});
	expect(result.resourceId).toBe("created");
	expect(transport).toHaveBeenCalledOnce();
	const [url, init] = transport.mock.calls[0] ?? [];
	if (!url || !init) throw new Error("Missing captured DRM request");
	expect(new URL(url).pathname).toBe(
		`/v1/encoding/encodings/${ids.get(String(operation.refs.encodingId))}/muxings/${muxingKind.toLowerCase()}/${ids.get(String(operation.refs.muxingId))}/drm/${kind.toLowerCase()}`,
	);
	expect(init.method).toBe("POST");
	const body = JSON.parse(String(init.body));
	expect(body).toMatchObject({
		kid,
		outputs: [
			{
				outputId: ids.get(String(operation.refs.outputId)),
				outputPath: "event/protected/verified",
				acl: [{ permission: "PRIVATE" }],
			},
		],
		...(kind === "PLAYREADY"
			? { keySeed: playReadySeed, additionalInformation, laUrl }
			: { key }),
		...(kind === "CENC" ? { playReady: { laUrl, additionalInformation } } : {}),
	});
	expect(body).not.toHaveProperty(kind === "PLAYREADY" ? "key" : "keySeed");
	for (const secret of [key, playReadySeed])
		expect(
			JSON.stringify({ operation, result, audit: audit.mock.calls }),
		).not.toContain(secret);
});

it.each(routes)("POSTs $kind for the $muxingKind wizard output", async ({
	kind,
	muxingKind,
}) => {
	const row = drmRow(kind);
	const { operation, ids } = compileDrm(row, muxingKind);
	const audit = vi.fn(async () => {});
	const transport = vi.fn(async (_url: string, _init: RequestInit) => {
		return Response.json({ data: { result: { id: "created" } } });
	});
	vi.stubGlobal("fetch", transport);
	vi.stubEnv("SECRET_EGRESS_ALLOWED_HOSTS", "keys.example.test");
	const secret: Record<string, string> =
		kind === "SPEKE" ? credentialSecret : { key };
	const result = await executeStep(operation, {
		sdk: createBitmovinSdkOps(
			{
				apiKey: "synthetic",
				stamp: { jobId: "fixture-only", currentStep: () => operation.step },
			},
			audit,
		),
		ids,
		resolveCredential: vi.fn(async () => ({
			provider: kind === "SPEKE" ? "DRM_SPEKE" : "DRM_CENC",
			config: {},
			secret,
		})),
		poll: { intervalMs: 1, timeoutMs: 10, sleep: vi.fn() },
	});
	expect(result.resourceId).toBe("created");
	expect(transport).toHaveBeenCalledOnce();
	const [url, init] = transport.mock.calls[0] ?? [];
	if (!url || !init) throw new Error("Missing captured create request");
	const encodingId = ids.get(String(operation.refs.encodingId));
	const muxingId = ids.get(String(operation.refs.muxingId));
	const container = muxingKind.toLowerCase().replaceAll("_", "-");
	expect(new URL(url).pathname).toBe(
		`/v1/encoding/encodings/${encodingId}/muxings/${container}/${muxingId}/drm/${kind.toLowerCase()}`,
	);
	expect(init.method).toBe("POST");
	expect(JSON.parse(String(init.body))).toMatchObject({
		...publicFields(row),
		name: label,
		description,
		outputs: [
			{
				outputId: ids.get(String(operation.refs.outputId)),
				outputPath: "event/protected",
				acl: [{ permission: "PRIVATE" }],
			},
		],
		customData: { bitovp: { job: "fixture-only", step: operation.step } },
	});
	const receipts = JSON.stringify({ result, audit: audit.mock.calls });
	for (const secret of [
		key,
		...Object.values(credentialSecret).filter((value) => value !== "CUSTOM"),
	])
		expect(receipts).not.toContain(secret);
});
