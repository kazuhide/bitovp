import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { test } from "node:test";
import { compileLiveChannel } from "../../../packages/core/src/live/compiler.ts";
import {
	liveManifestElementEstimate,
	liveManifestSegmentLists,
} from "../../../packages/core/src/live/manifest-segment-lists.ts";
import {
	type LiveChannelPlan,
	type LiveManifestPlan,
	liveChannelPlanSchema,
} from "../../../packages/core/src/live/schema.ts";
import { validateLiveChannel } from "../../../packages/core/src/live/validate.ts";
import { compileExpectedLiveArtefacts } from "../../../packages/core/src/verify/expected-live.ts";

const base = liveChannelPlanSchema.parse(
	JSON.parse(
		readFileSync(
			new URL(
				"../../../packages/core/src/live/__fixtures__/live-srt-caller.plan.json",
				import.meta.url,
			),
			"utf8",
		),
	),
);
const [video, audio] = base.renditions;
const [hls] = base.liveManifests;
assert.ok(video?.codec === "H264" && video.bitrate === 3000000);
assert.ok(audio?.codec === "AAC" && audio.bitrate === 128000);
assert.ok(hls?.kind === "HLS");

const directory = "output/live-srt-caller";
const destination = (path: string) => ({ outputKey: "origin", path });
const regularUris = {
	v720: "video_3000000.m3u8",
	a128: "audio_128000.m3u8",
};

type Fixture = {
	label: string;
	plan: LiveChannelPlan;
	hlsUris: Record<string, string>;
	blockedBy?: string;
};
type Segment = { identity: string; muxingKey: string; cadenceMs: number };
type Budget = {
	segmentsPerRendition: number;
	totalElements: number;
	level: "ok" | "warning" | "over";
};
type Expected = {
	key: string;
	ordinary: Segment[];
	subtitles: Segment[];
	additional: Segment[];
	lists: Segment[];
};

function muxing<K extends "FMP4" | "TS" | "CMAF">(
	streamKey: string,
	kind: K,
	segmentLength: number,
	additionalStreamKeys: string[] = [],
) {
	const key = `${streamKey}-${kind.toLowerCase()}`;
	return {
		key,
		kind,
		streamKey,
		segmentLength,
		...(additionalStreamKeys.length > 0 ? { additionalStreamKeys } : {}),
		destination: destination(`${directory}/media/${key}`),
	};
}

function videoMedia(muxingKey: string, uri = "angle.m3u8") {
	return {
		type: "VIDEO" as const,
		groupId: "angle",
		name: "Alternate angle",
		muxingKey,
		uri,
		startSegmentNumber: 0,
		endSegmentNumber: 2,
	};
}

function additionalVideoOnly(): Fixture {
	return {
		label: "authored HLS video outside the implicit selection",
		hlsUris: regularUris,
		plan: liveChannelPlanSchema.parse({
			...base,
			muxings: [...base.muxings, muxing(video.key, "TS", 0.25)],
			liveManifests: [
				{
					...hls,
					videoMuxingKind: "FMP4",
					detailed: {
						streams: { video: "angle" },
						additionalMedia: [videoMedia("v720-ts")],
					},
				},
			],
		}),
	};
}

test("an HLS video media playlist keeps its authored muxing referenced", () => {
	const { plan } = additionalVideoOnly();
	const ops = compileLiveChannel(plan);
	const media = ops.find((op) => op.kind === "CREATE_HLS_VIDEO_MEDIA");
	const variant = ops.find((op) => op.kind === "CREATE_HLS_STREAM_INFO");
	assert.equal(media?.refs.muxingId, "muxing:v720-ts");
	assert.equal(variant?.payload.video, media?.payload.groupId);
	assert.deepEqual(
		validateLiveChannel(plan).filter(({ level }) => level === "error"),
		[],
	);
});

