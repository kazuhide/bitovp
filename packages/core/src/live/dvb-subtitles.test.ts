import { expect, it } from "vitest";
import { compileExpectedLiveArtefacts } from "../verify/expected-live";
import base from "./__fixtures__/live-srt-listener.plan.json";
import zixi from "./__fixtures__/live-zixi.plan.json";
import { compileLiveChannel } from "./compiler";
import { resolveLiveEncodingOption } from "./encoding-option";
import { liveManifestSegmentLists } from "./manifest-segment-lists";
import { rebaseLivePlanForRun } from "./run-rebase";
import { liveChannelPlanSchema } from "./schema";
import { validateLiveChannel } from "./validate";

const track = {
	key: "jpn",
	position: 2,
	inputPath: "/",
	language: "ja",
	label: "日本語",
	packaging: "CHUNKED_TEXT",
	segmentLength: 6,
	destination: {
		outputKey: "origin",
		path: "output/live-srt-listener/subtitles/jpn",
	},
};
function plan(tracks = [track]) {
	return liveChannelPlanSchema.parse({ ...base, dvbSubtitles: tracks });
}

const ttml = { ...track, inputFormat: "TTML" };
function ttmlPlan(packaging: string, encoderVersion = "2.295.0") {
	return liveChannelPlanSchema.parse({
		...base,
		bitmovin: { ...base.bitmovin, encoderVersion },
		dvbSubtitles: [{ ...ttml, packaging }],
	});
}

it.each([
	"CHUNKED_TEXT",
	"FMP4",
	"CMAF",
])("publishes DVB TTML as %s IMSC without styling", (packaging) => {
	const p = ttmlPlan(packaging);
	const fragmented = packaging !== "CHUNKED_TEXT";
	expect(
		validateLiveChannel(p).filter((issue) => issue.level === "error"),
	).toEqual([]);
	const ops = compileLiveChannel(p);
	expect(ops.find((op) => op.step === "dvb:jpn:codec")).toMatchObject({
		kind: "CREATE_CODEC_IMSC",
		payload: { styling: { mode: "DROP_STYLING" } },
	});
	expect(
		ops.find((op) => op.step === "manifest:dash:dvb:jpn:rep"),
	).toMatchObject({
		kind: `CREATE_DASH_REPRESENTATION_${packaging}`,
		refs: { muxingId: "dvb:jpn:muxing" },
		payload: { type: "TEMPLATE", segmentPath: "subtitles/jpn" },
	});
	expect(ops.some((op) => op.kind === "CREATE_HLS_SUBTITLES_MEDIA")).toBe(
		fragmented,
	);
	for (const op of ops.filter((op) => op.kind === "CREATE_HLS_STREAM_INFO"))
		expect(op.payload.subtitles).toBe(fragmented ? "subtitles" : undefined);
	const expected = compileExpectedLiveArtefacts(p);
	const subtitle = expected.muxings.find((m) => m.muxingKey === "dvb:jpn");
	expect(subtitle?.initSegment).toBe(fragmented ? "init.mp4" : undefined);
	expect(subtitle?.segmentNaming).toBe(
		fragmented ? "segment_%number%.m4s" : "segment_%number%.ttml",
	);
	expect(subtitle?.muxingKind).toBe(packaging === "CMAF" ? "CMAF" : undefined);
	for (const manifest of p.liveManifests) {
		const visible = manifest.kind === "DASH" || fragmented;
		expect(
			liveManifestSegmentLists(p, manifest).some(
				(list) => list.muxingKey === "dvb:jpn",
			),
		).toBe(visible);
		expect(
			expected.manifests
				.find((m) => m.kind === manifest.kind)
				?.muxingKeys.includes("dvb:jpn"),
		).toBe(visible);
	}
});

