import {
	compileLiveChannel,
	compileLiveRunStepLog,
	effectiveLivePlanForRun,
	liveChannelPlanSchema,
} from "@bitovp/core";
import fc from "fast-check";
import { expect, it } from "vitest";
import { relaySourcePrefix } from "@/lib/live-delivery";
import { liveOutputName } from "@/lib/output-path";
import { buildLiveChannelPlan } from "./build-live-plan";
import {
	withEvaluationFolder,
	withEvaluationStorage,
} from "./evaluation-output";
import {
	isStorageLivePreset,
	STORAGE_LIVE_PRESETS,
} from "./evaluation-presets";
import { evaluateLiveWizardState } from "./live-plan-preview";
import { tryImportLiveChannelIntoWizard } from "./live-plan-to-wizard";
import {
	hasRelayLayout,
	LIVE_PRESETS,
	type LivePreset,
	newLiveState,
	relayLayoutSupported,
	relayPrefixState,
	validRelayBucket,
	validRelayPrefix,
} from "./live-presets";

const prefix = fc
	.array(fc.hexaString({ minLength: 1, maxLength: 20 }), {
		minLength: 1,
		maxLength: 6,
	})
	.map((path) => path.join("/"));
function channel(preset: LivePreset | undefined) {
	const state = newLiveState(preset, "live/sample");
	expect(state.output.credentialId).toBe("");
	expect(state.accountId).toBe("");
	expect(state.start.streamKey).toBe("");
	state.accountId = "00000000-0000-4000-8000-000000000001";
	state.output.credentialId = "00000000-0000-4000-8000-000000000002";
	state.output.bucket = "sample-bucket";
	if (state.inputKind === "RTMP" || state.inputKind === "SRT")
		state.start.streamKey = "demo";
	return state;
}

it.each([
	undefined,
	...LIVE_PRESETS,
])("preserves compiled %s delivery through edits and copy", (preset) => {
	fc.assert(
		fc.property(
			prefix,
			fc.integer({ min: 500_000, max: 3_000_000 }),
			fc.constantFrom(960, 900, 864),
			fc.constantFrom(96000, 160000, 192000),
			fc.integer({ min: 20, max: 70 }),
			(folder, bitrate, height, audioRate, windowSegments) => {
				const base = channel(preset);
				let state =
					preset === "mediapackage-v1" ? relayPrefixState(base, folder) : base;
				state.name = `配信 ${folder}`;
				if (isStorageLivePreset(preset)) {
					state = withEvaluationFolder(state, folder);
					expect(state.output.basePath).toBe(
						[folder, liveOutputName(state.name)].join("/"),
					);
					// Ladder edits first freeze the original keys, including the recording references.
					const high = state.videos[0],
						audio = state.audios[0];
					if (!high || !audio) throw new Error("Preset is missing a track");
					high.extras = { ...high.extras, key: "v1080" };
					high.height = height;

					audio.extras = { key: `a${audio.bitrate / 1000}` };
					audio.bitrate = audioRate;
					state.manifests.hls.timeshift = windowSegments * state.segmentLength;
					state.manifests.dash.timeshift = windowSegments * state.segmentLength;
					if (preset === "live-archive-mp4")
						expect(state.archive?.muxing.destination.path).toBe(
							[state.output.basePath, "archive"].join("/"),
						);
					else expect(state.archive).toBeUndefined();
				}
				for (const row of state.videos)
					row.bitrate = bitrate + (row.height ?? 0);
				const evaluated = evaluateLiveWizardState(state);
				if (!evaluated.ok) throw new Error(evaluated.zodMessage);
				expect(
					evaluated.issues.filter((issue) => issue.level === "error"),
				).toEqual([]);
				const copied = tryImportLiveChannelIntoWizard(evaluated.plan);
				if (!copied.ok) throw new Error(copied.reasonKey);
				const plan = liveChannelPlanSchema.parse(
					buildLiveChannelPlan(copied.state),
				);
				expect(plan).toEqual(evaluated.plan);
				expect(compileLiveChannel(plan)).toEqual(evaluated.ops);
				if (preset === "mediapackage-v1") {
					expect(relayLayoutSupported(copied.state)).toBe(true);
					expect(plan.muxings[0]?.destination?.path).toBe(`${folder}/`);
					expect(plan.liveManifests[0]?.destination.path).toBe(folder);
					expect(plan.muxings[0]?.destination?.acl).not.toBe("PUBLIC_READ");
				}
				if (preset === "cmaf-abr")
					expect(
						plan.muxings.every((row) => row.destination?.path === "/"),
					).toBe(true);
			},
		),
		{ numRuns: 32, seed: 20261215 },
	);
});