test("an HLS video media group needs a selected video variant to keep its muxing referenced", () => {
	for (const scenario of ["no group", "other group", "no variant"] as const) {
		const { plan } = additionalVideoOnly();
		const [manifest] = plan.liveManifests;
		assert.ok(manifest?.kind === "HLS" && manifest.detailed);
		if (scenario === "no group") delete manifest.detailed.streams;
		if (scenario === "other group") {
			manifest.detailed.streams = { video: "main" };
			manifest.detailed.additionalMedia?.push({
				...videoMedia("v720", "main-angle.m3u8"),
				groupId: "main",
			});
		}
		if (scenario === "no variant")
			plan.muxings = plan.muxings.filter(({ key }) => key !== "v720");

		const ops = compileLiveChannel(plan);
		const media = ops.find(
			({ kind, refs }) =>
				kind === "CREATE_HLS_VIDEO_MEDIA" && refs.muxingId === "muxing:v720-ts",
		);
		assert.equal(media?.payload.groupId, "angle", scenario);
		assert.equal(
			ops.some(
				({ kind, payload }) =>
					kind === "CREATE_HLS_STREAM_INFO" && payload.video === "angle",
			),
			false,
			scenario,
		);
		const muxingIndex = plan.muxings.findIndex(({ key }) => key === "v720-ts");
		assert.ok(
			validateLiveChannel(plan).some(
				({ code, level, path }) =>
					code === "LIVE_MUXING_UNREFERENCED" &&
					level === "error" &&
					path === `muxings[${muxingIndex}]`,
			),
			scenario,
		);
	}
});

const windowsMs = [null, 1000, 8_640_000, 10_800_000, 27_000_000];
function mixedFixture(
	topology: "standard" | "shared-bitrate" | "muxed-audio",
	additional: boolean,
	reverse: boolean,
	window: number,
): Fixture {
	const sharedBitrate = topology === "shared-bitrate";
	const muxedAudio = topology === "muxed-audio";
	const videoKeys = sharedBitrate ? [video.key, "v-copy"] : [video.key];
	const muxings = [
		...videoKeys.flatMap((key) => [
			muxing(key, "FMP4", 0.5),
			muxing(key, "TS", 0.25, muxedAudio ? [audio.key] : []),
			muxing(key, "CMAF", 0.5),
		]),
		muxing(audio.key, "FMP4", 1),
		...(muxedAudio ? [] : [muxing(audio.key, "TS", 1)]),
		muxing(audio.key, "CMAF", 1),
		{
			key: "archive",
			kind: "MP4",
			streamKey: video.key,
			additionalStreamKeys: [audio.key],
			filename: "archive.mp4",
			destination: destination(`${directory}/archive`),
		},
	];
	const manifests = [
		{
			...hls,
			key: "hls-fragmented",
			videoMuxingKind: "FMP4",
			audioMuxingKind: muxedAudio ? "FMP4" : "TS",
			detailed: {
				additionalMedia: [
					...(additional ? [videoMedia("v720-ts")] : []),
					{
						type: "VTT",
						groupId: "subtitles",
						name: "External subtitle file",
						uri: "external.m3u8",
						vttUrl: "https://example.test/subtitles.vtt",
					},
					{
						type: "CLOSED_CAPTIONS",
						groupId: "captions",
						name: "In-band captions",
						muxingKey: "v720-fmp4",
						instreamId: "CC1",
					},
				],
			},
		},
		{
			...hls,
			key: "hls-transport",
			videoMuxingKind: "TS",
			audioMuxingKind: muxedAudio ? "TS" : "FMP4",
		},
		{
			kind: "DASH",
			key: "dash-fragmented",
			videoMuxingKind: "FMP4",
			audioMuxingKind: "CMAF",
			representationType: "TIMELINE",
			detailed: {
				additionalRepresentations: [
					{
						type: "VTT",
						lang: "fr",
						vttUrl: "https://example.test/subtitles.vtt",
					},
				],
			},
		},
		{
			kind: "DASH",
			key: "dash-cmaf",
			videoMuxingKind: "CMAF",
			audioMuxingKind: "FMP4",
			representationType: "TEMPLATE",
		},
	].map((manifest, index) => {
		const ms = windowsMs[(window + index) % windowsMs.length];
		return {
			...manifest,
			// Four namespaces may refer to the same muxing or child filename.
			destination: destination(`${directory}/${manifest.key}`),
			timeshift: ms == null ? undefined : ms / 1000,
		};
	});
	const output = base.outputs[0];
	assert.ok(output?.kind === "S3");
	return {
		label: `${topology} / additional=${additional} / reverse=${reverse} / window=${window}`,
		hlsUris: sharedBitrate
			? { ...regularUris, "v-copy": "video_3000000_1.m3u8" }
			: regularUris,
		plan: liveChannelPlanSchema.parse({
			...base,
			renditions: sharedBitrate
				? [video, audio, { ...video, key: "v-copy", height: 480 }]
				: base.renditions,
			outputs: [
				output,
				{ ...output, key: "mirror", bucket: "sample-mirror-bucket" },
			],
			deliveryMirrors: [{ outputKey: "mirror" }],
			muxings: reverse ? muxings.reverse() : muxings,
			liveManifests: reverse ? manifests.reverse() : manifests,
			dvbSubtitles: [
				{
					key: "ja",
					position: 2,
					label: "Japanese",
					language: "ja",
					packaging: "CHUNKED_TEXT",
					segmentLength: 1,
					inputPath: "/",
					destination: destination(`${directory}/text/ja`),
				},
				{
					key: "en",
					position: 3,
					label: "English",
					language: "en",
					packaging: "FMP4",
					segmentLength: 0.5,
					inputPath: "/",
					destination: destination(`${directory}/text/en`),
				},
			],
		}),
	};
}

