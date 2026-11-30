import { expect, it } from "vitest";
import { parse } from "yaml";
import {
	buildPlan,
	DEFAULT_WIZARD_QC,
	DEFAULT_WIZARD_STATE,
} from "../wizard/build-plan";
import { tryImportPresetIntoWizard } from "../wizard/plan-to-wizard";
import { compilePlan } from "./compiler";
import { encodingPlanSchema, tsMuxingSchema } from "./schema";
import { planToEncodingTemplateYaml } from "./template";
import { loadPlan } from "./test-support";
import { broadcastTsMuxingConfigurationSchema } from "./transport-stream";
import { validatePlan } from "./validate";

const transport = {
	programNumber: 7,
	pmtPid: 100,
	pcrPid: 256,
	pcrInterval: 42,
	streamPids: { v540: 256, a64: 257 },
};

it("preserves authored TS program and PID settings through a wizard copy and compilation", () => {
	const example = loadPlan("fixed-bitrate-hls-on-aws");
	const original = encodingPlanSchema.parse({
		...example,
		inputs: example.inputs.map((input) =>
			"credentialId" in input
				? { ...input, credentialId: "11111111-1111-4111-8111-111111111111" }
				: input,
		),
		outputs: example.outputs.map((output) => ({
			...output,
			credentialId: "22222222-2222-4222-8222-222222222222",
		})),
		muxings: example.muxings.map((muxing) =>
			muxing.streamKey === "v540"
				? {
						kind: "TS",
						key: muxing.key,
						streamKey: "v540",
						destination: muxing.destination,
						additionalStreamKeys: ["a64"],
						configuration: transport,
					}
				: muxing,
		),
	});
	const imported = tryImportPresetIntoWizard(original);
	if (!imported.ok) throw new Error(imported.reasonKey);
	expect(encodingPlanSchema.parse(buildPlan(imported.state))).toEqual(original);
	const operation = compilePlan(original).find(
		({ kind }) => kind === "CREATE_MUXING_TS",
	);
	expect(operation?.payload).toMatchObject({
		transportStream: {
			settings: transport,
			streamKeys: ["v540", "a64"],
			primaryVideo: true,
		},
	});
	const template = parse(planToEncodingTemplateYaml(original));
	expect(template.encodings.main.muxings.ts.v540).toMatchObject({
		properties: {
			configuration: {
				programNumber: 7,
				pmt: { pid: 100 },
				pcr: { pid: 256, interval: 42 },
				videoStreams: [{ streamId: "$/encodings/main/streams/v540", pid: 256 }],
				audioStreams: [{ streamId: "$/encodings/main/streams/a64", pid: 257 }],
			},
		},
	});
});

it("rejects unknown, duplicated, reserved and PMT-conflicting PIDs", () => {
	for (const configuration of [
		{ ...transport, streamPids: { foreign: 256 } },
		{ ...transport, streamPids: { v540: 256, a64: 256 } },
		{ ...transport, streamPids: { v540: 8191 } },
		{ ...transport, pcrPid: transport.pmtPid },
		{ ...transport, pmtPid: 256 },
	]) {
		expect(
			tsMuxingSchema.safeParse({
				kind: "TS",
				key: "ts",
				streamKey: "v540",
				additionalStreamKeys: ["a64"],
				configuration,
			}).success,
		).toBe(false);
	}
});

it("keeps generated Broadcast subtitle stream bindings and transport options when reopening", () => {
	const state = structuredClone(DEFAULT_WIZARD_STATE);
	state.name = "Broadcast delivery";
	const input = state.inputFiles[0];
	if (!input) throw new Error("Missing input");
	input.path = "package.ts";
	input.credentialId = "11111111-1111-4111-8111-111111111111";
	input.bucket = "asset";
	state.output = {
		...state.output,
		credentialId: "22222222-2222-4222-8222-222222222222",
		bucket: "delivery",
		basePath: "jobs/",
	};
	state.manifests = { hls: false, dash: false };
	state.sources = {
		captionStreams: [
			{
				key: "input-dvb",
				kind: "DVB",
				inputFile: input.key,
				selectionMode: "POSITION_ABSOLUTE",
				position: 2,
			},
		],
	};
	state.videos = [
		{
			codec: "H264",
			height: 360,
			bitrate: 300_000,
			muxing: {
				kind: "BROADCAST_TS",
				filename: "clip.ts",
				muxedAudioKeys: ["a128"],
				segmentLength: 4,
				broadcastSubtitleTracks: [
					{
						sourceKey: "input-dvb",
						streamKey: "my-subtitle",
						packetIdentifier: 258,
						rate: 0,
					},
				],
				broadcastTsConfiguration: {
					trackSettings: { v360: { setRaiOnAu: "NONE", maxDecodeDelay: 0 } },
					stopOnError: true,
				},
			},
		},
	];
	state.audios = [
		{
			codec: "AAC",
			bitrate: 128_000,
			rate: 48_000,
			trackMetadata: { language: "en-GB" },
			muxing: { ownContainer: false },
		},
	];
	const plan = encodingPlanSchema.parse(buildPlan(state));
	const imported = tryImportPresetIntoWizard(plan);
	if (!imported.ok) throw new Error(imported.reasonKey);
	expect(encodingPlanSchema.parse(buildPlan(imported.state))).toEqual(plan);
	const template = parse(planToEncodingTemplateYaml(plan));
	expect(
		template.encodings.main.muxings.broadcastTs.v360.properties,
	).toMatchObject({
		configuration: {
			audioStreams: [{ language: "eng" }],
			subtitleStreams: [
				{
					streamId: "$/encodings/main/streams/my-subtitle",
					packetIdentifier: 258,
					rate: 0,
				},
			],
		},
	});
	expect(template.configurations.subtitles.dvbSubtitle["my-subtitle"]).toEqual({
		properties: {},
	});
});

