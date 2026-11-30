import { expect, it } from "vitest";
import {
	buildPlan,
	DEFAULT_WIZARD_STATE,
	type WizardDrmRow,
	type WizardState,
} from "../wizard/build-plan";
import { compilePlan } from "./compiler";
import { type EncodingPlan, encodingPlanSchema } from "./schema";
import { validatePlan } from "./validate";

const credentialId = "00000000-0000-4000-8000-000000000010";
const aes = {
	muxingKey: "v360",
	credentialId,
	kind: "AES",
	method: "AES_128",
	keyFileUri: "video.key",
} satisfies WizardDrmRow;
const widevine = {
	muxingKey: "v360",
	credentialId,
	kind: "WIDEVINE",
	kid: "02".repeat(16),
	pssh: "Zml4dHVyZSBwc3No",
} satisfies WizardDrmRow;
const playready = {
	muxingKey: "v360",
	credentialId,
	kind: "PLAYREADY",
	kid: "03".repeat(16),
	method: "MPEG_CENC",
} satisfies WizardDrmRow;

function wizard(): WizardState {
	const state = structuredClone(DEFAULT_WIZARD_STATE);
	state.name = "Encrypted delivery";
	state.inputFiles = [
		{
			key: "main",
			inputKey: "main",
			name: "Source",
			kind: "S3",
			credentialId,
			bucket: "source",
			path: "clip.mov",
		},
	];
	state.output = {
		...state.output,
		credentialId,
		bucket: "delivery",
		basePath: "job",
	};
	state.videos = [{ height: 360, bitrate: 300_000, muxing: { kind: "TS" } }];
	state.audios = [
		{ codec: "AAC", bitrate: 96_000, rate: 48_000, muxing: { kind: "TS" } },
	];
	state.manifests = {
		hls: true,
		dash: false,
		hlsOptions: {
			drmKind: "AES",
			videoMuxingKind: "TS",
			audioMuxingKind: "TS",
		},
	};
	state.drm = [aes, { ...aes, muxingKey: "a96", keyFileUri: "audio.key" }];
	return state;
}

function errors(plan: EncodingPlan) {
	return validatePlan(plan).filter((issue) => issue.level === "error");
}

const planOf = (state: WizardState) =>
	encodingPlanSchema.parse(buildPlan(state));

it("rejects colliding clear and protected TS writes in the ordinary wizard path", () => {
	const state = wizard();
	state.videos = state.videos.map((video) => ({
		...video,
		muxing: { kind: "TS", path: "protected/video" },
	}));
	state.drm = [
		{ ...aes, path: "protected/video" },
		{ ...aes, muxingKey: "a96", keyFileUri: "audio.key" },
	];
	const plan = planOf(state);
	expect(errors(plan)).toContainEqual(
		expect.objectContaining({
			code: "PLAN_SEGMENTED_DRM_OUTPUT_COLLISION",
			path: "drm[0].destination.path",
			message: expect.stringContaining("seg_%number%.ts"),
		}),
	);
	state.drm[0] = { ...aes, path: "protected/video/secured" };
	const distinct = planOf(state);
	expect(errors(distinct)).toEqual([]);
	expect(
		compilePlan(distinct).find((op) => op.kind === "CREATE_HLS_STREAM_INFO")
			?.payload.segmentPath,
	).toBe("protected/video/secured");
});

it("resolves storage aliases and preserves explicitly disjoint TS segment names", () => {
	const state = wizard();
	state.drm = [
		{ ...aes, path: "protected" },
		{ ...aes, muxingKey: "a96", keyFileUri: "audio.key", path: "protected" },
	];
	const collided = planOf(state);
	expect(errors(collided)).toContainEqual(
		expect.objectContaining({
			code: "PLAN_SEGMENTED_DRM_OUTPUT_COLLISION",
			path: "drm[1].destination.path",
		}),
	);
	const primary = collided.outputs[0];
	if (!primary) throw new Error("Missing storage fixture");
	const alternate = encodingPlanSchema.parse({
		...collided,
		outputs: [
			primary,
			{ ...primary, key: "alias", name: "Same bucket under another key" },
		],
		drm: collided.drm.map((row) =>
			row.muxingKey === "a96"
				? { ...row, destination: { ...row.destination, outputKey: "alias" } }
				: row,
		),
	});
	expect(errors(alternate)).toContainEqual(
		expect.objectContaining({
			code: "PLAN_SEGMENTED_DRM_OUTPUT_COLLISION",
			path: "drm[1].destination.path",
		}),
	);
	const distinct = encodingPlanSchema.parse({
		...alternate,
		muxings: alternate.muxings.map((row) =>
			row.kind === "TS" && row.streamKey === "a96"
				? { ...row, segmentNaming: "audio_%number%.ts" }
				: row,
		),
	});
	expect(errors(distinct)).toEqual([]);
});

it("rejects the shared default path for sibling fMP4 DRM writers", () => {
	const state = wizard();
	state.manifests = {
		hls: false,
		dash: true,
		dashOptions: { drmKind: "WIDEVINE" },
	};
	state.videos = state.videos.map((video) => ({
		...video,
		muxing: { kind: "FMP4" },
	}));
	state.audios = [];
	state.drm = [widevine, playready];
	expect(errors(planOf(state))).toContainEqual(
		expect.objectContaining({
			code: "PLAN_SEGMENTED_DRM_OUTPUT_COLLISION",
			path: "drm[1].destination.path",
			message: expect.stringContaining("init.mp4"),
		}),
	);
	state.drm = [widevine, { ...playready, path: "playready/video" }];
	expect(errors(planOf(state))).toEqual([]);
});

it("requires the selected AES tracks on every target serving the HLS master", () => {
	const submitted = planOf(wizard());
	const primary = submitted.outputs[0];
	if (!primary) throw new Error("Missing storage fixture");
	const isolated = encodingPlanSchema.parse({
		...submitted,
		outputs: [
			primary,
			{
				...primary,
				key: "private-media",
				name: "Private origin",
				bucket: "other-media",
			},
		],
		drm: submitted.drm.map((row) => ({
			...row,
			destination: { ...row.destination, outputKey: "private-media" },
		})),
	});
	expect(
		errors(isolated).filter(
			({ code }) => code === "PLAN_DRM_MANIFEST_TARGET_MISMATCH",
		),
	).toHaveLength(2);
	const mirrored = encodingPlanSchema.parse({
		...isolated,
		outputs: [
			...isolated.outputs,
			{ ...primary, key: "mirror", name: "Mirror on master bucket" },
		],
		deliveryMirrors: [{ outputKey: "mirror" }],
	});
	expect(errors(mirrored)).toEqual([]);
});

it("binds an explicit Widevine video representation alongside clear DASH audio", () => {
	const state = wizard();
	state.videos = state.videos.map((video) => ({
		...video,
		muxing: { kind: "FMP4" },
	}));
	state.audios = state.audios.map((audio) => ({
		...audio,
		muxing: { kind: "FMP4" },
	}));
	state.manifests = {
		hls: false,
		dash: true,
		dashOptions: {
			detailed: {
				representations: [{ muxingKey: "v360", drmRepresentation: true }],
			},
		},
	};
	state.drm = [widevine];
	const plan = planOf(state);
	expect(errors(plan)).toEqual([]);
	expect(
		compilePlan(plan)
			.filter(({ kind }) => kind === "CREATE_DASH_REPRESENTATION_FMP4")
			.map(({ step, refs }) => [step, refs.drmId]),
	).toEqual([
		["manifest:dash:rep:v360", "drm:v360-widevine"],
		["manifest:dash:rep:a96", undefined],
	]);
});
