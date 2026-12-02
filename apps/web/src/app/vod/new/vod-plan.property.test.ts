import { compilePlan, encodingPlanSchema, validatePlan } from "@bitovp/core";
import fc from "fast-check";
import { expect, it } from "vitest";
import {
	readWizardDraft,
	restoreVodWizardDraft,
	writeWizardDraft,
} from "@/lib/wizard-draft";
import {
	buildPlan,
	DEFAULT_WIZARD_STATE,
	type WizardState,
} from "./build-plan";
import {
	addFile,
	editFile,
	editFileAudio,
	FILE_OUTPUT_DEFAULT_STATE,
	fileJobWrites,
} from "./file-output";
import { tryImportPresetIntoWizard } from "./plan-to-wizard";

const now = 1_800_000_000_000;
const draftKey = "vod-property-fixture";
const runs = { seed: 20261202, numRuns: 32 };

function fixture(base: WizardState, serial: number): WizardState {
	return {
		...structuredClone(base),
		name: `Programme ${serial}`,
		accountId: "33333333-3333-4333-8333-333333333333",
		inputFiles: [
			{
				key: "main",
				inputKey: "main",
				kind: "S3",
				credentialId: "44444444-4444-4444-8444-444444444444",
				bucket: "source-media",
				path: `video/source-${serial}.mov`,
				name: "Source",
			},
		],
		output: {
			...base.output,
			credentialId: "55555555-5555-4555-8555-555555555555",
			bucket: "delivery-media",
			basePath: `delivery/${serial}`,
		},
	};
}

function planOf(state: WizardState) {
	return encodingPlanSchema.parse(buildPlan(state));
}

function assertValid(plan: ReturnType<typeof planOf>) {
	const errors = validatePlan(plan).filter(({ level }) => level === "error");
	expect(errors, JSON.stringify(errors)).toEqual([]);
}

function reopen(state: WizardState, base: WizardState) {
	expect(
		writeWizardDraft(draftKey, "vod", state, 2, localStorage, now),
	).toBeDefined();
	const draft = readWizardDraft(draftKey, "vod", localStorage, now);
	if (!draft) throw new Error("Missing saved VOD draft");
	return restoreVodWizardDraft(base, draft);
}

function assertCopies(
	plan: ReturnType<typeof planOf>,
	state: WizardState,
	base: WizardState,
) {
	const imported = tryImportPresetIntoWizard(plan);
	if (!imported.ok) throw new Error(imported.reasonKey);
	expect(planOf(imported.state)).toEqual(plan);
	expect(planOf(reopen(state, base))).toEqual(plan);
}

const fileFamilies = [
	{ kind: "MP4", extension: "mp4", codec: "H264", audio: "AAC" },
	{ kind: "PROGRESSIVE_TS", extension: "ts", codec: "H264", audio: "AAC" },
	{ kind: "BROADCAST_TS", extension: "ts", codec: "H264", audio: "AAC" },
	{ kind: "MXF", extension: "mxf", codec: "H262", audio: "PCM" },
	{ kind: "PROGRESSIVE_MOV", extension: "mov", codec: "H264", audio: "AAC" },
	{ kind: "PROGRESSIVE_WEBM", extension: "webm", codec: "VP9", audio: "OPUS" },
] as const;

