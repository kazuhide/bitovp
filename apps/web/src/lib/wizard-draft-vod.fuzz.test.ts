import { compilePlan, encodingPlanSchema } from "@bitovp/core";
import fc from "fast-check";
import { expect, it } from "vitest";
import {
	buildPlan,
	DEFAULT_WIZARD_STATE,
	type WizardState,
} from "@/app/vod/new/build-plan";
import {
	readWizardDraft,
	restoreVodWizardDraft,
	WIZARD_DRAFT_TTL,
	writeWizardDraft,
} from "./wizard-draft";

const draftKey = "vod-draft-fuzz";
const now = 1_800_000_000_000;
const runs = { seed: 233_202_612, numRuns: 32 };

function fixture(audioDuration: number): WizardState {
	return {
		...DEFAULT_WIZARD_STATE,
		name: "Draft delivery",
		inputFiles: [
			{
				key: "main",
				inputKey: "main",
				kind: "S3",
				credentialId: "44444444-4444-4444-8444-444444444444",
				bucket: "source-media",
				path: "picture.mov",
			},
		],
		output: {
			...DEFAULT_WIZARD_STATE.output,
			credentialId: "55555555-5555-4555-8555-555555555555",
			bucket: "delivery-media",
			basePath: "exports",
		},
		manifests: {
			hls: false,
			dash: true,
			dashOptions: { videoMuxingKind: "CMAF", audioMuxingKind: "FMP4" },
		},
		videos: [
			{
				height: 360,
				bitrate: 800_000,
				muxing: {
					kind: "CMAF",
					segmentLength: 5,
					streamConditionsMode: "DROP_STREAM",
				},
				conditions: {
					attribute: "HEIGHT",
					operator: "GREATER_THAN",
					value: "0",
				},
			},
		],
		audios: [
			{
				bitrate: 128_000,
				rate: 48_000,
				muxing: { segmentLength: audioDuration },
			},
		],
	};
}

function savedSnapshot(state: WizardState) {
	const serialized = writeWizardDraft(
		draftKey,
		"vod",
		state,
		5,
		localStorage,
		now,
	);
	if (!serialized) throw new Error("Missing saved VOD draft");
	return JSON.parse(serialized) as Record<string, unknown> & {
		value: {
			videos: { muxing: Record<string, unknown> }[];
			subtitles?: { muxing: Record<string, unknown> }[];
		};
	};
}

it.each([
	"segmentLength",
	"streamConditionsMode",
] as const)("drops a null or malformed %s while preserving unrelated draft settings", (field) => {
	// Each malformed type is included in every run. Strings are numerals
	// a JSON producer may have emitted, and objects are stale form controls.
	const malformed = fc.record({
		ticks: fc.integer({ min: 4, max: 32 }),
		text: fc.integer().map(String),
		flag: fc.boolean(),
		row: fc.record({ value: fc.integer() }),
		list: fc.array(fc.integer(), { maxLength: 3 }),
	});
	fc.assert(
		fc.property(malformed, ({ ticks, text, flag, row, list }) => {
			const audioDuration = ticks / 4;
			const state = fixture(audioDuration);
			const snapshot = savedSnapshot(state);
			const video = snapshot.value.videos[0];
			if (!video) throw new Error("Fixture has no video");
			for (const value of [null, text, flag, row, list]) {
				video.muxing[field] = value;
				localStorage.setItem(draftKey, JSON.stringify(snapshot));
				const draft = readWizardDraft(draftKey, "vod", localStorage, now);
				if (!draft) throw new Error("Discarded the entire draft");
				expect(draft.step).toBe(5);
				const restored = restoreVodWizardDraft(DEFAULT_WIZARD_STATE, draft);
				expect(restored.name).toBe(state.name);
				expect(restored.inputFiles).toEqual(state.inputFiles);
				expect(restored.output).toEqual(state.output);
				const plan = encodingPlanSchema.parse(buildPlan(restored));
				expect(restored.videos[0]?.muxing?.[field]).toBeUndefined();
				const ops = compilePlan(plan);
				expect(
					ops.find(({ step }) => step === "muxing:v360")?.payload,
				).toMatchObject({
					segmentLength: field === "segmentLength" ? 6 : 5,
					streamConditionsMode:
						field === "streamConditionsMode" ? "DROP_MUXING" : "DROP_STREAM",
				});
				expect(
					ops.find(({ step }) => step === "muxing:a128")?.payload.segmentLength,
				).toBe(audioDuration);
			}
		}),
		runs,
	);
});

it("uses the default for a null WebVTT duration and preserves the subtitle track", () => {
	const base = fixture(8);
	const source = base.inputFiles[0];
	if (!source) throw new Error("Fixture has no media source");
	const state: WizardState = {
		...base,
		inputFiles: [source, { ...source, key: "vtt", path: "captions-ja.vtt" }],
		sources: { fileStreams: [{ key: "vtt-ja", inputFile: "vtt" }] },
		subtitles: [
			{
				source: "vtt-ja",
				extras: { key: "captions" },
				language: "ja",
				label: "Japanese captions",
				muxing: { kind: "CHUNKED_TEXT", path: "captions", segmentLength: 8 },
			},
		],
	};
	const snapshot = savedSnapshot(state);
	const subtitle = snapshot.value.subtitles?.[0];
	if (!subtitle) throw new Error("Fixture has no saved subtitle");
	subtitle.muxing.segmentLength = null;
	localStorage.setItem(draftKey, JSON.stringify(snapshot));

	const draft = readWizardDraft(draftKey, "vod", localStorage, now);
	if (!draft) throw new Error("Discarded the entire draft");
	const restored = restoreVodWizardDraft(DEFAULT_WIZARD_STATE, draft);
	const plan = encodingPlanSchema.parse(buildPlan(restored));
	expect(plan.renditions.find(({ key }) => key === "captions")).toMatchObject({
		ingestKey: "vtt-ja",
		codec: "WEBVTT",
		language: "ja",
		label: "Japanese captions",
	});
	expect(
		compilePlan(plan).find(({ step }) => step === "muxing:captions"),
	).toMatchObject({
		kind: "CREATE_MUXING_CHUNKED_TEXT",
		payload: { segmentLength: 10, outputPath: "exports/captions" },
		refs: { streamId: "stream:captions" },
	});
});

it("discards invalid or expired envelopes and can save a fresh draft in the same slot", () => {
	fc.assert(
		fc.property(fc.integer({ min: 1, max: 1000 }), (offset) => {
			const state = fixture(8);
			const snapshot = savedSnapshot(state);
			for (const patch of [
				{ version: 3 + offset },
				{ step: 8 + offset },
				{ kind: "live" },
				{ savedAt: now + offset },
				{ savedAt: now - WIZARD_DRAFT_TTL - offset + 1 },
			]) {
				localStorage.setItem(
					draftKey,
					JSON.stringify({ ...snapshot, ...patch }),
				);
				expect(readWizardDraft(draftKey, "vod", localStorage, now)).toBeNull();
				expect(localStorage.getItem(draftKey)).toBeNull();
				expect(savedSnapshot(state).value.videos).toHaveLength(1);
				expect(readWizardDraft(draftKey, "vod", localStorage, now)?.step).toBe(
					5,
				);
			}
		}),
		runs,
	);
});
