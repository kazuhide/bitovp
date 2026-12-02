import { liveChannelPlanSchema } from "@bitovp/core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	mergeWizardDraft,
	readWizardDraft,
	WIZARD_DRAFT_TTL,
	writeWizardDraft,
} from "@/lib/wizard-draft";
import {
	buildLiveChannelPlan,
	DEFAULT_LIVE_WIZARD_STATE,
} from "./build-live-plan";
import { tryImportLiveChannelIntoWizard } from "./live-plan-to-wizard";

const key = "live-fuzz-fixture";
const now = 1_800_000_000_000;
const seeds = [20261202, 232] as const;
const runs = 80;

function storageWith(raw?: string) {
	const values = new Map([["unrelated-draft", "retained"]]);
	if (raw !== undefined) values.set(key, raw);
	return {
		getItem: (slot: string) => values.get(slot) ?? null,
		setItem: (slot: string, value: string) => {
			values.set(slot, value);
		},
		removeItem: (slot: string) => {
			values.delete(slot);
		},
	};
}

function draftFixture(videoLength: number, audioLength: number) {
	const state = structuredClone(DEFAULT_LIVE_WIZARD_STATE);
	state.name = "Serialization fixture";
	state.output.credentialId = "00000000-0000-4000-8000-000000000002";
	state.output.bucket = "sample-media";
	state.output.basePath = "live/fuzz";
	state.segmentLength = 4;
	const [video] = state.videos;
	const [audio] = state.audios;
	if (!video || !audio) throw new Error("Missing rendition fixture");
	state.videos = [{ ...video, muxing: { segmentLength: videoLength } }];
	state.audios = [{ ...audio, muxing: { segmentLength: audioLength } }];
	const serialized = writeWizardDraft(
		key,
		"live",
		state,
		4,
		storageWith(),
		now,
	);
	if (!serialized) throw new Error("Could not write valid draft fixture");
	return { state, serialized };
}

function withVideoDuration(serialized: string, duration: unknown): string {
	const draft = JSON.parse(serialized);
	draft.value.videos[0].muxing.segmentLength = duration;
	return JSON.stringify(draft);
}

function restoredVideoAndAudioDurations(serialized: string) {
	const storage = storageWith(serialized);
	const restored = readWizardDraft(key, "live", storage, now);
	if (!restored) throw new Error("Malformed leaf dropped the entire draft");
	const state = mergeWizardDraft(
		DEFAULT_LIVE_WIZARD_STATE,
		restored.value,
		"live",
	);
	expect(storage.getItem("unrelated-draft")).toBe("retained");
	return buildLiveChannelPlan(state).muxings.map((muxing) =>
		"segmentLength" in muxing ? muxing.segmentLength : undefined,
	);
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

const positiveTicks = fc.integer({ min: 1, max: 80 }).map((n) => n / 8);
const invalidShape = fc.oneof(
	fc.constantFrom(null, true, false, "", [], {}),
	positiveTicks.map((n) => String(n)),
	fc.record({ seconds: positiveTicks }),
);
const nonPositive = fc.integer({ min: -10_000, max: 0 });
const invalidDraftKind = fc.constantFrom(
	"truncate",
	"version",
	"kind",
	"step",
	"clock",
	"expired",
);

describe("Live wizard serialization fuzzing", () => {
	it("omits null Live segment lengths and preserves untouched audio", () => {
		const { serialized } = draftFixture(2, 8);
		const nested = withVideoDuration(serialized, null);
		expect(restoredVideoAndAudioDurations(nested)).toEqual([4, 8]);

		const damaged = JSON.parse(nested);
		damaged.value.segmentLength = null;
		const projected = writeWizardDraft(
			key,
			"live",
			damaged.value,
			4,
			storageWith(),
			now,
		);
		if (!projected) throw new Error("Could not project the draft");
		const value = JSON.parse(projected).value;
		expect(value).not.toHaveProperty("segmentLength");
		expect(value.videos[0].muxing).not.toHaveProperty("segmentLength");
		expect(restoredVideoAndAudioDurations(JSON.stringify(damaged))).toEqual([
			DEFAULT_LIVE_WIZARD_STATE.segmentLength,
			8,
		]);
	});

	it.each(
		seeds,
	)("recovers unrelated draft settings after nested JSON corruption (seed %s)", (seed) =>
		check(
			fc.property(
				positiveTicks,
				positiveTicks,
				invalidShape,
				invalidDraftKind,
				fc.integer({ min: 1, max: 16 }),
				(videoLength, audioLength, value, operation, difference) => {
					const { serialized } = draftFixture(videoLength, audioLength);
					expect(
						restoredVideoAndAudioDurations(
							withVideoDuration(serialized, value),
						),
					).toEqual([4, audioLength]);
					const invalid = JSON.parse(serialized);
					switch (operation) {
						case "truncate":
							break;
						case "version":
							invalid.version = 4 + difference;
							break;
						case "kind":
							invalid.kind = "vod";
							break;
						case "step":
							invalid.step = 8 + difference;
							break;
						case "clock":
							invalid.savedAt = now + difference;
							break;
						case "expired":
							invalid.savedAt = now - WIZARD_DRAFT_TTL - difference;
							break;
					}
					const damaged =
						operation === "truncate"
							? serialized.slice(0, -difference)
							: JSON.stringify(invalid);
					const storage = storageWith(damaged);
					expect(readWizardDraft(key, "live", storage, now)).toBeNull();
					expect(storage.getItem(key)).toBeNull();
					expect(storage.getItem("unrelated-draft")).toBe("retained");
				},
			),
			seed,
		));

	it.each(
		seeds,
	)("rejects invalid plan durations across muxings and manifest windows (seed %s)", (seed) =>
		check(
			fc.property(
				positiveTicks,
				positiveTicks,
				fc.oneof(invalidShape, nonPositive),
				(videoLength, audioLength, invalid) => {
					const { state } = draftFixture(videoLength, audioLength);
					const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(state));
					const original = structuredClone(plan);
					expect(tryImportLiveChannelIntoWizard(plan).ok).toBe(true);
					const [firstMuxing, ...otherMuxings] = plan.muxings;
					const [firstManifest, ...otherManifests] = plan.liveManifests;
					if (!firstMuxing || !firstManifest)
						throw new Error("Missing plan fixture");
					for (const value of [
						invalid,
						// A legal JSON number token can still exceed JavaScript's range.
						JSON.parse("1e309"),
					]) {
						const brokenMuxings = [
							{ ...firstMuxing, segmentLength: value },
							...otherMuxings,
						];
						const brokenManifests = [
							{ ...firstManifest, timeshift: value },
							...otherManifests,
						];
						expect(
							tryImportLiveChannelIntoWizard({
								...plan,
								muxings: brokenMuxings,
							}),
						).toEqual({
							ok: false,
							reasonKey: "uiX.couldNotDuplicateInvalidPlan",
						});
						expect(
							tryImportLiveChannelIntoWizard({
								...plan,
								liveManifests: brokenManifests,
							}),
						).toEqual({
							ok: false,
							reasonKey: "uiX.couldNotDuplicateInvalidPlan",
						});
					}
					expect(plan).toEqual(original);
				},
			),
			seed,
		));
});
