import {
	compileLiveChannel,
	liveChannelPlanSchema,
	validateLiveChannel,
} from "@bitovp/core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	mergeWizardDraft,
	readWizardDraft,
	writeWizardDraft,
} from "@/lib/wizard-draft";
import {
	buildLiveChannelPlan,
	DEFAULT_LIVE_WIZARD_STATE,
	type LiveWizardState,
} from "./build-live-plan";
import { dvrGaugeModel } from "./dvr-gauge";
import { tryImportLiveChannelIntoWizard } from "./live-plan-to-wizard";
import { manifestLegs } from "./manifests-section";

const seeds = [20261202, 232] as const;
const runs = 80;
const draftKey = "live-property-fixture";
const now = 1_800_000_000_000;

function fixture(): LiveWizardState {
	const state = structuredClone(DEFAULT_LIVE_WIZARD_STATE);
	state.name = "Live properties";
	state.accountId = "33333333-3333-4333-8333-333333333333";
	state.output.credentialId = "44444444-4444-4444-8444-444444444444";
	state.output.bucket = "sample-media";
	state.output.basePath = "live/properties";
	return state;
}

function check<T>(property: fc.IProperty<T>, seed: number) {
	const path = process.env.BITOVP_PROPERTY_REPLAY_PATH;
	if (
		path !== undefined &&
		(!/^\d+(?::\d+)*$/u.test(path) || Number(path.split(":", 1)[0]) >= runs)
	) {
		throw new Error("Invalid fast-check replay path");
	}
	const result = fc.check(property, {
		seed,
		numRuns: runs,
		path,
		endOnFailure: path !== undefined,
	});
	if (result.failed)
		throw new Error(fc.defaultReportMessage(result) ?? undefined);
	expect(result.numSkips).toBe(0);
	if (path === undefined) expect(result.numRuns).toBe(runs);
	else
		expect(
			result.numRuns,
			"Replay did not execute a property case",
		).toBeGreaterThan(0);
}

function compileMuxings(state: LiveWizardState) {
	const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(state));
	return compileLiveChannel(plan)
		.filter(({ step }) => step.startsWith("muxing:"))
		.map(({ step, kind, payload }) => [
			step.slice(7),
			kind,
			payload?.segmentLength,
		]);
}

// An eighth of a second is exactly representable. The oracle counts these ticks
// with integer arithmetic and selects tracks directly from the generated choices.
const ticks = fc.integer({ min: 1, max: 96 });
const muxingDuration = fc.option(ticks, { nil: undefined });
const layouts = fc.record({
	inherited: ticks,
	ts: muxingDuration,
	video: muxingDuration,
	audio: muxingDuration,
	videoContainer: fc.constantFrom("CMAF" as const, "FMP4" as const),
	edit: ticks,
});

const HLS_KEYS = ["hls-ts", "hls-fmp4", "hls-all"] as const;
const DASH_KEY = "dash" as const;
type HlsKey = (typeof HLS_KEYS)[number];

const manifests = fc.record({
	timeshift: fc.integer({ min: 1, max: 65_000 }),
	ts: ticks,
	fmp4: ticks,
	audio: ticks,
	chunkedText: ticks,
	fmp4Text: ticks,
	order: fc.shuffledSubarray([...HLS_KEYS, DASH_KEY], {
		minLength: 4,
		maxLength: 4,
	}),
});

function cards(state: LiveWizardState) {
	return [
		...[state.manifests.hls, ...(state.manifests.additionalHls ?? [])].map(
			(hls) => ({
				key: hls.key,
				kind: "HLS" as const,
				state: { ...state, manifests: { ...state.manifests, hls } },
			}),
		),
		{ key: state.manifests.dash.key, kind: "DASH" as const, state },
	];
}

function expectedTotal(windowSeconds: number, trackTicks: number[]): number {
	const window = BigInt(windowSeconds * 8);
	return trackTicks.reduce((total, value) => {
		const divisor = BigInt(value);
		return total + Number((window + divisor - 1n) / divisor);
	}, 0);
}

function budgetLevel(total: number) {
	if (total > 54_000) return "over";
	if (total > 43_200) return "warning";
	return "ok";
}