it("moves the v1 master and TS segments together to an isolated run prefix", () => {
	fc.assert(
		fc.property(
			prefix,
			fc.uuid(),
			fc.integer({ min: 2, max: 100_000 }),
			(folder, runId, seq) => {
				const state = relayPrefixState(channel("mediapackage-v1"), folder);
				const input = liveChannelPlanSchema.parse(buildLiveChannelPlan(state));
				const { entries, outputPrefix } = compileLiveRunStepLog(input, {
					seq,
					runId,
				});
				const plan = effectiveLivePlanForRun(input, {
					seq,
					id: runId,
					outputPrefix,
				});
				if (!plan) throw new Error("Unable to restore v1 run paths");
				expect(relaySourcePrefix(input)).toBe(folder);
				expect(relaySourcePrefix(input, { seq, id: runId, outputPrefix })).toBe(
					outputPrefix,
				);
				expect(
					relaySourcePrefix(input, {
						seq,
						id: runId,
						outputPrefix: "mismatch",
					}),
				).toBeNull();
				expect(
					entries.find((entry) => entry.kind === "CREATE_MUXING_TS")?.payload
						.outputPath,
				).toBe(outputPrefix);
				expect(
					entries.find((entry) => entry.kind === "CREATE_MANIFEST_HLS")?.payload
						.outputPath,
				).toBe(outputPrefix);
				expect(outputPrefix).toBe(`${folder}/runs/${seq}-${runId.slice(0, 8)}`);
				expect(validRelayPrefix(outputPrefix)).toBe(true);
				expect(plan.liveManifests[0]?.destination.path).toBe(outputPrefix);
				expect(plan.muxings[0]?.destination?.path).toBe(outputPrefix);
				expect(
					compileLiveChannel(plan).find(
						(op) => op.kind === "CREATE_HLS_STREAM_INFO",
					)?.payload.segmentPath,
				).toBe("");
			},
		),
		{ numRuns: 64, seed: 20261215 },
	);
});

it("accepts only bounded relative prefixes with safe path components", () => {
	fc.assert(
		fc.property(
			prefix,
			fc.constantFrom(".", "..", "", "_x", "-x", "a b", "a?b", "a\\b", "a%b"),
			(base, part) => {
				expect(validRelayPrefix(base)).toBe(true);
				expect(validRelayPrefix(`${base}/${part}`)).toBe(false);
			},
		),
		{ seed: 20261215 },
	);
	expect(validRelayPrefix("x".repeat(775))).toBe(true);
	expect(validRelayPrefix("x".repeat(776))).toBe(false);
});

it("keeps every dedicated v2 track on the origin root when airing again", () => {
	const input = liveChannelPlanSchema.parse(
		buildLiveChannelPlan(channel("cmaf-abr")),
	);
	fc.assert(
		fc.property(
			fc.uuid(),
			fc.integer({ min: 2, max: 100_000 }),
			(runId, seq) => {
				const { entries, outputPrefix } = compileLiveRunStepLog(input, {
					seq,
					runId,
				});
				expect(outputPrefix).toBe("");
				expect(
					entries
						.filter((entry) => entry.kind === "CREATE_MUXING_CMAF")
						.map((entry) => entry.payload.outputPath),
				).toEqual(["/", "/", "/"]);
				expect(
					effectiveLivePlanForRun(input, { seq, id: runId, outputPrefix }),
				).toEqual(input);
			},
		),
		{ numRuns: 48, seed: 20261215 },
	);
});

