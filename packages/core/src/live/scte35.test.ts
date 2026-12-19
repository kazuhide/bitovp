import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { liveStartCurlSnapshot } from "../plan/live-start-curl";
import { initStepLog } from "../plan/steplog";
import { compileExpectedLiveArtefacts } from "../verify/expected-live";
import { compileLiveChannel } from "./compiler";
import { liveChannelPlanSchema } from "./schema";
import { validateLiveChannel } from "./validate";

const credentialId = "00000000-0000-4000-8000-000000000001";
const pull = {
	key: "main",
	kind: "HLS",
	url: "https://feed.example.test/main.m3u8",
};

function fixture(name = "live-rtmp-simple") {
	return liveChannelPlanSchema.parse(
		JSON.parse(
			readFileSync(
				new URL(`./__fixtures__/${name}.plan.json`, import.meta.url),
				"utf8",
			),
		),
	);
}

function compile(input: unknown) {
	const plan = liveChannelPlanSchema.parse(input);
	expect(
		validateLiveChannel(plan, {
			secretEgressAllowedHosts: ["pois.example.test"],
		}).filter((issue) => issue.level === "error"),
	).toEqual([]);
	const ops = compileLiveChannel(plan);
	const start = ops.find((op) => op.kind === "START_LIVE_ENCODING");
	if (!start) throw new Error("Missing Live start");
	return { plan, ops, start };
}