it("rejects unsupported DVB input, delivery and styling without changing OCR defaults", () => {
	const text = ttmlPlan("CHUNKED_TEXT");
	text.liveManifests = text.liveManifests.filter((m) => m.kind === "HLS");
	const bitmap = plan([{ ...track, packaging: "CMAF" }]);
	for (const [invalid, field] of [
		[text, "packaging"],
		[bitmap, "inputFormat"],
	] as const) {
		expect(validateLiveChannel(invalid)).toContainEqual(
			expect.objectContaining({
				path: `dvbSubtitles[0].${field}`,
				level: "error",
			}),
		);
		expect(() => compileLiveChannel(invalid)).toThrow();
	}
	for (const packaging of ["CMAF", "FMP4"]) {
		const p = ttmlPlan(packaging);
		p.liveManifests = p.liveManifests.filter((m) => m.kind === "HLS");
		expect(validateLiveChannel(p).filter((i) => i.level === "error")).toEqual(
			[],
		);
	}
	expect(
		liveChannelPlanSchema.safeParse({
			...base,
			dvbSubtitles: [{ ...ttml, styling: { mode: "PASSTHROUGH" } }],
		}).success,
	).toBe(false);
	expect(
		compileLiveChannel(plan()).find((op) => op.step === "dvb:jpn:codec")?.kind,
	).toBe("CREATE_CODEC_WEBVTT");
});

it("guards the Live encoder boundary for TTML at validation and replay", () => {
	const old = ttmlPlan("FMP4", "2.294.9");
	expect(validateLiveChannel(old)).toContainEqual(
		expect.objectContaining({
			path: "bitmovin.encoderVersion",
			level: "error",
		}),
	);
	expect(() => compileLiveChannel(old)).toThrow(/2\.295\.0/);
	const unresolved = ttmlPlan("CMAF", "BETA");
	expect(validateLiveChannel(unresolved)).toContainEqual(
		expect.objectContaining({
			path: "bitmovin.encoderVersion",
			level: "warning",
		}),
	);
	expect(() => compileLiveChannel(unresolved)).not.toThrow();
});

it("routes the live input through the selected DVB service and a WebVTT codec on both manifests", () => {
	const p = plan();
	expect(validateLiveChannel(p).filter((x) => x.level === "error")).toEqual([]);
	const ops = compileLiveChannel(p);
	expect(
		ops.find((o) => o.kind === "CREATE_DVB_SUBTITLE_INPUT_STREAM"),
	).toMatchObject({
		payload: {
			inputPath: "/",
			position: 2,
			selectionMode: "POSITION_ABSOLUTE",
		},
		refs: { encodingId: "encoding", inputId: "live-input:main" },
	});
	expect(ops.find((o) => o.step === "dvb:jpn:stream")).toMatchObject({
		kind: "CREATE_STREAM",
		refs: { codecConfigId: "dvb:jpn:codec", inputStreamId: "dvb:jpn:input" },
	});
	expect(ops.find((o) => o.step === "dvb:jpn:muxing")).toMatchObject({
		kind: "CREATE_MUXING_CHUNKED_TEXT",
		refs: { outputId: "output:origin", streamId: "dvb:jpn:stream" },
	});
	expect(
		ops.find((o) => o.kind === "CREATE_HLS_SUBTITLES_MEDIA"),
	).toMatchObject({
		payload: { language: "ja", name: "日本語", groupId: "subtitles" },
		refs: { streamId: "dvb:jpn:stream", muxingId: "dvb:jpn:muxing" },
	});
	expect(
		ops
			.filter((o) => o.kind === "CREATE_HLS_STREAM_INFO")
			.every((o) => o.payload.subtitles === "subtitles"),
	).toBe(true);
	expect(
		ops.find((o) => o.kind === "CREATE_DASH_REPRESENTATION_CHUNKED_TEXT"),
	).toMatchObject({ refs: { muxingId: "dvb:jpn:muxing" } });
	const expected = compileExpectedLiveArtefacts(p);
	expect(
		expected.manifests.find((m) => m.kind === "HLS")?.mediaPlaylists,
	).toContain("subtitles_jpn.m3u8");
	const rerun = rebaseLivePlanForRun(p, {
		seq: 2,
		runId: "12345678-1234-1234-1234-123456789abc",
	});
	expect(rerun.plan.dvbSubtitles?.[0]?.destination.path).toContain(
		"runs/2-12345678",
	);
});
it("uses a separate fMP4 subtitle representation while keeping HLS segmented WebVTT language tracks", () => {
	const p = plan([
		track,
		{
			...track,
			key: "en",
			position: 3,
			language: "en",
			label: "English",
			packaging: "FMP4",
			destination: {
				outputKey: "origin",
				path: "output/live-srt-listener/subtitles/en",
			},
		},
	]);
	expect(validateLiveChannel(p).filter((x) => x.level === "error")).toEqual([]);
	const ops = compileLiveChannel(p);
	expect(ops.find((o) => o.step === "dvb:en:muxing")).toMatchObject({
		kind: "CREATE_MUXING_FMP4",
		payload: { initSegmentName: "init.mp4" },
	});
	expect(
		ops.find(
			(o) =>
				o.kind === "CREATE_DASH_REPRESENTATION_FMP4" &&
				o.refs.muxingId === "dvb:en:muxing",
		),
	).toBeDefined();
	expect(
		ops.filter((o) => o.kind === "CREATE_HLS_SUBTITLES_MEDIA"),
	).toHaveLength(1);
});
it("refuses nonabsolute selectors, mismatched source positions, output collisions and unreachable packaging", () => {
	expect(
		liveChannelPlanSchema.safeParse({
			...base,
			dvbSubtitles: [{ ...track, selectionMode: "AUTO" }],
		}).success,
	).toBe(false);
	expect(
		liveChannelPlanSchema.safeParse({
			...base,
			dvbSubtitles: [{ ...track, position: -1 }],
		}).success,
	).toBe(false);
	const errors = (p: ReturnType<typeof plan>) =>
		validateLiveChannel(p)
			.filter((i) => i.level === "error")
			.map((i) => i.path);
	expect(errors(plan([{ ...track, position: 0 }]))).toContain(
		"dvbSubtitles[0].position",
	);
	expect(errors(plan([track, { ...track, key: "en", position: 3 }]))).toContain(
		"dvbSubtitles[1].destination",
	);
	const p = plan([{ ...track, packaging: "FMP4" }]);
	p.liveManifests = p.liveManifests.filter((m) => m.kind === "HLS");
	expect(errors(p)).toContain("dvbSubtitles[0].packaging");
});