it.each(
	fileFamilies,
)("preserves the file, its audio and its output policy for $kind", (family) => {
	fc.assert(
		fc.property(
			fc.record({
				serial: fc.integer({ min: 1, max: 1000 }),
				mode: fc.constantFrom("DROP_MUXING" as const, "DROP_STREAM" as const),
				height: fc.constantFrom(240, 360, 540),
				audio: fc.constantFrom("en", "ja"),
			}),
			({ serial, mode, height, audio }) => {
				const base = FILE_OUTPUT_DEFAULT_STATE;
				let state = fixture(base, serial);
				const filename = `programme-${serial}.${family.extension}`;
				state = {
					...state,
					...editFile(state, 0, {
						kind: family.kind,
						codec: family.codec,
						filename,
					}),
				};
				state = { ...state, ...addFile(state) };
				const proxyForMxf = family.kind === "MXF";
				const proxyKind = proxyForMxf ? "MP4" : family.kind;
				const proxyFilename = `proxy.${proxyForMxf ? "mp4" : family.extension}`;
				const conditions = {
					attribute: "LANGUAGE",
					operator: "EQUAL",
					value: audio,
				} as const;
				const videoCondition = {
					attribute: "HEIGHT",
					operator: "GREATER_THAN_OR_EQUAL",
					value: "1080",
				} as const;
				state = proxyForMxf
					? { ...state, ...editFile(state, 0, { conditions: videoCondition }) }
					: { ...state, ...editFileAudio(state, 0, { conditions }) };
				const outputPolicy = proxyForMxf ? "DROP_MUXING" : mode;
				state = {
					...state,
					...editFile(state, 0, { streamConditionsMode: outputPolicy }),
				};
				state = {
					...state,
					...editFile(state, 1, { height, filename: proxyFilename }),
				};

				const plan = planOf(state);
				assertValid(plan);
				expect(plan.manifests).toEqual([]);
				expect(fileJobWrites(plan).map(({ path }) => path)).toEqual([
					`delivery-media/delivery/${serial}/${filename}`,
					`delivery-media/delivery/${serial}/${proxyFilename}`,
				]);
				const [main, proxy] = plan.muxings;
				if (
					!main ||
					!proxy ||
					!("additionalStreamKeys" in main) ||
					!("additionalStreamKeys" in proxy)
				)
					throw new Error("Expected two multiplexed files");
				const [mainAudio] = main.additionalStreamKeys ?? [];
				const [proxyAudio] = proxy.additionalStreamKeys ?? [];
				expect(mainAudio).not.toEqual(proxyAudio);
				const mainTrack = plan.renditions.find(({ key }) => key === mainAudio);
				expect(mainTrack?.codec).toBe(family.audio);
				expect(mainTrack?.conditions).toEqual(
					proxyForMxf ? undefined : conditions,
				);
				if (proxyForMxf)
					expect(
						plan.renditions.find(({ key }) => key === main.streamKey)
							?.conditions,
					).toEqual(videoCondition);
				const proxyTrack = plan.renditions.find(
					({ key }) => key === proxyAudio,
				);
				expect(proxyTrack?.codec).toBe(proxyForMxf ? "AAC" : family.audio);
				expect(proxyTrack?.conditions).toBeUndefined();
				const ops = compilePlan(plan);
				expect(
					ops.find(({ step }) => step === `muxing:${main.key}`),
				).toMatchObject({
					kind: `CREATE_MUXING_${family.kind}`,
					payload: { filename, streamConditionsMode: outputPolicy },
					refs: {
						streamId: "stream:v1080",
						additionalStreamIds: [`stream:${mainAudio}`],
					},
				});
				const proxyOp = ops.find(({ step }) => step === `muxing:${proxy.key}`);
				expect(proxyOp).toMatchObject({
					kind: `CREATE_MUXING_${proxyKind}`,
					payload: { filename: proxyFilename },
					refs: {
						streamId: `stream:v${height}`,
						additionalStreamIds: [`stream:${proxyAudio}`],
					},
				});
				expect(proxyOp?.payload).not.toHaveProperty("streamConditionsMode");
				assertCopies(plan, state, base);
			},
		),
		runs,
	);
});

const streamingFamilies = [
	{
		hls: true,
		dash: false,
		hlsLeg: "FMP4",
		dashLeg: undefined,
		video: "H264",
		audio: "AAC",
	},
	{
		hls: true,
		dash: true,
		hlsLeg: "TS",
		dashLeg: "FMP4",
		video: "H264",
		audio: "AAC",
	},
	{
		hls: false,
		dash: true,
		hlsLeg: undefined,
		dashLeg: "CMAF",
		video: "H264",
		audio: "AAC",
	},
	{
		hls: false,
		dash: true,
		hlsLeg: undefined,
		dashLeg: "WEBM",
		video: "VP9",
		audio: "OPUS",
	},
] as const;