it("accepts relay source bucket names only within the endpoint contract", () => {
	expect(validRelayBucket("relay.us-west-1")).toBe(true);
	expect(validRelayBucket("a".repeat(63))).toBe(true);
	for (const bucket of [
		"ab",
		"-live",
		"relay-",
		"relay/dir",
		"Bad_Name",
		"a".repeat(64),
	]) {
		expect(validRelayBucket(bucket)).toBe(false);
	}
});

it("sends an explicit short v1 window to the encoder and preserves its effective segment count on copy", () => {
	const state = channel("mediapackage-v1");
	const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(state));
	expect(
		compileLiveChannel(plan).find((op) => op.kind === "START_LIVE_ENCODING")
			?.payload,
	).toMatchObject({
		hlsManifests: { hls: { timeshift: 60, liveEdgeOffset: 6 } },
	});
	fc.assert(
		fc.property(
			fc.integer({ min: 1, max: 120 }),
			fc.boolean(),
			(ticks, override) => {
				const video = state.videos[0];
				if (!video?.muxing) throw new Error("Missing TS muxing");
				state.segmentLength = override ? 6 : ticks / 10;
				video.muxing.segmentLength = override ? ticks / 10 : undefined;
				state.manifests.hls.timeshift = (ticks * 256) / 10;
				expect(relayLayoutSupported(state)).toBe(true);
				const raw = liveChannelPlanSchema.parse(buildLiveChannelPlan(state));
				const restored = tryImportLiveChannelIntoWizard(raw);
				if (!restored.ok) throw new Error(restored.reasonKey);
				expect(relayLayoutSupported(restored.state)).toBe(true);
				expect(
					liveChannelPlanSchema.parse(buildLiveChannelPlan(restored.state)),
				).toEqual(raw);
				state.manifests.hls.timeshift = (ticks * 257) / 10;
				expect(relayLayoutSupported(state)).toBe(false);
				restored.state.manifests.hls.timeshift = (ticks * 257) / 10;
				expect(relayLayoutSupported(restored.state)).toBe(false);
			},
		),
		{ seed: 315, numRuns: 64 },
	);
	for (const timeshift of [
		undefined,
		Number.NaN,
		0,
		-1,
		Number.POSITIVE_INFINITY,
	]) {
		state.manifests.hls.timeshift = timeshift;
		expect(relayLayoutSupported(state)).toBe(false);
	}
});

it("accepts a restored private v1 destination and moves it with the relay prefix", () => {
	const state = channel("mediapackage-v1");
	const hls = state.manifests.hls;
	hls.destination = { outputKey: "origin", path: "live/other" };
	expect(relayLayoutSupported(state)).toBe(false);
	hls.destination.path = state.output.basePath;
	expect(relayLayoutSupported(state)).toBe(true);
	hls.destination.outputKey = "mirror";
	expect(relayLayoutSupported(state)).toBe(false);
	hls.destination.outputKey = "origin";
	hls.destination.acl = "PUBLIC_READ";
	expect(relayLayoutSupported(state)).toBe(false);
	hls.destination.acl = "PRIVATE";
	const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(state));
	const copy = tryImportLiveChannelIntoWizard(plan);
	if (!copy.ok) throw new Error(copy.reasonKey);
	expect(relayLayoutSupported(copy.state)).toBe(true);
	const moved = relayPrefixState(copy.state, "live/moved");
	expect(relayLayoutSupported(moved)).toBe(true);
	const rebuilt = buildLiveChannelPlan(moved);
	expect(rebuilt.liveManifests[0]?.destination).toEqual({
		outputKey: "origin",
		path: "live/moved",
		acl: "PRIVATE",
	});
	expect(rebuilt.muxings[0]?.destination?.path).toBe("live/moved/");
});