it.each([
	undefined,
	"POSITION_ABSOLUTE",
] as const)("checks absolute subtitle collisions for %s audio selection and excludes relative ordinals", (selectionMode) => {
	const p = plan([{ ...track, position: 1 }]);
	const audio = p.ingest.find(({ key }) => key === "audio");
	if (!audio) throw new Error("Missing audio fixture");
	audio.selectionMode = selectionMode;
	expect(validateLiveChannel(p).map((issue) => issue.path)).toContain(
		"dvbSubtitles[0].position",
	);
	audio.selectionMode = "AUDIO_RELATIVE";
	expect(validateLiveChannel(p).map((issue) => issue.path)).not.toContain(
		"dvbSubtitles[0].position",
	);
});

it("detects cross-folder subtitle template collisions with both manifests and nested video segments", () => {
	const p = plan();
	const hls = p.liveManifests.find((m) => m.kind === "HLS");
	if (!hls) throw Error("missing HLS");
	hls.destination.path = track.destination.path;
	hls.manifestName = "segment_14.vtt";
	expect(validateLiveChannel(p)).toContainEqual(
		expect.objectContaining({
			code: "LIVE_OUTPUT_NAMESPACE_COLLISION",
			level: "error",
		}),
	);
	hls.manifestName = "master.m3u8";
	const mux = p.muxings[0];
	if (mux?.kind !== "FMP4" || !mux.destination)
		throw Error("missing AV fixture");
	mux.destination.path = track.destination.path
		.split("/")
		.slice(0, -1)
		.join("/");
	mux.segmentNaming = "jpn/segment_%number%.vtt";
	expect(validateLiveChannel(p)).toContainEqual(
		expect.objectContaining({
			code: "LIVE_DRM_OUTPUT_COLLISION",
			level: "error",
		}),
	);
});

