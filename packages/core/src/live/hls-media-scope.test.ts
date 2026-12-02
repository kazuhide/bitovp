import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compileLiveChannel } from "./compiler";
import { liveChannelPlanSchema } from "./schema";
import { validateLiveChannel } from "./validate";

function fixturePlan(name: string) {
	return liveChannelPlanSchema.parse(
		JSON.parse(
			readFileSync(
				join(__dirname, "__fixtures__", `${name}.plan.json`),
				"utf8",
			),
		),
	);
}

/**
 * Review-323 I1, live twin: the HLS media NAME suffix is decided by how many
 * audio entries THIS manifest lists, not by how many audio renditions the
 * channel carries. Two manifests partitioned by `audioMuxingKind`, one audio
 * each — neither has anything to disambiguate.
 */
function twoManifestChannel() {
	const plan = fixturePlan("live-rtmp-simple");
	const a128 = plan.renditions.find((r) => r.key === "a128");
	const a128Mux = plan.muxings.find((m) => m.streamKey === "a128");
	if (!a128 || a128Mux?.kind !== "FMP4") {
		throw new Error("fixture drift: live-rtmp-simple has no fMP4 audio a128");
	}
	plan.renditions.push({ ...a128, key: "a2" });
	plan.muxings.push({
		key: "a2",
		kind: "TS",
		streamKey: "a2",
		segmentLength: a128Mux.segmentLength,
		segmentNaming: "seg_%number%.ts",
		destination: a128Mux.destination,
	} as (typeof plan.muxings)[number]);
	const hls = plan.liveManifests.find((m) => m.kind === "HLS");
	if (hls?.kind !== "HLS") {
		throw new Error("fixture drift: no HLS manifest");
	}
	hls.audioMuxingKind = "FMP4";
	plan.liveManifests.push({
		...hls,
		key: "hls-ts",
		manifestName: "stream-ts.m3u8",
		audioMuxingKind: "TS",
	} as (typeof plan.liveManifests)[number]);
	return liveChannelPlanSchema.parse(plan);
}

describe("live HLS audio media names are scoped to the manifest", () => {
	it("one audio per manifest keeps the vendor literal in both masters", () => {
		const names = compileLiveChannel(twoManifestChannel())
			.filter((op) => op.kind === "CREATE_HLS_AUDIO_MEDIA")
			.map((op) => [op.step, (op.payload as { name: string }).name]);
		expect(names).toEqual([
			["hls-media:hls:a128", "HLS Audio Media"],
			["hls-media:hls-ts:a2", "HLS Audio Media"],
		]);
	});

	it("two audios in ONE manifest still get the suffix (the HIGH-8 fix stands)", () => {
		const plan = twoManifestChannel();
		// Drop the partition: the first manifest now lists both legs.
		const hls = plan.liveManifests.find((m) => m.key === "hls");
		if (hls && hls.kind === "HLS") {
			hls.audioMuxingKind = undefined;
		}
		plan.liveManifests = plan.liveManifests.filter((m) => m.key !== "hls-ts");
		const names = compileLiveChannel(plan)
			.filter((op) => op.kind === "CREATE_HLS_AUDIO_MEDIA")
			.map((op) => (op.payload as { name: string }).name)
			.sort();
		expect(names).toEqual(["HLS Audio Media (a128)", "HLS Audio Media (a2)"]);
	});

	it("omits an audio group when only DASH selects the channel's separate audio", () => {
		const plan = twoManifestChannel();
		const [hls] = plan.liveManifests;
		if (hls?.kind !== "HLS") throw new Error("fixture drift: no HLS manifest");
		hls.audioMuxingKind = "TS";
		plan.renditions = plan.renditions.filter(({ key }) => key !== "a2");
		plan.muxings = plan.muxings.filter(({ key }) => key !== "a2");
		plan.liveManifests = [
			hls,
			{
				key: "dash",
				kind: "DASH",
				manifestName: "stream.mpd",
				name: "DASH",
				destination: hls.destination,
				audioLanguage: hls.audioLanguage,
				representationType: "TEMPLATE",
			},
		];
		expect(
			validateLiveChannel(plan).filter(({ level }) => level === "error"),
		).toEqual([]);

		const ops = compileLiveChannel(plan);
		expect(ops.some(({ kind }) => kind === "CREATE_HLS_AUDIO_MEDIA")).toBe(
			false,
		);
		expect(
			ops.some(
				({ refs, kind }) =>
					kind === "CREATE_DASH_REPRESENTATION_FMP4" &&
					refs.muxingId === "muxing:a128",
			),
		).toBe(true);
		const variants = ops.filter(
			({ kind }) => kind === "CREATE_HLS_STREAM_INFO",
		);
		expect(variants.length).toBeGreaterThan(0);
		for (const variant of variants)
			expect(variant.payload).not.toHaveProperty("audio");
	});

	it("uses the published group only for variants without muxed-in audio", () => {
		const plan = fixturePlan("live-hls-ts-muxed");
		const [hls] = plan.liveManifests;
		const firstVariant = plan.muxings.find(({ key }) => key === "v540");
		if (hls?.kind !== "HLS" || firstVariant?.kind !== "TS")
			throw new Error("fixture drift: expected HLS with a TS variant");
		firstVariant.additionalStreamKeys = [];
		plan.muxings.push({
			key: "a128",
			kind: "FMP4",
			streamKey: "a128",
			segmentLength: 6,
			segmentNaming: "segment_%number%.m4s",
			initSegmentName: "init.mp4",
			destination: {
				outputKey: "origin",
				path: `${hls.destination.path}/audio/128000`,
			},
		});
		expect(
			validateLiveChannel(plan).filter(({ level }) => level === "error"),
		).toEqual([]);

		const ops = compileLiveChannel(plan);
		expect(
			ops.find(({ kind }) => kind === "CREATE_HLS_AUDIO_MEDIA"),
		).toMatchObject({
			payload: { groupId: hls.audioGroupId },
			refs: { muxingId: "muxing:a128" },
		});
		expect(
			ops
				.filter(({ kind }) => kind === "CREATE_HLS_STREAM_INFO")
				.map(({ refs, payload }) => [refs.muxingId, payload.audio]),
		).toEqual([
			["muxing:v540", hls.audioGroupId],
			["muxing:v720", undefined],
		]);
	});
});