function protectedFixture(): Fixture {
	const plan = fragmentedPlan();
	plan.bitmovin.encoderVersion = "2.295.0";
	assert.ok(plan.dvbSubtitles);
	const imscTracks = [
		["de", "FMP4"],
		["it", "CMAF"],
		["es", "CHUNKED_TEXT"],
	] as const;
	for (const [index, [language, packaging]] of imscTracks.entries()) {
		plan.dvbSubtitles.push({
			key: language,
			label: language,
			language,
			position: index + 4,
			inputPath: "/",
			inputFormat: "TTML",
			packaging,
			segmentLength: index + 2,
			destination: destination(`${directory}/text/${language}`),
		});
	}
	plan.drm = plan.muxings.map(({ key }) => ({
		key: `${key}-cenc`,
		kind: "CENC",
		muxingKey: key,
		credentialId: "00000000-0000-4000-8000-000000000006",
		kid: "a".repeat(32),
		encryptionMode: "CBC",
		ivSize: "IV_16_BYTES",
		fairPlay: { iv: "b".repeat(32), uri: "skd://test" },
		destination: destination(`${directory}/protected/${key}`),
	}));
	plan.liveManifests.push(
		...plan.liveManifests.map((manifest) => ({
			...manifest,
			key: `${manifest.key}-protected`,
			drmKind: "CENC" as const,
			destination: destination(`${directory}/${manifest.key}-protected`),
		})),
	);
	return {
		label:
			"clear and protected manifests share muxings with separate DVB eligibility",
		hlsUris: regularUris,
		plan: liveChannelPlanSchema.parse(plan),
	};
}

function fragmentedPlan() {
	const { plan } = mixedFixture("standard", false, false, 2);
	plan.muxings = plan.muxings.filter(({ kind }) => kind === "FMP4");
	plan.liveManifests = plan.liveManifests.filter(
		({ key }) => key === "hls-fragmented" || key === "dash-fragmented",
	);
	for (const manifest of plan.liveManifests) manifest.audioMuxingKind = "FMP4";
	return plan;
}

