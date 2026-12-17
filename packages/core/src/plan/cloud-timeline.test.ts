import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
	getCloudTimelineRequirements,
	type VodInputPreviewTask,
	type VodInputTimelineSourceFacts,
	type VodInputTimelineV2Document,
} from "../vod-input-timeline";
import {
	buildPlan,
	DEFAULT_WIZARD_STATE,
	type WizardState,
} from "../wizard/build-plan";
import {
	applyPreparedVodInputTimeline,
	canPrepareCloudVodInputTimeline,
} from "../wizard/input-timeline";
import { matchesCloudTimelinePlan } from "./cloud-timeline";
import { compilePlan } from "./compiler";
import { encodingPlanSchema } from "./schema";
import { submitEncodingJob } from "./submit";
import { validatePlan } from "./validate";

const credentialId = randomUUID();
const sources = ["a", "b"].map((key) => ({
	key,
	credentialId,
	bucket: "raw",
	objectKey: `${key}.mp4`,
}));
const clip = (
	sourceKey: string,
	startMs: number,
	inMs: number,
	outMs: number,
) => ({ id: randomUUID(), sourceKey, startMs, inMs, outMs });
function example(): VodInputTimelineV2Document {
	return {
		schemaVersion: 2,
		id: randomUUID(),
		audioEnabled: true,
		durationMs: 8000,
		videoClips: [
			clip("a", 0, 0, 2000),
			clip("b", 3000, 4000, 6000),
			clip("a", 5000, 7000, 10000),
		],
		audioClips: [
			clip("a", 0, 0, 3000),
			clip("b", 3000, 4000, 5000),
			clip("a", 5000, 7000, 10000),
		],
	};
}
function facts(key: string, durationMs = 12000): VodInputTimelineSourceFacts {
	return {
		key,
		durationMs,
		identity: { size: 19808, etag: "v1" },
		video: {
			streamIndex: 0,
			width: 640,
			height: 360,
			pixelFormat: "yuv420p",
			colorSpace: "bt709",
			durationMs,
			displayAspectRatio: { num: 16, den: 9 },
			frameRate: { num: 24, den: 1 },
		},
		audio: { streamIndex: 1, sampleRate: 48000, channels: 2, durationMs },
	};
}

function prepare(
	document = example(),
	kind: "S3" | "GCS_SERVICE_ACCOUNT" | "AZURE" = "S3",
) {
	const original = structuredClone(document);
	const state: WizardState = {
		...DEFAULT_WIZARD_STATE,
		name: "Independent cloud timeline",
		accountId: credentialId,
		encoderVersion: "3.0.0",
		inputTimeline: document,
		inputFiles: sources.map(({ key, bucket, objectKey }) => ({
			key,
			credentialId,
			kind,
			inputKey: "main",
			bucket,
			path: objectKey,
		})),
		output: { ...DEFAULT_WIZARD_STATE.output, credentialId, bucket: "output" },
		videos: [
			{
				height: 360,
				bitrate: 400000,
				muxing: {
					kind: "MP4",
					filename: "timeline.mp4",
					muxedAudioKeys: ["a128"],
				},
			},
		],
		audios: [
			{
				codec: "AAC",
				bitrate: 128000,
				rate: 48000,
				muxing: { ownContainer: false },
			},
		],
		manifests: { hls: false, dash: false },
	};
	const requirements = getCloudTimelineRequirements(document, [
		facts("a"),
		facts("b"),
	]);
	if (!requirements) throw new Error("expected eligible edit");
	const id = randomUUID(),
		key = `prepared_${id.replaceAll("-", "")}`;
	const source = { key, bucket: "output", credentialId, objectKey: "gap.mp4" };
	const filler = requirements.fillerDurationMs
		? { source, facts: facts(key), durationMs: 12000, sha256: "a".repeat(64) }
		: undefined;
	const task: VodInputPreviewTask = {
		id,
		kind: "TIMELINE_PREPARE",
		status: "SUCCEEDED",
		stage: "READY",
		requestHash: "a".repeat(64),
		createdAt: new Date().toISOString(),
		expiresAt: new Date(Date.now() + 60000).toISOString(),
		result: { cloudConcatenation: filler ? { filler } : {} },
	};
	const prepared = applyPreparedVodInputTimeline(state, task);
	const plan = encodingPlanSchema.parse(buildPlan(prepared));
	expect(document).toEqual(original);
	expect(validatePlan(plan).filter((issue) => issue.level === "error")).toEqual(
		[],
	);
	const matches = () =>
		matchesCloudTimelinePlan(plan, document, sources, filler?.source);
	expect(matches()).toBe(true);
	return { state, prepared, task, plan, matches };
}

