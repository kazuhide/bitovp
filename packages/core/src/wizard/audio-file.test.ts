import { expect, it } from "vitest";
import { compilePlan } from "../plan/compiler";
import { encodingPlanSchema } from "../plan/schema";
import type { StreamCondition } from "../plan/stream-conditions";
import { validatePlan } from "../plan/validate";
import { compileExpectedArtefacts } from "../verify/expected";
import {
	buildPlan,
	DEFAULT_WIZARD_STATE,
	defaultWizardAudioFile,
	type WizardAudioFile,
} from "./build-plan";
import { tryImportPresetIntoWizard } from "./plan-to-wizard";

const credential = "11111111-1111-4111-8111-111111111111";
const inputExists = {
	attribute: "INPUTSTREAM",
	operator: "EQUAL",
	value: "true",
} satisfies StreamCondition;
it.each([
	"PCM",
	"COPY",
] as const)("builds and reopens an editable %s audio-only file with the original output", (mode) => {
	const state = structuredClone(DEFAULT_WIZARD_STATE);
	state.name = "Archive";
	Object.assign(state.inputFiles[0] ?? {}, {
		credentialId: credential,
		bucket: "source",
		path: "movie.mov",
	});
	Object.assign(state.output, {
		credentialId: credential,
		bucket: "vault",
		basePath: "exports/",
		publicRead: false,
	});
	state.audioFile =
		mode === "PCM"
			? {
					mode,
					position: 1,
					filename: "master.wav",
					sampleFormat: "S24LE",
					channelLayout: "STEREO",
					rate: 48000,
				}
			: {
					mode,
					position: 1,
					filename: "original.mov",
					container: "PROGRESSIVE_MOV",
					sourceCodec: "PCM",
					inspectionId: credential,
				};
	const p = encodingPlanSchema.parse(buildPlan(state));
	expect(validatePlan(p).filter((i) => i.level === "error")).toEqual([]);
	expect(p.ingest).toMatchObject([
		{ position: 1, inputPath: "movie.mov", selectionMode: "AUDIO_RELATIVE" },
	]);
	expect(p.renditions).toHaveLength(1);
	expect(p.renditions[0]).toMatchObject(
		mode === "PCM"
			? { codec: "PCM", bitrate: 2304000 }
			: {
					codec: "AUDIO_PASSTHROUGH",
					sourceCodec: "PCM",
					inspectionId: credential,
				},
	);
	expect(p.muxings).toMatchObject([
		{ filename: state.audioFile.filename, destination: { path: "exports/" } },
	]);
	expect(p.manifests).toHaveLength(0);
	const back = tryImportPresetIntoWizard(p);
	expect(back.ok).toBe(true);
	if (!back.ok) throw new Error("Audio file must round trip in the form");
	expect(back.state.audioFile).toEqual(state.audioFile);
	expect(encodingPlanSchema.parse(buildPlan(back.state))).toEqual(p);
});

it.each([
	{
		mode: "MP3",
		position: 1,
		filename: "download.mp3",
		bitrate: 192000,
		rate: 44100,
	},
	{
		mode: "PACKED_AUDIO",
		position: 1,
		bitrate: 128000,
		rate: 48000,
		segmentLength: 3,
		segmentNamingTemplate: "spoken-{rand_chars:6}-%number%.aac",
		startOffset: 12,
	},
] satisfies WizardAudioFile[])("round trips standalone $mode delivery and compiles its selected output", (audioFile) => {
	const state = structuredClone(DEFAULT_WIZARD_STATE);
	state.name = "Audio delivery";
	Object.assign(state.inputFiles[0] ?? {}, {
		credentialId: credential,
		bucket: "source",
		path: "movie.mov",
	});
	Object.assign(state.output, {
		credentialId: credential,
		bucket: "deliver",
		basePath: "audio/",
		publicRead: false,
	});
	state.audioFile = audioFile;
	const plan = encodingPlanSchema.parse(buildPlan(state));
	expect(validatePlan(plan).filter((issue) => issue.level === "error")).toEqual(
		[],
	);
	expect(plan.ingest).toMatchObject([
		{ selectionMode: "AUDIO_RELATIVE", position: 1 },
	]);
	expect(plan.renditions).toMatchObject([
		{
			codec: audioFile.mode === "MP3" ? "MP3" : "AAC",
			bitrate: audioFile.bitrate,
			rate: audioFile.rate,
		},
	]);
	const operation = compilePlan(plan).find(
		(op) => op.kind === `CREATE_MUXING_${audioFile.mode}`,
	);
	expect(operation).toMatchObject({
		refs: { streamId: "stream:audio-file", outputId: "output:origin" },
		payload: {
			outputPath: "audio/",
			...(audioFile.mode === "MP3"
				? { filename: "download.mp3" }
				: {
						segmentLength: 3,
						segmentNamingTemplate: "spoken-{rand_chars:6}-%number%.aac",
						startOffset: 12,
					}),
		},
	});
	const reopened = tryImportPresetIntoWizard(plan);
	if (!reopened.ok) throw new Error("Audio delivery must reopen in the form");
	expect(reopened.state.audioFile).toEqual(audioFile);
	expect(encodingPlanSchema.parse(buildPlan(reopened.state))).toEqual(plan);
});

