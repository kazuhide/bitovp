import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compileLiveChannel } from "../../../packages/core/src/live/compiler.ts";
import { manifestElementEstimate } from "../../../packages/core/src/live/dvr.ts";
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

type Case = {
	timeshiftMs: number;
	segmentLengthsMs: number[];
	perList: number[];
	longestList: number;
	total: number;
	level: "ok" | "warning" | "over";
};

type MixedCase = {
	muxedAudio: boolean;
	hls: Case;
	dash: Case;
};

const basePlan = liveChannelPlanSchema.parse(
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
const [hlsFixture] = basePlan.liveManifests;
assert.ok(hlsFixture?.kind === "HLS");
const baseManifest = hlsFixture;
assert.equal(basePlan.muxings.length, 2);

function dvbTrack(
	key: "ja" | "en",
	packaging: "CHUNKED_TEXT" | "FMP4",
	segmentLength: number,
) {
	return {
		key,
		position: key === "ja" ? 2 : 3,
		inputPath: "/",
		language: key,
		label: key === "ja" ? "Japanese" : "English",
		packaging,
		segmentLength,
		destination: {
			outputKey: "origin",
			path: `output/live-srt-caller/text/${key}`,
		},
	};
}

/** The first two lengths select real media muxings. An optional third is DVB. */
function planForCase(fixture: Case) {
	const [video, audio, subtitle] = fixture.segmentLengthsMs;
	assert.ok(video);
	const mediaLengths = audio === undefined ? [video] : [video, audio];
	const muxings = mediaLengths.map((length, index) => {
		const muxing = basePlan.muxings[index];
		assert.ok(muxing);
		return { ...muxing, segmentLength: length / 1000 };
	});
	const manifest = {
		...baseManifest,
		timeshift: fixture.timeshiftMs / 1000,
	};
	return liveChannelPlanSchema.parse({
		...basePlan,
		muxings,
		renditions: basePlan.renditions.filter((row) =>
			muxings.some((muxing) => muxing.streamKey === row.key),
		),
		liveManifests: [manifest],
		dvbSubtitles:
			subtitle === undefined
				? []
				: [dvbTrack("ja", "CHUNKED_TEXT", subtitle / 1000)],
	});
}

function mixedPlan(fixture: MixedCase, reversed: boolean) {
	const [output] = basePlan.outputs;
	assert.ok(output?.kind === "S3");
	const { muxedAudio } = fixture;
	const hlsVideo = muxedAudio ? "v720-ts" : "v720-fmp4";
	const manifestPath = "output/live-srt-caller";
	const muxings = [
		{ key: "v720-fmp4", kind: "FMP4", streamKey: "v720", segmentLength: 0.5 },
		{ key: "a128-cmaf", kind: "CMAF", streamKey: "a128", segmentLength: 1 },
		{
			key: "archive",
			kind: "MP4",
			streamKey: "v720",
			additionalStreamKeys: ["a128"],
			filename: "archive.mp4",
		},
		...(muxedAudio
			? [
					{
						key: "v720-ts",
						kind: "TS",
						streamKey: "v720",
						additionalStreamKeys: ["a128"],
						segmentLength: 0.25,
					},
				]
			: [
					{ key: "a128-ts", kind: "TS", streamKey: "a128", segmentLength: 0.5 },
					{
						key: "v720-cmaf",
						kind: "CMAF",
						streamKey: "v720",
						segmentLength: 2,
					},
				]),
	].map((leg) => ({
		...leg,
		destination: { outputKey: "origin", path: `${manifestPath}/${leg.key}` },
	}));
	const manifests = [
		{
			...baseManifest,
			timeshift: fixture.hls.timeshiftMs / 1000,
			videoMuxingKind: muxedAudio ? "TS" : "FMP4",
			audioMuxingKind: muxedAudio ? "FMP4" : "TS",
			closedCaptions: "captions",
			detailed: {
				additionalMedia: [
					{
						type: "VTT",
						name: "External subtitles",
						groupId: "subtitles",
						uri: "external.m3u8",
						vttUrl: "https://example.test/external.vtt",
					},
					{
						type: "CLOSED_CAPTIONS",
						name: "In-band captions",
						groupId: "captions",
						muxingKey: hlsVideo,
						instreamId: "CC1",
					},
				],
			},
		},
		{
			key: "dash",
			kind: "DASH",
			destination: baseManifest.destination,
			timeshift: fixture.dash.timeshiftMs / 1000,
			videoMuxingKind: muxedAudio ? "FMP4" : "CMAF",
			audioMuxingKind: "CMAF",
			representationType: muxedAudio ? "TIMELINE" : "TEMPLATE",
			detailed: {
				additionalRepresentations: [
					{
						type: "VTT",
						lang: "fr",
						vttUrl: "https://example.test/external.vtt",
					},
				],
			},
		},
	];
	return liveChannelPlanSchema.parse({
		...basePlan,
		outputs: [
			output,
			{ ...output, key: "mirror", bucket: "sample-mirror-bucket" },
		],
		deliveryMirrors: [{ outputKey: "mirror" }],
		muxings: reversed ? muxings.reverse() : muxings,
		liveManifests: reversed ? manifests.reverse() : manifests,
		dvbSubtitles: [
			dvbTrack("ja", "CHUNKED_TEXT", 1),
			dvbTrack("en", "FMP4", 2),
		],
	});
}

function assertManifestBudget(
	plan: LiveChannelPlan,
	manifest: LiveManifestPlan,
	fixture: Case,
	description: string,
) {
	const budget = liveManifestElementEstimate(plan, manifest);
	assert.ok(budget, description);
	assert.equal(budget.segmentsPerRendition, fixture.longestList, description);
	assert.equal(budget.totalElements, fixture.total, description);
	assert.equal(budget.level, fixture.level, description);
	return budget;
}

function assertMixedPlan(fixture: MixedCase, reversed: boolean) {
	const label = `${fixture.muxedAudio ? "muxed" : "separate"} audio, HLS ${fixture.hls.timeshiftMs}ms / DASH ${fixture.dash.timeshiftMs}ms, ${reversed ? "reversed" : "forward"}`;
	const plan = mixedPlan(fixture, reversed);
	const validation = validateLiveChannel(plan);
	assert.deepEqual(
		validation.filter(({ code, level }) => code !== "C8" && level === "error"),
		[],
		label,
	);
	const ops = compileLiveChannel(plan);
	const artefacts = compileExpectedLiveArtefacts(plan);
	const byStep = new Map(ops.map((op) => [op.step, op]));
	assert.equal(byStep.get("muxing:archive")?.kind, "CREATE_MUXING_MP4", label);
	const start = ops.find(({ kind }) => kind === "START_LIVE_ENCODING");
	assert.ok(start, label);
	assert.deepEqual(
		start.payload.hlsManifests,
		{ hls: { timeshift: fixture.hls.timeshiftMs / 1000 } },
		label,
	);
	assert.deepEqual(
		start.payload.dashManifests,
		{ dash: { timeshift: fixture.dash.timeshiftMs / 1000 } },
		label,
	);
	assert.deepEqual(start.refs.liveHlsManifestIds, ["manifest:hls"], label);
	assert.deepEqual(start.refs.liveDashManifestIds, ["manifest:dash"], label);

	const expectedIssues = [];
	for (const [index, manifest] of plan.liveManifests.entries()) {
		const hls = manifest.kind === "HLS";
		const expected = hls ? fixture.hls : fixture.dash;
		const budget = assertManifestBudget(plan, manifest, expected, label);
		if (expected.level !== "ok")
			expectedIssues.push({
				path: `liveManifests[${index}].timeshift`,
				level: expected.level === "over" ? "error" : "warning",
			});
		const artefact = artefacts.manifests.find(
			({ manifestKey }) => manifestKey === manifest.key,
		);
		assert.ok(artefact, label);
		assert.deepEqual(artefact.elementBudget, budget, label);

		const children = ops.filter(
			({ refs }) => refs.manifestId === `manifest:${manifest.key}`,
		);
		const root = byStep.get(`manifest:${manifest.key}`);
		assert.deepEqual(root?.refs.mirrorOutputIds, ["output:mirror"], label);
		assert.deepEqual(artefact.files, [root?.payload.manifestName], label);
		assert.equal(artefact.timeshiftSec, expected.timeshiftMs / 1000, label);
		const segmented = children.filter(
			({ kind, refs }) =>
				refs.muxingId && kind !== "CREATE_HLS_CLOSED_CAPTIONS_MEDIA",
		);
		const segmentIds = segmented
			.map(({ kind, refs }) => [kind, refs.muxingId].join(" "))
			.sort();
		if (hls) {
			assert.deepEqual(
				segmentIds,
				[
					...(fixture.muxedAudio
						? []
						: ["CREATE_HLS_AUDIO_MEDIA muxing:a128-ts"]),
					`CREATE_HLS_STREAM_INFO muxing:${fixture.muxedAudio ? "v720-ts" : "v720-fmp4"}`,
					"CREATE_HLS_SUBTITLES_MEDIA dvb:ja:muxing",
				].sort(),
				label,
			);
			assert.ok(
				children.some(({ kind }) => kind === "CREATE_HLS_VTT_MEDIA"),
				label,
			);
			assert.ok(
				children.some(
					({ kind }) => kind === "CREATE_HLS_CLOSED_CAPTIONS_MEDIA",
				),
				label,
			);
			const variant = children.find(
				({ kind }) => kind === "CREATE_HLS_STREAM_INFO",
			);
			const audio = children.find(
				({ kind }) => kind === "CREATE_HLS_AUDIO_MEDIA",
			);
			assert.equal(variant?.payload.audio, audio?.payload.groupId, label);
		} else {
			assert.deepEqual(
				segmentIds,
				[
					"CREATE_DASH_REPRESENTATION_CMAF muxing:a128-cmaf",
					...(fixture.muxedAudio
						? []
						: ["CREATE_DASH_REPRESENTATION_CMAF muxing:v720-cmaf"]),
					"CREATE_DASH_REPRESENTATION_CHUNKED_TEXT dvb:ja:muxing",
					"CREATE_DASH_REPRESENTATION_FMP4 dvb:en:muxing",
					...(fixture.muxedAudio
						? ["CREATE_DASH_REPRESENTATION_FMP4 muxing:v720-fmp4"]
						: []),
				].sort(),
				label,
			);
			for (const { payload } of segmented)
				assert.equal(
					payload.type,
					fixture.muxedAudio ? "TIMELINE" : "TEMPLATE",
					label,
				);
			assert.ok(
				children.some(({ kind }) => kind === "CREATE_DASH_REPRESENTATION_VTT"),
				label,
			);
		}
		const lists = liveManifestSegmentLists(plan, manifest);
		const compiledLists = segmented.map(({ refs, payload }) => {
			const { muxingId } = refs;
			assert.ok(typeof muxingId === "string", label);
			const muxingKey = muxingId.startsWith("muxing:")
				? muxingId.slice("muxing:".length)
				: muxingId.slice(0, -":muxing".length);
			const segmentLengthSec = byStep.get(muxingId)?.payload.segmentLength;
			assert.ok(typeof segmentLengthSec === "number", label);
			assert.ok(!hls || typeof payload.uri === "string", label);
			return {
				identity: hls
					? `playlist:${payload.uri}`
					: `representation:${muxingKey}`,
				muxingKey,
				segmentLengthSec,
			};
		});
		assert.equal(
			new Set(lists.map(({ identity }) => identity)).size,
			lists.length,
			label,
		);
		assert.deepEqual(
			lists.toSorted((a, b) => a.identity.localeCompare(b.identity)),
			compiledLists.toSorted((a, b) => a.identity.localeCompare(b.identity)),
			label,
		);
		assert.deepEqual(
			lists
				.map(({ segmentLengthSec }) => segmentLengthSec * 1000)
				.sort((a, b) => a - b),
			[...expected.segmentLengthsMs].sort((a, b) => a - b),
			label,
		);
		assert.deepEqual(
			artefact.muxingKeys,
			compiledLists.map(({ muxingKey }) => muxingKey),
			label,
		);
		if (hls) {
			// External VTT is playable and has a child URI, but uses no DVR segment list.
			assert.deepEqual(
				artefact.mediaPlaylists.toSorted(),
				children
					.flatMap(({ payload }) =>
						typeof payload.uri === "string" ? [payload.uri] : [],
					)
					.sort(),
				label,
			);
		} else {
			assert.deepEqual(
				artefact.dashDvbSubtitles?.map(({ key, segmentPath }) => [
					`dvb:${key}:muxing`,
					segmentPath,
				]),
				segmented
					.filter(
						({ refs }) =>
							typeof refs.muxingId === "string" &&
							refs.muxingId.startsWith("dvb:"),
					)
					.map(({ refs, payload }) => [refs.muxingId, payload.segmentPath]),
				label,
			);
			assert.deepEqual(
				artefact.dashExternalSubtitles?.map(({ url }) => url),
				children
					.filter(({ kind }) => kind === "CREATE_DASH_REPRESENTATION_VTT")
					.map(({ payload }) => payload.vttUrl),
				label,
			);
		}
	}
	assert.deepEqual(
		validation
			.filter(({ code }) => code === "C8")
			.map(({ path, level }) => ({ path, level })),
		expectedIssues,
		label,
	);
}

test("DVR estimates and blocking decisions agree with the checked Lean model", (t) => {
	const { single: cases, mixed } = JSON.parse(
		execFileSync(
			"lean",
			["-DwarningAsError=true", "--run", "LiveDvrBudget.lean"],
			{
				cwd: new URL(".", import.meta.url),
				encoding: "utf8",
				timeout: 30_000,
			},
		),
	) as { single: Case[]; mixed: MixedCase[] };
	assert.ok(cases.length > 0, "Lean must emit conformance cases");
	assert.ok(
		mixed.some(({ muxedAudio }) => muxedAudio),
		"Missing muxed audio fixtures",
	);
	assert.ok(
		mixed.some(({ muxedAudio }) => !muxedAudio),
		"Missing separate audio fixtures",
	);

	let manifestCases = 0;
	for (const fixture of cases) {
		const timeshiftSec = fixture.timeshiftMs / 1000;
		const description = `${fixture.timeshiftMs}ms / [${fixture.segmentLengthsMs}]`;
		assert.deepEqual(
			fixture.segmentLengthsMs.map(
				(length) =>
					manifestElementEstimate({
						timeshiftSec,
						segmentLengthSec: length / 1000,
						renditionCount: 1,
					}).segmentsPerRendition,
			),
			fixture.perList,
			description,
		);
		// A configured manifest window is positive in the API schema.
		if (timeshiftSec === 0) continue;
		const plan = planForCase(fixture);
		const manifest = plan.liveManifests[0];
		assert.ok(manifest);
		assertManifestBudget(plan, manifest, fixture, description);
		assert.deepEqual(
			validateLiveChannel(plan)
				.filter((issue) => issue.code === "C8")
				.map((issue) => issue.level),
			fixture.level === "ok"
				? []
				: [fixture.level === "over" ? "error" : "warning"],
			description,
		);
		manifestCases++;
	}
	t.diagnostic(
		`${cases.length} Lean-generated cases, ${manifestCases} parsed manifest and validator checks`,
	);
	for (const fixture of mixed)
		for (const reversed of [false, true]) assertMixedPlan(fixture, reversed);
	t.diagnostic(
		`${mixed.length} mixed-format Lean fixtures in both orders: ${mixed.length * 2} HLS and ${mixed.length * 2} DASH payload, budget and validation checks`,
	);
});