describe("Encoder 3.0.0 independent AV timeline", () => {
	it("replays the eight-second qualification without introducing a fifth cut or temporal padding", () => {
		const { plan, prepared } = prepare();
		expect(prepared.inputFiles).toHaveLength(3);
		const operations = compilePlan(plan);
		expect(
			operations.filter((op) => op.kind === "CREATE_TRIMMING_TIME_BASED"),
		).toHaveLength(8);
		const sequences = operations.filter(
			(op) => op.kind === "CREATE_CONCATENATION_INPUT_STREAM",
		);
		expect(sequences).toHaveLength(2);
		expect(JSON.stringify(sequences)).not.toMatch(/paddingBefore|paddingAfter/);
		expect(
			plan.concatenationStreams.map((sequence) =>
				sequence.sources.map((part) => {
					const trim = plan.trimmingStreams.find(
						(row) => row.key === part.sourceKey,
					);
					if (trim?.kind !== "TIME_BASED") throw new Error("missing trim");
					return [
						plan.ingest.find((row) => row.key === trim.sourceKey)?.inputPath,
						trim.offset,
						trim.duration,
					];
				}),
			),
		).toEqual([
			[
				["a.mp4", 0, 2],
				["gap.mp4", 0, 1],
				["b.mp4", 4, 2],
				["a.mp4", 7, 3],
			],
			[
				["a.mp4", 0, 3],
				["b.mp4", 4, 1],
				["gap.mp4", 0, 1],
				["a.mp4", 7, 3],
			],
		]);
	});
	it.each([
		"GCS_SERVICE_ACCOUNT",
		"AZURE",
	] as const)("preserves the selected %s bucket or container with an S3 filler", (kind) => {
		const { plan, matches } = prepare(example(), kind);
		const declaration = plan.inputs.find((input) => input.key === "main");
		if (declaration?.kind === "AZURE") declaration.container = "different";
		else if (declaration?.kind === "GCS_SERVICE_ACCOUNT")
			declaration.bucket = "different";
		else throw new Error("missing provider");
		expect(matches()).toBe(false);
	});
	it("leaves three video and two audio trims gap-free with no additional object", () => {
		const doc = example();
		doc.videoClips = [
			clip("a", 0, 0, 2000),
			clip("b", 2000, 3000, 6000),
			clip("a", 5000, 7000, 10000),
		];
		doc.audioClips = [clip("b", 0, 1000, 5000), clip("a", 4000, 3000, 7000)];
		const { plan, prepared } = prepare(doc);
		expect(prepared.inputFiles).toHaveLength(2);
		expect(
			plan.concatenationStreams.map((item) => item.sources.length),
		).toEqual([3, 2]);
	});
	it.each([
		"videoClips",
		"audioClips",
	] as const)("fills just the leading and trailing gaps on %s and uses the first real clip as main", (track) => {
		const doc = {
			...example(),
			videoClips: [clip("a", 0, 0, 8000)],
			audioClips: [clip("b", 0, 0, 8000)],
		};
		doc[track] = [clip("a", 1000, 0, 6000)];
		const { plan } = prepare(doc);
		const masks = plan.concatenationStreams.map((row) =>
			row.sources.map((part) => part.isMain),
		);
		expect(masks).toEqual(
			track === "videoClips"
				? [[false, true, false], [true]]
				: [[true], [false, true, false]],
		);
	});
	it("sizes a single filler for the opposing trim end even when its own cut is short", () => {
		const doc = example();
		doc.audioClips.splice(1, 1, clip("b", 3000, 12100, 13100));
		expect(
			getCloudTimelineRequirements(doc, [facts("a"), facts("b", 14000)])
				?.fillerDurationMs,
		).toBe(14000);
		doc.audioClips.splice(1, 1, clip("b", 3000, 3600000, 3601000));
		expect(
			getCloudTimelineRequirements(doc, [facts("a"), facts("b", 3601000)]),
		).toBeNull();
	});
	it("rejects the short two-second input opposite a 60–68 second audio trim", () => {
		const doc = example();
		doc.videoClips = [clip("a", 0, 0, 2000), clip("b", 2000, 0, 6000)];
		doc.audioClips = [clip("b", 0, 60000, 68000)];
		expect(
			getCloudTimelineRequirements(doc, [facts("a", 2000), facts("b", 68000)]),
		).toBeNull();
		expect(
			getCloudTimelineRequirements(doc, [facts("a", 68000), facts("b", 68000)])
				?.fillerDurationMs,
		).toBe(0);
	});
	it("withholds HDR, unmeasured track durations, non-stereo and subframe video", () => {
		const a = facts("a"),
			b = facts("b");
		if (!a.video || !b.audio) throw new Error("fixture");
		for (const video of [
			{ ...a.video, colorTransfer: "smpte2084" },
			{ ...a.video, durationMs: undefined },
			{ ...a.video, pixelFormat: "yuv420p10le" },
		])
			expect(
				getCloudTimelineRequirements(example(), [{ ...a, video }, b]),
			).toBeNull();
		expect(
			getCloudTimelineRequirements(example(), [
				a,
				{ ...b, audio: { ...b.audio, channels: 6 } },
			]),
		).toBeNull();
		const doc = example();
		doc.videoClips.splice(0, 1, clip("a", 0, 0, 1));
		expect(getCloudTimelineRequirements(doc, [a, b])).toBeNull();
	});
	it("rejects a 49–50 ms trim with no 30 fps timestamp even when rounded endpoints differ", () => {
		const a = facts("a");
		if (!a.video) throw new Error("fixture");
		a.video.frameRate = { num: 30, den: 1 };
		const doc = example();
		doc.videoClips = [
			clip("a", 0, 0, 49),
			clip("a", 49, 49, 50),
			clip("a", 50, 50, 8000),
		];
		expect(getCloudTimelineRequirements(doc, [a, facts("b")])).toBeNull();
	});
	it("checks the clock of each video input, including the filler", () => {
		const a = facts("a");
		if (!a.video) throw new Error("fixture");
		a.video.frameRate = { num: 60, den: 1 };
		const doc = example();
		doc.videoClips = [clip("a", 0, 0, 2000), clip("b", 2016, 0, 5984)];
		expect(getCloudTimelineRequirements(doc, [a, facts("b")])).toBeNull();
		doc.videoClips = [
			clip("a", 0, 0, 2000),
			clip("b", 2000, 0, 16),
			clip("a", 2016, 0, 5984),
		];
		expect(getCloudTimelineRequirements(doc, [a, facts("b")])).toBeNull();
	});
	it("does not allow a stale response, a version change, or a marker with padding", () => {
		const { state, plan, task } = prepare();
		state.encoderVersion = "STABLE";
		expect(canPrepareCloudVodInputTimeline(state)).toBe(false);
		expect(() => applyPreparedVodInputTimeline(state, task)).toThrow();
		const rejects = () =>
			expect(
				validatePlan(plan).some(
					(issue) => issue.code === "PLAN_CONCATENATION_AV_UNQUALIFIED",
				),
			).toBe(true);
		plan.bitmovin.encoderVersion = "STABLE";
		rejects();
		plan.bitmovin.encoderVersion = "3.0.0";
		const part = plan.concatenationStreams[0]?.sources[0];
		if (!part) throw new Error("fixture");
		part.paddingBefore = { duration: 1 };
		rejects();
		delete part.paddingBefore;
		delete plan.inputTimelinePreparation;
		rejects();
	});
	it("will not enqueue a marked plan when no preparation verifier is installed", async () => {
		const { plan } = prepare();
		const createJob = vi.fn(async () => ({ id: "unused" })),
			enqueue = vi.fn(async () => {});
		const result = await submitEncodingJob(plan, {
			validationOptions: {},
			loadAccountDefaults: async () => ({ defaults: {} }),
			recordEgress: vi.fn(async () => {}),
			createJob,
			enqueue,
			markEnqueueFailed: vi.fn(async () => {}),
		});
		expect(result).toMatchObject({
			ok: false,
			code: "INPUT_PREPARATION_INVALID",
		});
		expect(createJob).not.toHaveBeenCalled();
		expect(enqueue).not.toHaveBeenCalled();
	});
});