function unpinnedFixture(): Fixture {
	const plan = fragmentedPlan();
	const overrideUri = "camera.m3u8";
	plan.renditions = [{ ...video, hlsVariantUri: overrideUri }, audio];
	for (const manifest of plan.liveManifests) {
		delete manifest.videoMuxingKind;
		delete manifest.audioMuxingKind;
	}
	return {
		label: "unpinned manifests with an explicit HLS URI",
		hlsUris: { ...regularUris, v720: overrideUri },
		plan: liveChannelPlanSchema.parse(plan),
	};
}

function blockedFixtures(): Fixture[] {
	const absent = additionalVideoOnly().plan;
	const absentHls = absent.liveManifests[0];
	assert.ok(absentHls?.kind === "HLS");
	absentHls.detailed = { additionalMedia: [videoMedia("missing-muxing")] };
	const foreign = fragmentedPlan();
	const dash = foreign.liveManifests.find(
		(manifest) => manifest.kind === "DASH",
	);
	assert.ok(dash);
	const foreignMuxing = muxing(video.key, "TS", 0.5);
	dash.detailed = { representations: [{ muxingKey: "v720-ts" }] };
	const missingRendition = fragmentedPlan();
	const unboundMuxing = muxing("absent-stream", "FMP4", 0.5);
	const duplicate = additionalVideoOnly().plan;
	const duplicateHls = duplicate.liveManifests[0];
	assert.ok(duplicateHls?.kind === "HLS");
	duplicateHls.detailed = {
		additionalMedia: [videoMedia("v720-ts", regularUris.v720)],
	};
	const tied = structuredClone(duplicate);
	const sameCadence = tied.muxings.find(({ key }) => key === "v720-ts");
	const first = tied.muxings.find(({ key }) => key === "v720");
	assert.ok(sameCadence?.kind === "TS" && first?.kind === "FMP4");
	sameCadence.segmentLength = first.segmentLength;
	const captionOnly = additionalVideoOnly().plan;
	const captionHls = captionOnly.liveManifests[0];
	assert.ok(captionHls?.kind === "HLS");
	captionHls.detailed = {
		additionalMedia: [
			{
				type: "CLOSED_CAPTIONS",
				groupId: "captions",
				name: "In-band captions",
				muxingKey: "v720-ts",
				instreamId: "CC1",
			},
		],
	};
	const { plan: empty } = mixedFixture("standard", false, false, 2);
	empty.muxings = empty.muxings.filter(({ kind }) => kind === "MP4");
	delete empty.dvbSubtitles;
	return [
		{
			label: "missing authored muxing",
			plan: absent,
			hlsUris: regularUris,
			blockedBy: "LIVE_MANIFEST_DETAIL_INVALID",
		},
		{
			label: "DASH override points to a foreign TS leg",
			plan: liveChannelPlanSchema.parse({
				...foreign,
				muxings: [...foreign.muxings, foreignMuxing],
			}),
			hlsUris: regularUris,
			blockedBy: "LIVE_MANIFEST_DETAIL_INVALID",
		},
		{
			label: "missing rendition",
			plan: liveChannelPlanSchema.parse({
				...missingRendition,
				muxings: [...missingRendition.muxings, unboundMuxing],
			}),
			hlsUris: regularUris,
			blockedBy: "LIVE_UNRESOLVED_REF",
		},
		{
			label: "duplicate playlist, keep the faster cadence",
			plan: duplicate,
			hlsUris: regularUris,
			blockedBy: "LIVE_MANIFEST_DETAIL_INVALID",
		},
		{
			label: "duplicate playlist at equal cadence, keep the first reference",
			plan: tied,
			hlsUris: regularUris,
			blockedBy: "LIVE_MANIFEST_DETAIL_INVALID",
		},
		{
			label: "caption metadata alone leaves the TS muxing unreferenced",
			plan: captionOnly,
			hlsUris: regularUris,
			blockedBy: "LIVE_MUXING_UNREFERENCED",
		},
		{
			label: "empty selection with a configured DVR window",
			plan: empty,
			hlsUris: regularUris,
			blockedBy: "LIVE_HLS_NO_ENTRIES",
		},
	];
}