it("configures the ad DVR preset for playlist and segment signalling, independently of ESAM", () => {
	const state = channel("scte35-ad-dvr");
	const result = evaluateLiveWizardState(state);
	if (!result.ok) throw new Error(result.zodMessage);
	expect(result.plan.liveInput.kind).toBe("REDUNDANT_RTMP");
	const start = result.ops.find(
		(op) => op.kind === "START_LIVE_ENCODING",
	)?.payload;
	expect(start).toMatchObject({
		hlsManifests: {
			hls: {
				timeshift: 300,
				insertProgramDateTime: true,
				adMarkerSettings: { enabledMarkerTypes: ["EXT_X_DATERANGE"] },
			},
		},
		dashManifests: {
			dash: {
				timeshift: 300,
				adMarkerSettings: {
					periodOption: "SINGLE_PERIOD",
					eventStreamSignalling: "XML_BIN",
				},
			},
		},
	});
	expect(start).not.toHaveProperty("esamSettings");
	expect(start).not.toHaveProperty("adInsertionSettings");
	const muxings = result.ops.filter((op) => op.kind === "CREATE_MUXING_FMP4");
	expect(muxings).toHaveLength(state.videos.length + state.audios.length);
	for (const op of muxings) expect(op.payload.signalScte35AsEmsg).toBe(true);
});

it.each([
	["cmaf-abr-30fps", "LIVE_CMAF_SCTE35_UNSUPPORTED"],
	["moq", "LIVE_MOQ_ADS_UNSUPPORTED"],
] as const)("blocks SCTE-35 playlist markers on %s before offering operations", (preset, code) => {
	const state = channel(preset);
	const baseline = evaluateLiveWizardState(state);
	if (!baseline.ok) throw new Error(baseline.zodMessage);
	expect(baseline.ops.length).toBeGreaterThan(0);
	state.scte35AdMarkers = true;
	const result = evaluateLiveWizardState(state);
	if (!result.ok) throw new Error(result.zodMessage);
	expect(result.issues).toContainEqual(
		expect.objectContaining({ code, level: "error" }),
	);
	expect(result.ops).toEqual([]);
});

it("keeps valid TS transport settings and blocks incompatible v1 playlist tags and media paths", () => {
	const state = channel("mediapackage-v1");
	const video = state.videos[0];
	if (!video?.muxing) throw new Error("Missing TS muxing");
	const hls = state.manifests.hls;
	video.muxing.tsConfiguration = { programNumber: 1, pmtPid: 100 };
	expect(relayLayoutSupported(state)).toBe(true);
	state.scte35AdMarkers = true;
	expect(relayLayoutSupported(state)).toBe(false);
	state.scte35AdMarkers = false;
	expect(relayLayoutSupported(state)).toBe(true);
	video.muxing.segmentNamingTemplate = "other-%number%.ts";
	expect(relayLayoutSupported(state)).toBe(false);
	delete video.muxing.segmentNamingTemplate;
	video.muxing.path = "live/something-else";
	expect(relayLayoutSupported(state)).toBe(false);
	video.muxing.path = "live/sample/";
	video.container = "FMP4";
	expect(relayLayoutSupported(state)).toBe(false);
	video.container = "TS";
	hls.closedCaptions = "custom";
	expect(relayLayoutSupported(state)).toBe(false);
	hls.closedCaptions = "NONE";
	expect(relayLayoutSupported(state)).toBe(true);
	state.dvbSubtitles = [
		{
			key: "captions",
			position: 2,
			language: "ja",
			label: "Japanese",
			packaging: "CHUNKED_TEXT",
		},
	];
	expect(relayLayoutSupported(state)).toBe(false);
	state.dvbSubtitles = [];
	hls.detailed = {
		additionalMedia: [
			{
				type: "CLOSED_CAPTIONS",
				muxingKey: "v720",
				groupId: "cc",
				name: "cc",
				instreamId: "CC1",
			},
		],
	};
	expect(relayLayoutSupported(state)).toBe(false);
});