describe("SCTE-35 input and delivery", () => {
	it.each([
		["live-srt-listener", "LISTENER"],
		["live-srt-caller", "CALLER"],
	])("keeps %s track selection on muxed MPEG-TS and signals HLS cues without fMP4 boxes", (name, mode) => {
		const { liveInput, ingest } = fixture(name);
		const types = ["EXT_X_CUE_OUT_IN", "EXT_OATCLS_SCTE35"];
		const { ops, start } = compile({
			...fixture("live-hls-ts-muxed"),
			liveInput,
			ingest,
			adMarkers: {
				scte35: true,
				hlsMarkerTypes: types,
				hlsDisablePreannouncing: false,
			},
		});
		const source = ops.find((op) => op.kind === "CREATE_INPUT_SRT");
		expect(source?.payload).toMatchObject({ mode });
		expect(source?.payload).not.toHaveProperty("adMarkersSource");
		expect(
			ops
				.filter((op) => op.kind === "CREATE_STREAM")
				.map((op) => [
					op.refs.inputId,
					op.payload.inputPath,
					op.payload.position,
				]),
		).toEqual([
			["live-input:main", "/", 0],
			["live-input:main", "/", 0],
			["live-input:main", "/", 1],
		]);
		const muxings = ops.filter((op) => op.kind === "CREATE_MUXING_TS");
		expect(muxings).toHaveLength(2);
		for (const muxing of muxings) {
			expect(muxing.refs.additionalStreamIds).toEqual(["stream:a128"]);
			expect(muxing.payload).not.toHaveProperty("signalScte35AsEmsg");
		}
		expect(start.payload).toHaveProperty("hlsManifests.hls.adMarkerSettings", {
			enabledMarkerTypes: types,
			disablePreannouncing: false,
		});
		expect(start.payload).not.toHaveProperty("dashManifests");
	});

	it.each([
		"MANIFEST",
		"SEGMENTS",
		undefined,
	])("preserves HLS Pull source %s independently of generated output markers", (adMarkersSource) => {
		const base = fixture();
		const { ops, start } = compile({
			...base,
			liveInput: { ...pull, adMarkersSource },
			ingest: base.ingest.map((track) => ({ ...track, inputPath: "/" })),
			adMarkers: {
				scte35: false,
				hlsMarkerTypes: ["EXT_X_SCTE35"],
				dashPeriodOption: "MULTI_PERIOD",
			},
		});
		expect(
			ops.find((op) => op.kind === "CREATE_INPUT_HLS_LIVE")?.payload,
		).toStrictEqual({
			name: "HLS Input",
			url: pull.url,
			...(adMarkersSource && { adMarkersSource }),
		});
		const streams = ops.filter((op) => op.kind === "CREATE_STREAM");
		expect(streams).toHaveLength(4);
		for (const stream of streams)
			expect(stream).toMatchObject({
				refs: { inputId: "live-input:main" },
				payload: { inputPath: "/" },
			});
		expect(start.payload).not.toHaveProperty(
			"hlsManifests.hls.adMarkerSettings",
		);
		expect(start.payload).not.toHaveProperty(
			"dashManifests.dash.adMarkerSettings",
		);
		expect(ops.some((op) => "signalScte35AsEmsg" in op.payload)).toBe(false);
	});

	it("keeps HLS marker ordering, explicit false and DASH settings separate for all marker families", () => {
		const base = fixture();
		fc.assert(
			fc.property(
				fc.record({
					adMarkersSource: fc.constantFrom("MANIFEST", "SEGMENTS"),
					hlsMarkerTypes: fc.uniqueArray(
						fc.constantFrom(
							"EXT_X_CUE_OUT_IN",
							"EXT_OATCLS_SCTE35",
							"EXT_X_SPLICEPOINT_SCTE35",
							"EXT_X_DATERANGE",
							"EXT_X_SCTE35",
						),
						{ minLength: 1, maxLength: 5 },
					),
					hlsDisablePreannouncing: fc.constantFrom(undefined, false, true),
					dashPeriodOption: fc.constantFrom("SINGLE_PERIOD", "MULTI_PERIOD"),
					dashEventStreamSignalling: fc.constantFrom("XML", "XML_BIN"),
				}),
				({ adMarkersSource, ...markers }) => {
					const { ops, start } = compile({
						...base,
						liveInput: { ...pull, adMarkersSource },
						ingest: base.ingest.map((track) => ({ ...track, inputPath: "/" })),
						adMarkers: { scte35: true, ...markers },
						liveManifests: base.liveManifests.map((m) => ({
							...m,
							key: m.kind === "HLS" ? "playlist" : "mpd",
						})),
					});
					expect(
						ops.find((op) => op.kind === "CREATE_INPUT_HLS_LIVE")?.payload
							.adMarkersSource,
					).toBe(adMarkersSource);
					expect(start.refs).toMatchObject({
						liveHlsManifestIds: ["manifest:playlist"],
						liveDashManifestIds: ["manifest:mpd"],
					});
					expect(start.payload).toHaveProperty(
						"hlsManifests.playlist.adMarkerSettings",
						{
							enabledMarkerTypes: markers.hlsMarkerTypes,
							...(markers.hlsDisablePreannouncing !== undefined && {
								disablePreannouncing: markers.hlsDisablePreannouncing,
							}),
						},
					);
					expect(start.payload).toHaveProperty(
						"dashManifests.mpd.adMarkerSettings",
						{
							periodOption: markers.dashPeriodOption,
							eventStreamSignalling: markers.dashEventStreamSignalling,
						},
					);
					expect(
						ops
							.filter((op) => op.payload.signalScte35AsEmsg === true)
							.map((op) => op.kind),
					).toEqual(Array(4).fill("CREATE_MUXING_FMP4"));
				},
			),
			{ seed: 20261220, numRuns: 64 },
		);
	});

	it.each([
		true,
		false,
		undefined,
	])("keeps Live Media Ingest passthrough %s independent of emsg and ID3", (scte35Passthrough) => {
		for (const scte35 of [true, false]) {
			const { ops, start } = compile({
				...fixture(),
				liveManifests: [],
				adMarkers: { scte35 },
				outputs: [
					{
						key: "origin",
						kind: "LIVE_MEDIA_INGEST",
						credentialId,
						scte35Passthrough,
						id3Passthrough: !scte35,
					},
				],
			});
			const output = ops.find(
				(op) => op.kind === "CREATE_OUTPUT_LIVE_MEDIA_INGEST",
			);
			expect(output?.payload).toMatchObject({
				credentialId,
				id3Passthrough: !scte35,
			});
			expect(output?.payload.scte35Passthrough).toBe(scte35Passthrough);
			const muxings = ops.filter((op) => op.kind === "CREATE_MUXING_FMP4");
			expect(muxings).toHaveLength(4);
			for (const op of muxings) {
				expect(op.refs.outputId).toBe("output:origin");
				expect(op.payload.signalScte35AsEmsg).toBe(scte35 ? true : undefined);
			}
			expect(start.refs).toEqual({ encodingId: "encoding" });
			expect(start.payload).not.toHaveProperty("hlsManifests");
			expect(start.payload).not.toHaveProperty("dashManifests");
		}
	});

	it("allows CMAF relay passthrough but refuses generated emsg on each CMAF leg", () => {
		const base = fixture();
		const { plan, ops } = compile({
			...base,
			liveManifests: [],
			outputs: [
				{
					key: "origin",
					kind: "LIVE_MEDIA_INGEST",
					credentialId,
					scte35Passthrough: true,
				},
			],
			muxings: base.muxings.map((muxing) => ({ ...muxing, kind: "CMAF" })),
		});
		expect(
			ops.find((op) => op.kind === "CREATE_OUTPUT_LIVE_MEDIA_INGEST")?.payload
				.scte35Passthrough,
		).toBe(true);
		expect(ops.filter((op) => op.kind === "CREATE_MUXING_CMAF")).toHaveLength(
			4,
		);
		expect(ops.some((op) => "signalScte35AsEmsg" in op.payload)).toBe(false);
		const invalid = liveChannelPlanSchema.parse({
			...plan,
			adMarkers: { scte35: true },
		});
		expect(
			validateLiveChannel(invalid)
				.filter((i) => i.level === "error")
				.map(({ code, path }) => [code, path]),
		).toEqual(
			plan.muxings.map((_, i) => [
				"LIVE_CMAF_SCTE35_UNSUPPORTED",
				`muxings[${i}]`,
			]),
		);
	});

	it("refuses unknown input and marker settings at the schema boundary", () => {
		const base = fixture();
		for (const override of [
			{ liveInput: { ...pull, adMarkersSource: "BOTH" } },
			{
				liveInput: {
					...fixture("live-srt-listener").liveInput,
					adMarkersSource: "SEGMENTS",
				},
			},
			{ adMarkers: { scte35: true, hlsMarkerTypes: [] } },
			{ adMarkers: { scte35: true, hlsMarkerTypes: ["EXT_X_INVALID"] } },
			{ adMarkers: { scte35: true, dashEventStreamSignalling: "JSON" } },
			{ adMarkers: { scte35: true, dashPeriodOption: "AUTO" } },
		])
			expect(
				liveChannelPlanSchema.safeParse({ ...base, ...override }).success,
			).toBe(false);
	});
});