/** Project input facts only. The test never resolves a muxing or assigns a budget here. */
function toLean({ plan, hlsUris }: Fixture) {
	return {
		renditions: plan.renditions.map(({ key, codec }) => ({
			key,
			role: codec === "AAC" ? "audio" : "video",
			uri: hlsUris[key],
		})),
		muxings: plan.muxings.map(({ key, streamKey, kind, ...rest }) => ({
			key,
			streamKey,
			kind,
			cadenceMs: "segmentLength" in rest ? ms(rest.segmentLength) : 0,
		})),
		dvb: (plan.dvbSubtitles ?? []).map(
			({ key, inputFormat, packaging, segmentLength }) => ({
				key,
				inputFormat: inputFormat ?? "BITMAP",
				packaging,
				cadenceMs: ms(segmentLength),
			}),
		),
		manifests: plan.liveManifests.map((manifest) => ({
			key: manifest.key,
			protocol: manifest.kind,
			videoPin: manifest.videoMuxingKind ?? null,
			audioPin: manifest.audioMuxingKind ?? null,
			encrypted: manifest.drmKind !== undefined,
			media:
				manifest.kind === "HLS"
					? (manifest.detailed?.additionalMedia ?? []).map((entry) => ({
							kind: entry.type,
							muxingKey: "muxingKey" in entry ? entry.muxingKey : null,
							uri: "uri" in entry ? entry.uri : null,
						}))
					: [],
		})),
	};
}

function ms(seconds: number) {
	const millis = Math.round(seconds * 1000);
	assert.equal(
		millis / 1000,
		seconds,
		"fixture time must be an exact integer number of milliseconds",
	);
	return millis;
}

function observedLists(
	plan: LiveChannelPlan,
	manifest: LiveManifestPlan,
): Segment[] {
	return liveManifestSegmentLists(plan, manifest).map(
		({ identity, muxingKey, segmentLengthSec }) => ({
			identity,
			muxingKey,
			cadenceMs: ms(segmentLengthSec),
		}),
	);
}

function comparableBudget(budget: Budget | undefined): Budget | null {
	if (!budget) return null;
	const { segmentsPerRendition, totalElements, level } = budget;
	return { segmentsPerRendition, totalElements, level };
}

function budgetFor(
	manifest: LiveManifestPlan,
	{ lists }: Expected,
): Budget | null {
	if (manifest.timeshift === undefined || lists.length === 0) return null;
	const window = BigInt(ms(manifest.timeshift));
	const counts = lists.map(({ cadenceMs }) => {
		const cadence = BigInt(cadenceMs);
		return Number((window + cadence - 1n) / cadence);
	});
	const totalElements = counts.reduce((total, count) => total + count, 0);
	return {
		segmentsPerRendition: Math.max(...counts),
		totalElements,
		level:
			totalElements > 54000 ? "over" : totalElements > 43200 ? "warning" : "ok",
	};
}