it.each(
	streamingFamilies,
)("compiles only the configured HLS $hlsLeg and DASH $dashLeg legs", (family) => {
	fc.assert(
		fc.property(
			fc.record({
				serial: fc.integer({ min: 1, max: 1000 }),
				videoTicks: fc.integer({ min: 4, max: 40 }),
				audioTicks: fc.integer({ min: 4, max: 40 }),
				privateOutput: fc.boolean(),
				flip: fc.boolean(),
			}),
			({ serial, videoTicks, audioTicks, privateOutput, flip }) => {
				const base = DEFAULT_WIZARD_STATE;
				const state = fixture(base, serial);
				state.output.publicRead = !privateOutput;
				state.timing = "POST_ENCODING";
				state.manifests = {
					hls: family.hls,
					dash: family.dash,
					...(family.hlsLeg && {
						hlsOptions: {
							videoMuxingKind: family.hlsLeg,
							audioMuxingKind: family.hlsLeg,
						},
					}),
					...(family.dashLeg && {
						dashOptions: {
							videoMuxingKind: family.dashLeg,
							audioMuxingKind: family.dashLeg,
						},
					}),
				};
				const videoDuration = videoTicks / 4;
				const audioDuration = audioTicks / 4;
				const legs = [...new Set([family.hlsLeg, family.dashLeg])].filter(
					(kind) => kind !== undefined,
				);
				if (flip) legs.reverse();
				const muxings = (stream: string, duration: number) =>
					legs.map((kind, index) => ({
						key: index === 0 ? stream : `${stream}-${kind.toLowerCase()}`,
						path: `${stream}/${kind.toLowerCase()}`,
						kind,
						segmentLength: duration + index,
					}));
				const [video, ...videoExtras] = muxings("v720", videoDuration);
				const [audio, ...audioExtras] = muxings("a128", audioDuration);
				state.videos = [
					{
						height: 720,
						bitrate: 2_400_000,
						codec: family.video,
						muxing: video,
						extraMuxings: videoExtras,
					},
				];
				state.audios = [
					{
						bitrate: 128_000,
						codec: family.audio,
						rate: 48_000,
						muxing: audio,
						extraMuxings: audioExtras,
					},
				];

				const plan = planOf(state);
				assertValid(plan);
				const ops = compilePlan(plan);
				const soleLegOr = (kind: string) =>
					legs[0] === kind ? "" : `-${kind.toLowerCase()}`;
				const createOps = ops.filter(({ step }) => step.startsWith("muxing:"));
				expect(
					createOps.map(({ kind, refs, payload }) => ({
						kind,
						stream: refs.streamId,
						path: payload.outputPath,
						duration: payload.segmentLength,
						acl: payload.acl,
					})),
				).toEqual(
					(["v720", "a128"] as const).flatMap((stream) =>
						legs.map((kind, index) => ({
							kind: `CREATE_MUXING_${kind}`,
							stream: `stream:${stream}`,
							path: `delivery/${serial}/${stream}/${kind.toLowerCase()}`,
							duration:
								(stream === "v720" ? videoDuration : audioDuration) + index,
							acl: privateOutput ? undefined : "PUBLIC_READ",
						})),
					),
				);
				expect(
					ops
						.filter(
							({ kind }) =>
								kind === "CREATE_HLS_STREAM_INFO" ||
								kind === "CREATE_HLS_AUDIO_MEDIA",
						)
						.map(({ refs }) => refs.muxingId),
				).toEqual(
					family.hlsLeg
						? [
								`muxing:v720${soleLegOr(family.hlsLeg)}`,
								`muxing:a128${soleLegOr(family.hlsLeg)}`,
							]
						: [],
				);
				expect(
					ops
						.filter(({ kind }) =>
							kind.startsWith("CREATE_DASH_REPRESENTATION_"),
						)
						.map(({ kind, refs }) => [kind, refs.muxingId]),
				).toEqual(
					family.dashLeg
						? ["v720", "a128"].map((stream) => [
								`CREATE_DASH_REPRESENTATION_${family.dashLeg}`,
								`muxing:${stream}${soleLegOr(family.dashLeg)}`,
							])
						: [],
				);
				assertCopies(plan, state, base);
			},
		),
		runs,
	);
});