describe("ESAM and Live marker controls", () => {
	it("separates POIS signalling from runtime media points and keeps credential references out of curl", () => {
		const base = fixture();
		const esam = {
			poisEndpoint: "https://pois.example.test/events",
			poisCredentialId: credentialId,
			adAvailOffset: -250,
		};
		const { plan, ops, start } = compile({
			...base,
			start: { ...base.start, esam },
		});
		expect(start.payload.esamSettings).toEqual(esam);
		expect(start.payload).not.toHaveProperty("adInsertionSettings");
		expect(compileExpectedLiveArtefacts(plan).needsPois).toBe(true);
		const entry = initStepLog(ops).find(
			(op) => op.kind === "START_LIVE_ENCODING",
		);
		if (!entry) throw new Error("Missing Live start log");
		expect(
			liveStartCurlSnapshot({
				...entry,
				request: {
					...entry.payload,
					refs: {
						encodingId: credentialId,
						liveHlsManifestIds: ["00000000-0000-4000-8000-000000000002"],
						liveDashManifestIds: ["00000000-0000-4000-8000-000000000003"],
					},
				},
			}),
		).toEqual({ code: "VAULT_FIELDS_OMITTED" });

		const adInsertion = { enableEsamMediaPointInsertion: true };
		const points = compile({ ...base, start: { ...base.start, adInsertion } });
		expect(points.start.payload.adInsertionSettings).toEqual(adInsertion);
		expect(points.start.payload).not.toHaveProperty("esamSettings");
		expect(compileExpectedLiveArtefacts(points.plan).needsPois).toBe(false);
	});

	it("rejects ESAM alone and media point insertion alone on an otherwise valid MoQ relay", () => {
		const { plan } = compile({
			...fixture(),
			outputs: [
				{
					key: "origin",
					kind: "MOQ",
					credentialId,
					trackNamespace: ["stream"],
					draftVersion: "DRAFT_18",
				},
			],
			liveManifests: [],
		});
		for (const setting of [
			{ esam: { poisEndpoint: "https://pois.example.test/events" } },
			{ adInsertion: { enableEsamMediaPointInsertion: true } },
		]) {
			const invalid = liveChannelPlanSchema.parse({
				...plan,
				start: { ...plan.start, ...setting },
			});
			expect(
				validateLiveChannel(invalid)
					.filter((i) => i.level === "error")
					.map(({ code }) => code),
			).toEqual(["LIVE_MOQ_ADS_UNSUPPORTED"]);
		}
	});

	it.each([
		"#EXT-X-CUE-OUT:30",
		"#EXT-OATCLS-SCTE35:AAEC",
		"#EXT-X-SPLICEPOINT-SCTE35:AAEC",
		'#EXT-X-DATERANGE:ID="ad"',
		"#EXT-X-SCTE35:AAEC",
	])("admits the manual tag %s only without automatic markers or ESAM media points", (data) => {
		const base = fixture();
		const manual = {
			...base,
			liveManifests: base.liveManifests.map((manifest) =>
				manifest.kind === "HLS"
					? {
							...manifest,
							detailed: {
								streamCustomTags: [{ positionMode: "TIME", time: 0, data }],
							},
						}
					: manifest,
			),
		};
		const { ops } = compile(manual);
		expect(
			ops.some(
				(op) => op.kind === "CREATE_HLS_CUSTOM_TAG" && op.payload.data === data,
			),
		).toBe(true);
		for (const guard of [
			{ adMarkers: { scte35: true } },
			{
				start: {
					...base.start,
					adInsertion: { enableEsamMediaPointInsertion: true },
				},
			},
		]) {
			const invalid = liveChannelPlanSchema.parse({ ...manual, ...guard });
			expect(validateLiveChannel(invalid)).toContainEqual(
				expect.objectContaining({
					code: "LIVE_MANIFEST_DETAIL_INVALID",
					level: "error",
					path: "liveManifests[0].detailed",
				}),
			);
		}
	});
});