it("carries the explicit MP3 channel layout from Audio details through compile and copy", () => {
	const state = structuredClone(DEFAULT_WIZARD_STATE);
	state.name = "Mono audio";
	Object.assign(state.inputFiles[0] ?? {}, {
		credentialId: credential,
		bucket: "source",
		path: "movie.mov",
	});
	Object.assign(state.output, { credentialId: credential, bucket: "deliver" });
	state.audioFile = {
		mode: "MP3",
		position: 0,
		filename: "mono.mp3",
		bitrate: 128000,
		rate: 48000,
		channelLayout: "MONO",
	};
	const plan = encodingPlanSchema.parse(buildPlan(state));
	expect(
		compilePlan(plan).find((op) => op.kind === "CREATE_CODEC_MP3")?.payload,
	).toMatchObject({ channelLayout: "MONO" });
	expect(compileExpectedArtefacts(plan).muxings).toMatchObject([
		{ audio: { codec: "MP3", channelLayout: "MONO" } },
	]);
	const reopened = tryImportPresetIntoWizard(plan);
	if (!reopened.ok) throw new Error("MP3 must reopen in the form");
	expect(reopened.state.audioFile).toEqual(state.audioFile);
});

it.each([
	defaultWizardAudioFile,
	{ mode: "MP3", position: 1, filename: "audio.mp3", bitrate: 128000 },
	{
		mode: "PACKED_AUDIO",
		position: 1,
		bitrate: 128000,
		rate: 48000,
		segmentLength: 6,
		segmentNaming: "audio_%number%.aac",
	},
] satisfies WizardAudioFile[])("retains input conditions and an explicit output policy in a copied $mode job", (audioFile) => {
	const state = structuredClone(DEFAULT_WIZARD_STATE);
	state.name = "Conditional audio delivery";
	Object.assign(state.inputFiles[0] ?? {}, {
		credentialId: credential,
		bucket: "source",
		path: "movie.mov",
	});
	Object.assign(state.output, { credentialId: credential, bucket: "deliver" });
	state.audioFile = {
		...audioFile,
		conditions: inputExists,
		streamConditionsMode: "DROP_STREAM",
	};
	const plan = encodingPlanSchema.parse(buildPlan(state));
	expect(validatePlan(plan).filter((issue) => issue.level === "error")).toEqual(
		[],
	);
	const operations = compilePlan(plan);
	expect(
		operations.find((op) => op.step === "stream:audio-file")?.payload,
	).toHaveProperty("conditions", inputExists);
	expect(
		operations.find((op) => op.step === "muxing:file")?.payload,
	).toHaveProperty("streamConditionsMode", "DROP_STREAM");
	const reopened = tryImportPresetIntoWizard(plan);
	if (!reopened.ok)
		throw new Error("Conditional audio delivery must reopen in the form");
	expect(reopened.state.audioFile).toEqual(state.audioFile);
	expect(encodingPlanSchema.parse(buildPlan(reopened.state))).toEqual(plan);
});

it.each([
	{
		display: "custom keys",
		streamKey: "spoken-aac",
		muxingKey: "spoken-pack",
		name: undefined,
	},
	{
		display: "the file-export keys without a name",
		streamKey: "audio-file",
		muxingKey: "file",
		name: undefined,
	},
	{
		display: "the file-export keys and name with mono AAC",
		streamKey: "audio-file",
		muxingKey: "file",
		name: "Packed audio",
	},
])("reopens normal Packed Audio with $display and no manifests", ({
	streamKey,
	muxingKey,
	name,
}) => {
	const state = structuredClone(DEFAULT_WIZARD_STATE);
	state.name = "Audio muxing";
	Object.assign(state.inputFiles[0] ?? {}, {
		credentialId: credential,
		bucket: "source",
		path: "movie.mov",
	});
	Object.assign(state.output, {
		credentialId: credential,
		bucket: "deliver",
		basePath: "audio/",
		publicRead: false,
	});
	state.videos = [];
	state.audios = [
		{
			codec: "AAC",
			bitrate: 128_000,
			rate: 48_000,
			extras: { key: streamKey, name },
			...(name && { channelLayout: "MONO" as const }),
			muxing: {
				kind: "PACKED_AUDIO",
				key: muxingKey,
				path: "spoken",
				segmentLength: 3,
				segmentNamingTemplate: "spoken-{rand_chars:6}-%number%.aac",
				startOffset: 12,
			},
		},
	];
	state.manifests = { hls: false, dash: false };
	const plan = encodingPlanSchema.parse(buildPlan(state));
	expect(validatePlan(plan).filter(({ level }) => level === "error")).toEqual(
		[],
	);
	expect(plan.renditions).toMatchObject([{ key: streamKey }]);
	const rendition = plan.renditions[0];
	if (rendition?.codec !== "AAC") throw new Error("Expected AAC rendition");
	expect(rendition.name).toBe(name);
	expect(plan.muxings).toMatchObject([
		{ key: muxingKey, streamKey, kind: "PACKED_AUDIO" },
	]);
	const reopened = tryImportPresetIntoWizard(plan);
	if (!reopened.ok)
		throw new Error(
			`Normal Packed Audio must reopen in the form (${reopened.reasonKey})`,
		);
	expect(reopened.state.audioFile).toBeUndefined();
	expect(encodingPlanSchema.parse(buildPlan(reopened.state))).toEqual(plan);
});