describe("Live wizard generated contracts", () => {
	it.each(
		seeds,
	)("preserves muxing ownership through draft, copy, and an isolated edit (seed %s)", (seed) =>
		check(
			fc.property(layouts, (input) => {
				const state = fixture();
				state.segmentLength = input.inherited / 8;
				const [video] = state.videos;
				const [audio] = state.audios;
				if (!video || !audio) throw new Error("Missing input fixture");
				state.videos = [
					{
						...video,
						container: "TS",
						muxing: {
							segmentLength: input.ts === undefined ? undefined : input.ts / 8,
						},
					},
					{
						...video,
						height: 1080,
						width: 1920,
						bitrate: 5_000_000,
						container: input.videoContainer,
						muxing: {
							segmentLength:
								input.video === undefined ? undefined : input.video / 8,
						},
					},
				];
				state.audios = [
					{
						...audio,
						muxing: {
							segmentLength:
								input.audio === undefined ? undefined : input.audio / 8,
						},
					},
				];
				const expected = [
					["v720", "CREATE_MUXING_TS", (input.ts ?? input.inherited) / 8],
					[
						"v1080",
						`CREATE_MUXING_${input.videoContainer}`,
						(input.video ?? input.inherited) / 8,
					],
					["a128", "CREATE_MUXING_FMP4", (input.audio ?? input.inherited) / 8],
				];
				expect(compileMuxings(state)).toEqual(expected);

				const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(state));
				const copied = tryImportLiveChannelIntoWizard(plan);
				if (!copied.ok) throw new Error(copied.reasonKey);
				expect(compileMuxings(copied.state)).toEqual(expected);

				const storage = {
					data: new Map<string, string>(),
					getItem(key: string) {
						return this.data.get(key) ?? null;
					},
					setItem(key: string, value: string) {
						this.data.set(key, value);
					},
					removeItem(key: string) {
						this.data.delete(key);
					},
				};
				expect(
					writeWizardDraft(draftKey, "live", state, 4, storage, now),
				).toBeDefined();
				const saved = readWizardDraft(draftKey, "live", storage, now);
				if (!saved) throw new Error("Generated draft was lost");
				expect(saved.step).toBe(4);
				const restored = mergeWizardDraft(fixture(), saved.value, "live");
				expect(compileMuxings(restored)).toEqual(expected);

				const row = restored.videos[0];
				if (!row) throw new Error("Restored video is missing");
				row.muxing = { ...row.muxing, segmentLength: input.edit / 8 };
				expect(compileMuxings(restored)).toEqual([
					["v720", "CREATE_MUXING_TS", input.edit / 8],
					...expected.slice(1),
				]);
				expect(compileMuxings(state)).toEqual(expected);

				// v1 stored one common length and no per-muxing overrides.
				// The older manifest step 4 is now step 6.
				const legacyValue = {
					...saved.value,
					videos: state.videos.map(({ muxing: _, ...track }) => track),
					audios: state.audios.map(({ muxing: _, ...track }) => track),
				};
				storage.setItem(
					draftKey,
					JSON.stringify({
						version: 1,
						kind: "live",
						step: 4,
						savedAt: now,
						value: legacyValue,
					}),
				);
				const legacy = readWizardDraft(draftKey, "live", storage, now);
				if (!legacy) throw new Error("Legacy draft was lost");
				expect(legacy.step).toBe(6);
				const migrated = mergeWizardDraft(fixture(), legacy.value, "live");
				expect(compileMuxings(migrated)).toEqual(
					expected.map(([key, kind]) => [key, kind, input.inherited / 8]),
				);
			}),
			seed,
		));

	it.each(
		seeds,
	)("keeps each copied manifest's gauge aligned to its own tracks and C8 (seed %s)", (seed) =>
		check(
			fc.property(manifests, (input) => {
				const state = fixture();
				state.inputKind = "SRT";
				state.start.streamKey = "propertyTest";
				const [video] = state.videos;
				const [audio] = state.audios;
				if (!video || !audio) throw new Error("Missing input fixture");
				state.videos = [
					{
						...video,
						container: "TS",
						muxing: { segmentLength: input.ts / 8 },
					},
					{
						...video,
						height: 1080,
						width: 1920,
						bitrate: 5_000_000,
						container: "FMP4",
						muxing: { segmentLength: input.fmp4 / 8 },
					},
				];
				state.audios = [
					{ ...audio, muxing: { segmentLength: input.audio / 8 } },
				];
				state.dvbSubtitles = [
					{
						key: "ja",
						position: 2,
						language: "ja",
						label: "Japanese",
						packaging: "CHUNKED_TEXT",
						segmentLength: input.chunkedText / 8,
					},
					{
						key: "en",
						position: 3,
						language: "en",
						label: "English",
						packaging: "FMP4",
						segmentLength: input.fmp4Text / 8,
					},
				];
				const hls = (key: HlsKey, videoMuxingKind: "" | "FMP4" | "TS") => ({
					...state.manifests.hls,
					key,
					manifestName: `${key}.m3u8`,
					videoMuxingKind,
					timeshift: input.timeshift,
				});
				state.manifests.hls = hls("hls-ts", "TS");
				state.manifests.additionalHls = [
					hls("hls-fmp4", "FMP4"),
					hls("hls-all", ""),
				];
				state.manifests.dash = {
					...state.manifests.dash,
					key: DASH_KEY,
					enabled: true,
					timeshift: input.timeshift,
				};
				state.manifestOrder = input.order;
				const published: Record<string, number[]> = {
					"hls-ts": [input.ts, input.audio, input.chunkedText],
					"hls-fmp4": [input.fmp4, input.audio, input.chunkedText],
					"hls-all": [input.ts, input.fmp4, input.audio, input.chunkedText],
					dash: [input.fmp4, input.audio, input.chunkedText, input.fmp4Text],
				};

				const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(state));
				expect(plan.liveManifests.map(({ key }) => key)).toEqual(input.order);
				const copied = tryImportLiveChannelIntoWizard(plan);
				if (!copied.ok) throw new Error(copied.reasonKey);
				const issues = validateLiveChannel(plan).filter(
					({ code }) => code === "C8",
				);
				expect(
					cards(copied.state)
						.map(({ key }) => key)
						.sort(),
				).toEqual([...input.order].sort());
				for (const card of cards(copied.state)) {
					const key = card.key;
					const divisors = key === undefined ? undefined : published[key];
					if (!divisors) throw new Error(`Unknown manifest key ${key}`);
					const legs = manifestLegs(card.state, card.kind);
					expect(
						legs.map(({ segmentLengthSec }) => segmentLengthSec * 8),
					).toEqual(divisors);
					const total = expectedTotal(input.timeshift, divisors);
					const level = budgetLevel(total);
					expect(dvrGaugeModel(input.timeshift, legs)).toMatchObject({
						state: "on",
						totalElements: total,
						level,
					});
					const position = plan.liveManifests.findIndex(
						(manifest) => manifest.key === key,
					);
					const notice = issues.find(
						({ path }) => path === `liveManifests[${position}].timeshift`,
					);
					if (level === "ok") expect(notice).toBeUndefined();
					else {
						expect(notice?.level).toBe(level === "over" ? "error" : "warning");
						expect(notice?.message).toContain(`~${total} manifest elements`);
					}
				}
			}),
			seed,
		));
});