function assertCompilation(
	plan: LiveChannelPlan,
	expected: Expected[],
	label: string,
) {
	const ops = compileLiveChannel(plan);
	const byStep = new Map(ops.map((op) => [op.step, op]));
	const artefacts = compileExpectedLiveArtefacts(plan);
	const start = ops.find(({ kind }) => kind === "START_LIVE_ENCODING");
	assert.ok(start, label);
	for (const protocol of ["HLS", "DASH"] as const) {
		const ids = plan.liveManifests
			.filter(({ kind }) => kind === protocol)
			.map(({ key }) => `manifest:${key}`);
		assert.deepEqual(
			(protocol === "HLS"
				? start.refs.liveHlsManifestIds
				: start.refs.liveDashManifestIds) ?? [],
			ids,
			label,
		);
	}
	for (const [index, manifest] of plan.liveManifests.entries()) {
		const model = expected[index];
		assert.ok(model, label);
		const at = `${label} / ${model.key}`;
		const hls = manifest.kind === "HLS";
		const manifestRef = `manifest:${model.key}`;
		const children = ops.filter(({ refs }) => refs.manifestId === manifestRef);
		const segments = children.flatMap(({ refs, payload, kind }) => {
			if (
				!(
					kind === "CREATE_HLS_STREAM_INFO" ||
					kind === "CREATE_HLS_AUDIO_MEDIA" ||
					kind === "CREATE_HLS_SUBTITLES_MEDIA" ||
					kind === "CREATE_HLS_VIDEO_MEDIA" ||
					(kind.startsWith("CREATE_DASH_REPRESENTATION_") &&
						kind !== "CREATE_DASH_REPRESENTATION_VTT")
				)
			)
				return [];
			const ref = refs.muxingId;
			assert.ok(typeof ref === "string", at);
			assert.match(ref, /^(?:muxing:[^:]+|dvb:[^:]+:muxing)$/u, at);
			const muxingKey = ref.startsWith("muxing:")
				? ref.slice(7)
				: ref.slice(0, -7);
			const cadence = byStep.get(ref)?.payload.segmentLength;
			assert.ok(typeof cadence === "number", at);
			assert.ok(!hls || typeof payload.uri === "string", at);
			const drm = plan.drm?.find(
				({ muxingKey: key, kind }) =>
					key === muxingKey && kind === manifest.drmKind,
			);
			const route =
				drm?.destination ??
				plan.muxings.find(({ key }) => key === muxingKey)?.destination ??
				plan.dvbSubtitles?.find(({ key }) => `dvb:${key}` === muxingKey)
					?.destination;
			assert.ok(route, at);
			assert.ok(typeof payload.segmentPath === "string", at);
			assert.equal(
				posix
					.normalize(posix.join(manifest.destination.path, payload.segmentPath))
					.replace(/\/$/u, ""),
				route.path.replace(/\/$/u, ""),
				at,
			);
			if (hls) assert.equal(refs.drmId, drm ? `drm:${drm.key}` : undefined, at);
			return [
				{
					identity: hls
						? `playlist:${payload.uri}`
						: `representation:${muxingKey}`,
					muxingKey,
					cadenceMs: ms(cadence),
				},
			];
		});
		assert.deepEqual(
			segments,
			[...model.ordinary, ...model.subtitles, ...model.additional],
			at,
		);
		const configs: unknown = hls
			? start.payload.hlsManifests
			: start.payload.dashManifests;
		assert.ok(
			configs && typeof configs === "object" && model.key in configs,
			at,
		);
		const config: { timeshift?: number } | undefined = (
			configs as Record<string, { timeshift?: number }>
		)[model.key];
		assert.equal(config?.timeshift, manifest.timeshift, at);

		const asset = artefacts.manifests.find(
			({ manifestKey }) => manifestKey === model.key,
		);
		assert.ok(asset, at);
		assert.equal(asset.timeshiftSec, manifest.timeshift, at);
		assert.deepEqual(asset.files, [manifest.manifestName], at);
		assert.deepEqual(
			comparableBudget(asset.elementBudget),
			budgetFor(manifest, model),
			at,
		);
		assert.deepEqual(
			asset.muxingKeys,
			[...model.ordinary, ...model.subtitles].map(({ muxingKey }) => muxingKey),
			at,
		);
		assert.deepEqual(
			asset.mediaPlaylists.toSorted(),
			children
				.flatMap(({ payload }) =>
					hls && typeof payload.uri === "string" ? [payload.uri] : [],
				)
				.sort(),
			at,
		);
		assert.deepEqual(
			asset.hlsAdditionalMedia
				?.filter(({ type }) => type === "VIDEO")
				.map(({ uri, resource }) => [`playlist:${uri}`, resource?.muxingKey]) ??
				[],
			model.additional.map(({ identity, muxingKey }) => [identity, muxingKey]),
			at,
		);
		assert.deepEqual(
			asset.dashDvbSubtitles?.map(({ key }) => `dvb:${key}`) ?? [],
			hls ? [] : model.subtitles.map(({ muxingKey }) => muxingKey),
			at,
		);
		assert.deepEqual(
			asset.dashExternalSubtitles?.map(({ url }) => url) ?? [],
			children
				.filter(({ kind }) => kind === "CREATE_DASH_REPRESENTATION_VTT")
				.map(({ payload }) => payload.vttUrl),
			at,
		);
	}
}