it("does not replace a copied Broadcast subtitle when another output generates its stream key", () => {
	const state = structuredClone(DEFAULT_WIZARD_STATE);
	state.name = "Two broadcast deliveries";
	const input = state.inputFiles[0];
	if (!input) throw new Error("Missing input");
	state.sources = {
		captionStreams: ["jpn", "eng"].map((key, index) => ({
			key,
			kind: "DVB",
			inputFile: input.key,
			selectionMode: "POSITION_ABSOLUTE",
			position: index + 2,
		})),
	};
	state.videos = [
		{
			codec: "H264",
			height: 360,
			bitrate: 300_000,
			muxing: {
				kind: "BROADCAST_TS",
				filename: "primary.ts",
				broadcastSubtitleTracks: [{ sourceKey: "jpn", streamKey: "dvb-eng" }],
			},
			extraMuxings: [
				{
					kind: "BROADCAST_TS",
					key: "second",
					filename: "copy.ts",
					broadcastSubtitleTracks: [{ sourceKey: "eng" }],
				},
			],
		},
	];
	const plan = buildPlan(state);
	expect(plan.renditions.filter((row) => row.codec === "DVB_SUBTITLE")).toEqual(
		[
			{ codec: "DVB_SUBTITLE", key: "dvb-eng", ingestKey: "jpn" },
			{ codec: "DVB_SUBTITLE", key: "dvb-eng-2", ingestKey: "eng" },
		],
	);
	expect(plan.muxings).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				key: "v360",
				kind: "BROADCAST_TS",
				additionalStreamKeys: ["dvb-eng"],
			}),
			expect.objectContaining({
				key: "second",
				kind: "BROADCAST_TS",
				additionalStreamKeys: ["dvb-eng-2"],
			}),
		]),
	);
});

it("omits generated Broadcast DVB renditions and bindings in QC-only jobs", () => {
	const state = structuredClone(DEFAULT_WIZARD_STATE);
	state.name = "Broadcast delivery QC";
	const input = state.inputFiles[0];
	if (!input) throw new Error("Missing input");
	input.path = "broadcast.ts";
	input.credentialId = "11111111-1111-4111-8111-111111111111";
	input.bucket = "media";
	state.output = {
		...state.output,
		credentialId: "22222222-2222-4222-8222-222222222222",
		bucket: "results",
	};
	state.sources = {
		captionStreams: [
			{
				key: "captions",
				kind: "DVB",
				inputFile: input.key,
				selectionMode: "POSITION_ABSOLUTE",
				position: 2,
			},
		],
	};
	state.videos = [
		{
			codec: "H264",
			height: 360,
			bitrate: 300_000,
			muxing: {
				kind: "BROADCAST_TS",
				filename: "output.ts",
				broadcastSubtitleTracks: [
					{ sourceKey: "captions", packetIdentifier: 258, rate: 50_000 },
				],
			},
		},
	];
	const plan = encodingPlanSchema.parse(
		buildPlan({
			...state,
			qc: { ...DEFAULT_WIZARD_QC, only: true, vmaf: true },
		}),
	);
	expect(plan.qc?.only).toBe(true);
	expect(plan.renditions.map((r) => r.codec)).toEqual(["H264"]);
	expect(plan.muxings[0]).not.toHaveProperty("additionalStreamKeys");
	expect(validatePlan(plan).filter(({ level }) => level === "error")).toEqual(
		[],
	);
	expect(
		compilePlan(plan).some((op) => op.kind === "CREATE_CODEC_DVB_SUBTITLE"),
	).toBe(false);
});

it("uses the published Broadcast TS clock bounds independently", () => {
	for (const value of [
		{ initialProgramClockReference: 9_000_000_000 },
		{ initialProgramClockReference: 2_576_980_377_600 },
		{ initialPresentationTimeStamp: 5_400_000 },
		{ initialPresentationTimeStamp: 0 },
	])
		expect(broadcastTsMuxingConfigurationSchema.parse(value)).toEqual(value);
	for (const value of [
		{ initialProgramClockReference: 2_576_980_377_601 },
		{ initialPresentationTimeStamp: 5_400_001 },
		{ initialProgramClockReference: -1 },
	])
		expect(broadcastTsMuxingConfigurationSchema.safeParse(value).success).toBe(
			false,
		);
});