it("shows the primary HLS path when a v1 plan also writes to a storage mirror", () => {
	const state = channel("mediapackage-v1");
	state.mirror = {
		...state.output,
		kind: "S3",
		bucket: "archive",
		credentialId: "11111111-2222-4333-8444-555555555555",
	};
	const input = liveChannelPlanSchema.parse(buildLiveChannelPlan(state));
	expect(input.outputs).toHaveLength(2);
	const runId = "21abcd12-1234-4567-8000-123456789012";
	const { outputPrefix } = compileLiveRunStepLog(input, { seq: 2, runId });
	expect(relaySourcePrefix(input, { id: runId, seq: 2, outputPrefix })).toBe(
		"live/sample/runs/2-21abcd12",
	);
});

it("recognizes the channel layout even when the segment path has no trailing slash", () => {
	const state = channel("mediapackage-v1");
	if (!state.videos[0]?.muxing) throw new Error("Missing video muxing");
	state.videos[0].muxing.path = state.output.basePath;
	expect(hasRelayLayout(state)).toBe(true);
});

it.each([
	"events/video/news",
	"events/audio/news",
	"video/720p",
	"events/video/720p",
])("keeps the complete v1 source when duplicating a slashless %s", (folder) => {
	const state = relayPrefixState(channel("mediapackage-v1"), folder);
	if (!state.videos[0]?.muxing) throw new Error("Missing video muxing");
	state.videos[0].muxing.path = folder;
	const input = liveChannelPlanSchema.parse(buildLiveChannelPlan(state));
	expect(relaySourcePrefix(input)).toBe(folder);
	const copy = tryImportLiveChannelIntoWizard(input);
	if (!copy.ok) throw new Error(copy.reasonKey);
	expect(copy.state.output.basePath).toBe(folder);
	expect(hasRelayLayout(copy.state)).toBe(true);
	const moved = relayPrefixState(copy.state, "events/replay");
	expect(
		relaySourcePrefix(liveChannelPlanSchema.parse(buildLiveChannelPlan(moved))),
	).toBe("events/replay");
});

it.each(
	STORAGE_LIVE_PRESETS,
)("defaults only fresh %s AWS storage to PRIVATE after direct or browser selection", (preset) => {
	fc.assert(
		fc.property(
			fc.constantFrom(
				"GENERIC_S3",
				"GCS_HMAC",
				"GCS_SERVICE_ACCOUNT",
				"AKAMAI_OBJECT_STORAGE",
				"OCI_OBJECT_STORAGE",
				"AZURE_BLOB",
			),
			fc.boolean(),
			fc.boolean(),
			prefix,
			(provider, pick, isPublic, folder) => {
				let state = channel(preset);
				state.output.publicRead = isPublic;
				const id = state.output.credentialId;
				for (const current of [provider, "AWS_S3", provider]) {
					state = withEvaluationStorage(
						state,
						[{ id, provider: current }],
						id,
						pick && current !== "AZURE_BLOB"
							? { bucket: "events", path: folder }
							: undefined,
					);
					state.output.bucket = "events";
					const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(state));
					const delivery = compileLiveChannel(plan).filter(
						(op) =>
							op.kind.startsWith("CREATE_MUXING_") ||
							op.kind.startsWith("CREATE_MANIFEST_"),
					);
					expect(delivery).toHaveLength(
						plan.muxings.length + plan.liveManifests.length,
					);
					for (const op of delivery) {
						const value = current === "AWS_S3" ? "PRIVATE" : undefined;
						expect(op.payload.acl).toBe(
							op.kind !== "CREATE_MUXING_MP4" && isPublic
								? "PUBLIC_READ"
								: value,
						);
					}
				}
			},
		),
		{ numRuns: 12, seed: 20261219 },
	);
});