it("requires distinct names within the HLS subtitle group, including existing external subtitle tracks", () => {
	const p = plan(),
		hls = p.liveManifests.find((m) => m.kind === "HLS");
	if (!hls) throw Error("missing HLS");
	hls.detailed = {
		additionalMedia: [
			{
				type: "VTT",
				groupId: "accessibility",
				name: track.label,
				language: "ja",
				uri: "external.m3u8",
				vttUrl: "https://example.invalid/subs.vtt",
			},
		],
	};
	expect(validateLiveChannel(p)).toContainEqual(
		expect.objectContaining({ path: "dvbSubtitles[0].label", level: "error" }),
	);
});

it.each([
	"AUTO",
	"HD",
	"CUSTOM",
] as const)("resolves the same tier with DVB OCR and saved option %s", (choice) => {
	const p = plan();
	for (const r of p.renditions)
		if (r.codec === "H264") {
			r.width = r.height === 720 ? 1280 : 640;
			r.rate = 30;
		}
	p.start.encodingOption = choice;
	expect(resolveLiveEncodingOption(p)).toEqual(
		resolveLiveEncodingOption({ ...p, dvbSubtitles: undefined }),
	);
	expect(
		compileLiveChannel(p).find((op) => op.kind === "START_LIVE_ENCODING")
			?.payload.encodingOption,
	).toBe("HD");
});

it("binds each Zixi DVB burn-in before muxing and reuses the source for multiple renditions", () => {
	const plan = liveChannelPlanSchema.parse({
		...zixi,
		renditions: [
			...zixi.renditions,
			{
				...zixi.renditions.find((r) => r.codec === "H264"),
				key: "other-video",
				bitrate: 1_000_000,
				height: 360,
				name: "Low",
			},
		],
		dvbBurnIns: [
			{ renditionKey: "v720", position: 2 },
			{ renditionKey: "other-video", position: 2 },
		],
	});
	expect(
		validateLiveChannel(plan).filter(({ level }) => level === "error"),
	).toEqual([]);
	const operations = compileLiveChannel(plan);
	expect(
		operations.filter(({ kind }) => kind === "CREATE_INGEST_INPUT_STREAM"),
	).toMatchObject([
		{
			step: "ingest:dvb-burn-in-2",
			payload: {
				inputPath: "/",
				position: 2,
				selectionMode: "POSITION_ABSOLUTE",
			},
			refs: { encodingId: "encoding", inputId: "live-input:main" },
		},
	]);
	for (const renditionKey of ["v720", "other-video"]) {
		const attach = operations.findIndex(
			(op) => op.step === `dvb-burn-in:${renditionKey}`,
		);
		expect(attach).toBeGreaterThan(
			operations.findIndex((op) => op.step === `stream:${renditionKey}`),
		);
		expect(operations[attach]).toMatchObject({
			kind: "CREATE_ENCODING_SUPPLEMENT",
			refs: {
				encodingId: "encoding",
				inputStreamId: "ingest:dvb-burn-in-2",
				streamId: `stream:${renditionKey}`,
			},
		});
	}
	expect(
		operations.findIndex((op) => op.step === "dvb-burn-in:v720"),
	).toBeLessThan(operations.findIndex((op) => op.step === "muxing:v720"));
	expect(
		operations.some(({ kind }) => kind === "CREATE_DVB_SUBTITLE_INPUT_STREAM"),
	).toBe(false);
});

it("refuses Live DVB burn-in on other inputs, on audio and on conflicting positions", () => {
	for (const [liveInput, tracks] of [
		[base.liveInput, [{ renditionKey: "v720", position: 2 }]],
		[zixi.liveInput, [{ renditionKey: "a128", position: 2 }]],
		[zixi.liveInput, [{ renditionKey: "v720", position: 1 }]],
		[
			zixi.liveInput,
			[
				{ renditionKey: "v720", position: 2 },
				{ renditionKey: "v720", position: 3 },
			],
		],
	] as const) {
		const plan = liveChannelPlanSchema.parse({
			...zixi,
			liveInput,
			dvbBurnIns: tracks,
		});
		expect(validateLiveChannel(plan)).toContainEqual(
			expect.objectContaining({
				code: "LIVE_DVB_BURN_IN_INVALID",
				level: "error",
			}),
		);
		expect(() => compileLiveChannel(plan)).toThrow(
			/DVB subtitle burn-in|Choose/,
		);
	}
});