test("Lean DVR selection agrees with the compiler, assets and C8 per manifest", (t) => {
	const fixtures = [
		...(["standard", "shared-bitrate", "muxed-audio"] as const).flatMap(
			(topology) =>
				[false, true].flatMap((additional) =>
					[false, true].flatMap((reverse) =>
						windowsMs.map((_, window) =>
							mixedFixture(topology, additional, reverse, window),
						),
					),
				),
		),
		additionalVideoOnly(),
		protectedFixture(),
		unpinnedFixture(),
		...blockedFixtures(),
	];
	const results = JSON.parse(
		execFileSync(
			"lean",
			["-DwarningAsError=true", "--run", "LiveDvrSelection.lean"],
			{
				cwd: new URL(".", import.meta.url),
				input: `${JSON.stringify(fixtures.map(toLean))}\n`,
				encoding: "utf8",
				maxBuffer: 4 * 1024 * 1024,
				timeout: 30_000,
			},
		),
	) as Expected[][];
	assert.equal(results.length, fixtures.length);
	let manifestChecks = 0;
	let compilerChecks = 0;
	for (const [index, { label, plan, blockedBy }] of fixtures.entries()) {
		const expected = results[index];
		assert.ok(expected, label);
		assert.deepEqual(
			expected.map(({ key }) => key),
			plan.liveManifests.map(({ key }) => key),
			label,
		);
		const issues = validateLiveChannel(plan);
		const blockers = issues.filter(
			({ level, code }) => level === "error" && code !== "C8",
		);
		if (blockedBy) {
			assert.ok(
				blockers.some(({ code }) => code === blockedBy),
				`${label}: ${JSON.stringify(blockers)}`,
			);
		} else {
			assert.deepEqual(blockers, [], label);
			assertCompilation(plan, expected, label);
			compilerChecks += expected.length;
		}
		const c8: { path: string; level: string; totalElements: number }[] = [];
		for (const [mi, manifest] of plan.liveManifests.entries()) {
			const model = expected[mi];
			assert.ok(model, label);
			const at = `${label} / ${model.key}`;
			assert.deepEqual(observedLists(plan, manifest), model.lists, at);
			const budget = budgetFor(manifest, model);
			assert.deepEqual(
				comparableBudget(liveManifestElementEstimate(plan, manifest)),
				budget,
				at,
			);
			if (budget && budget.level !== "ok")
				c8.push({
					path: `liveManifests[${mi}].timeshift`,
					level: budget.level === "warning" ? "warning" : "error",
					totalElements: budget.totalElements,
				});
			manifestChecks++;
		}
		assert.deepEqual(
			issues
				.filter(({ code }) => code === "C8")
				.map(({ path, level, message }) => ({
					path,
					level,
					totalElements: Number(
						/needs ~(\d+) manifest elements/u.exec(message)?.[1],
					),
				})),
			c8,
			label,
		);
	}
	t.diagnostic(
		`${fixtures.length} plans, ${manifestChecks} manifest selection and budget checks, ${compilerChecks} compiler and asset checks`,
	);
});
