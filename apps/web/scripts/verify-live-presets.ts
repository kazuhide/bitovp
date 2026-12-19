import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
	type CompiledOperation,
	compileLiveChannel,
	compileLiveRunStepLog,
	deriveFeederRtmpTarget,
	type LiveChannelPlan,
	liveChannelPlanSchema,
	maySendLiveStreamKey,
	validateLiveChannel,
} from "@bitovp/core";
import {
	buildLiveChannelPlan,
	type LiveWizardState,
} from "../src/app/live/new/build-live-plan";
import {
	isEvaluationPreset,
	isStorageLivePreset,
} from "../src/app/live/new/evaluation-presets";
import { evaluateLiveWizardState } from "../src/app/live/new/live-plan-preview";
import { tryImportLiveChannelIntoWizard } from "../src/app/live/new/live-plan-to-wizard";
import {
	isCmafMediaPackagePreset,
	LIVE_PRESETS,
	type LivePreset,
	newLiveState,
} from "../src/app/live/new/live-presets";

function lean(name: string): unknown {
	const model = fileURLToPath(
		new URL(`../../../verification/lean/${name}.lean`, import.meta.url),
	);
	return JSON.parse(
		execFileSync("lean", ["-DwarningAsError=true", "--run", model], {
			encoding: "utf8",
		}),
	);
}
type Ingest = { id: string; transport: string; names: string[] };
const delivery = lean("LivePreset") as { id: string }[];
const [ingest, decisions] = lean("LiveIngest") as [Ingest[], boolean[]];
const presets = [undefined, ...LIVE_PRESETS];
const ids = presets.map((p) => p ?? "standard");
assert.equal(ids.length, 13);
assert.equal(new Set(ids).size, 13);
for (const rows of [delivery, ingest])
	assert.deepEqual(
		rows.map((r) => r.id),
		ids,
	);

const phases = ["fresh", "resume", "reconcile"] as const;
const evidence = ["free", "sameVerified", "other", "unknown"] as const;
assert.equal(decisions.length, 24);
assert.deepEqual(
	phases.flatMap((phase) =>
		[false, true].flatMap((own) =>
			evidence.map((ev) => maySendLiveStreamKey(phase, own, ev)),
		),
	),
	decisions,
);

// SHA-256 over the UTF-8 JSON pair [normalized plan, operations] on 07027aaed.
// This checks all existing fields and serialization order in addition to the model.
const previous = new Map([
	[
		"standard",
		"be95f0a95ffa04790c0b5ef8042e2904b927fe3ec6916cdb5c977e314f55d631",
	],
	[
		"mediapackage-v1",
		"565670e54d7080cf6a93ddc2f2cd790e6b37929d2aa174448ac90dfe84e3a570",
	],
	[
		"cmaf-abr",
		"37da9ad3214275c4ff41342adbf00f766181a47ce5649b622761c52524c44689",
	],
	["msl5", "4cdc9287f151ead06bb82d32ab8fba31c87606add0bb08b355afdf90e81ee3b1"],
	["moq", "b5675ec01d50b72996109e28bda909847e8dc3087189f0c9cddbfc1b66d7f52d"],
]);

function fixture(preset?: LivePreset) {
	const s = newLiveState(preset, "live/sample");
	for (const empty of [
		s.accountId,
		s.output.credentialId,
		s.output.bucket,
		s.start.streamKey,
		s.srt.credentialId,
		...s.srt.backups.map((p) => p.credentialId),
		...s.redundantRtmp.staticIngestPoints.map((p) => p.streamKeyId),
	])
		assert.equal(empty, "");
	if (!preset) s.name = "standard";
	s.accountId = "00000000-0000-4000-8000-000000000001";
	s.output.credentialId = "00000000-0000-4000-8000-000000000002";
	s.output.bucket = "test-bucket";
	if (preset === "srt-redundant" || preset === "cmaf-abr-30fps") {
		assert.equal(
			liveChannelPlanSchema.safeParse(buildLiveChannelPlan(s)).success,
			preset === "cmaf-abr-30fps",
		);
	}
	if (s.inputKind === "RTMP" || s.inputKind === "SRT")
		s.start.streamKey = "demo";
	return s;
}
function serialized<T>(value: T): T {
	return JSON.parse(JSON.stringify(value));
}
function checkWizard(state: LiveWizardState) {
	const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(state));
	assert.deepEqual(
		validateLiveChannel(plan).filter((i) => i.level === "error"),
		[],
	);
	const ops = compileLiveChannel(plan);
	const preview = evaluateLiveWizardState(state);
	assert.ok(preview.ok);
	assert.deepEqual(
		preview.issues.filter((i) => i.level === "error"),
		[],
	);
	assert.deepEqual([preview.plan, preview.ops], [plan, ops]);
	const copy = tryImportLiveChannelIntoWizard(plan);
	assert.ok(copy.ok);
	const rebuilt = liveChannelPlanSchema.parse(buildLiveChannelPlan(copy.state));
	const pair = [plan, ops];
	const restored = [rebuilt, compileLiveChannel(rebuilt)];
	assert.deepEqual(serialized(restored), serialized(pair));
	const bytes = Buffer.from(JSON.stringify(pair));
	assert.deepEqual(Buffer.from(JSON.stringify(restored)), bytes);
	return { plan, ops: serialized(ops), bytes };
}

function one<T>(rows: T[], label: string): T {
	assert.equal(rows.length, 1, label);
	return rows[0] as T;
}
function record(value: unknown): Record<string, unknown> {
	assert.ok(value && typeof value === "object");
	return value as Record<string, unknown>;
}
function validateOperations(
	index: number,
	plan: LiveChannelPlan,
	ops: CompiledOperation[],
) {
	const preset = presets[index];
	const input = ingest[index];
	assert.ok(input);
	const { id, transport, names } = input;
	const match = (prefix: string) =>
		ops.filter((op) => op.kind.startsWith(prefix));
	const output = one(match("CREATE_OUTPUT_"), "output");
	const videos = match("CREATE_CODEC_H264");
	const audio = one(match("CREATE_CODEC_AAC"), "audio");
	const start = one(match("START_LIVE_ENCODING"), "start").payload;
	const source = one(match("CREATE_INPUT_"), "input kind/count");
	assert.equal(source.kind, `CREATE_INPUT_${transport}`, "input kind/count");
	assert.equal(plan.liveInput.kind, transport);
	if (names.length) {
		const points = names.map((name) => ({
			name,
			streamKeyConfiguration: { type: "GENERATE" },
		}));
		for (const row of [source.payload, record(serialized(plan.liveInput))]) {
			assert.deepEqual(row.staticIngestPoints, points, "static points");
			assert.ok(!("ingestPoints" in row), "static points");
		}
		assert.equal(start.streamKey, "autoprimary", "start key");
		assert.equal(plan.start.streamKey, "autoprimary");
	}
	if (preset === "srt-redundant") {
		assert.deepEqual(
			source.payload,
			{
				name: "SRT Input",
				mode: "LISTENER",
				port: 2088,
				latency: 200,
				backupSrtInputs: {
					srtInputs: [{ mode: "LISTENER", port: 2089, latency: 200 }],
				},
			},
			"SRT input",
		);
	}

	const muxings = match("CREATE_MUXING_");
	const manifests = match("CREATE_MANIFEST_");
	if (isStorageLivePreset(preset)) {
		for (const op of [...muxings, ...manifests])
			assert.equal(op.payload.acl, "PRIVATE", "private AWS delivery");
	}
	const segments = muxings.filter((m) =>
		["CREATE_MUXING_FMP4", "CREATE_MUXING_CMAF", "CREATE_MUXING_TS"].includes(
			m.kind,
		),
	);
	const archives = muxings.filter((m) => m.kind === "CREATE_MUXING_MP4");
	assert.ok(segments.length > 0);
	assert.ok(archives.length <= 1, "archive count");
	assert.equal(segments.length + archives.length, muxings.length);
	for (const m of muxings) assert.equal(m.refs.outputId, output.step);
	const frameRate = videos[0]?.payload.rate;
	const fixedGop = videos[0]?.payload.minGop ?? 0;
	const segmentMs = Number(segments[0]?.payload.segmentLength) * 1000;
	assert.ok(Number.isInteger(segmentMs) && segmentMs > 0);
	for (const { payload } of videos) {
		assert.equal(payload.rate, frameRate);
		assert.equal(payload.minGop ?? 0, fixedGop, "fixed GOP");
		assert.equal(payload.maxGop ?? 0, fixedGop, "fixed GOP");
	}
	const scte35 = Boolean(plan.adMarkers?.scte35);
	for (const { payload } of segments) {
		assert.equal(
			Number(payload.segmentLength) * 1000,
			segmentMs,
			"segment duration",
		);
		assert.equal(payload.signalScte35AsEmsg === true, scte35, "segment emsg");
	}
	for (const archive of archives) {
		assert.equal(archive.refs.streamId, "stream:v1080");
		assert.deepEqual(
			archive.refs.additionalStreamIds,
			["stream:a128"],
			"archive audio",
		);
		assert.equal(archive.payload.filename, "archive.mp4");
		for (const op of ops.filter((op) => /HLS|DASH|MANIFEST/.test(op.kind))) {
			assert.ok(
				!Object.values(op.refs).flat().includes(archive.step),
				"archive in manifest",
			);
		}
	}
	if (isCmafMediaPackagePreset(preset)) {
		assert.equal(audio.payload.rate, 48000);
		assert.ok(muxings.every((m) => m.payload.outputPath === "/"));
		for (const field of ["segmentNaming", "initSegmentNameTemplate"])
			assert.equal(
				new Set(muxings.map((m) => m.payload[field])).size,
				muxings.length,
				field,
			);
		if (preset === "cmaf-abr-30fps") {
			assert.equal(output.payload.scte35Passthrough, false);
			assert.ok(videos.every((v) => v.payload.profile === "MAIN"));
			const names = ["v1080", "v720", "v360", "audio"];
			assert.deepEqual(
				muxings.map((m) => m.payload.initSegmentNameTemplate),
				names.map((n) => `${n}-init.mp4`),
			);
			assert.deepEqual(
				muxings.map((m) => m.payload.segmentNaming),
				names.map((n) => `${n}-%number%.m4s`),
			);
		}
	}
	if (preset === "msl5") assert.equal(output.payload.mslVersion, "MSL5");
	if (preset === "moq") assert.equal(output.payload.draftVersion, "DRAFT_16");
	if (preset === "mediapackage-v1") {
		assert.equal(manifests[0]?.payload.manifestName, "channel.m3u8");
		assert.equal(manifests[0]?.payload.outputPath, "live/sample");
		assert.equal(muxings[0]?.payload.outputPath, "live/sample/");
		assert.deepEqual(muxings[0]?.refs.additionalStreamIds, ["stream:a128"]);
		assert.equal(
			one(match("CREATE_HLS_STREAM_INFO"), "v1 stream info").payload
				.segmentPath,
			"",
		);
	}
	const hls = record(record(start.hlsManifests ?? {}).hls ?? {});
	const dash = record(record(start.dashManifests ?? {}).dash ?? {});
	assert.equal(
		hls.timeshift,
		plan.liveManifests.find((m) => m.kind === "HLS")?.timeshift,
	);
	if (isEvaluationPreset(preset)) {
		assert.equal(
			one(match("CREATE_ENCODING"), "encoding").payload.encoderVersion,
			"STABLE",
		);
		assert.deepEqual(
			start.autoShutdownConfiguration,
			{
				streamTimeoutMinutes: 30,
				waitingForFirstConnectTimeoutMinutes: 15,
				bytesReadTimeoutSeconds: preset === "redundant-rtmps-dvr" ? 600 : 300,
			},
			"shutdown",
		);
		assert.equal(
			start.encodingOption,
			preset === "ott-1080p60-sports" ? "CUSTOM" : "HD",
			"processing class",
		);
		assert.equal(hls.timeshift, dash.timeshift, "DVR window");
		assert.equal(hls.liveEdgeOffset, dash.liveEdgeOffset, "live edge");
	}
	if (scte35) {
		assert.equal(hls.insertProgramDateTime, true);
		assert.deepEqual(record(hls.adMarkerSettings).enabledMarkerTypes, [
			"EXT_X_DATERANGE",
		]);
		assert.deepEqual(dash.adMarkerSettings, {
			periodOption: "SINGLE_PERIOD",
			eventStreamSignalling: "XML_BIN",
		});
	}
	if (preset === "low-latency-fmp4") {
		assert.ok(!("liveEncodingMode" in start), "start mode");
		assert.ok(
			videos.every(
				(v) => v.payload.presetConfiguration === "LIVE_VERYLOW_LATENCY",
			),
			"short-segment preset",
		);
		assert.ok(
			videos.every((v) => !("encodingMode" in v.payload)),
			"codec mode",
		);
	}
	if (preset === "redundant-rtmps-dvr") {
		assert.equal(
			record(start.autoRestartConfiguration ?? {}).restartOnEncoderError,
			true,
			"restart",
		);
		assert.equal(hls.insertProgramDateTime, true, "program date");
		assert.equal(hls.timeshift, 600);
		assert.equal(hls.liveEdgeOffset, 12);
	}
	assert.deepEqual(
		{
			id,
			output: output.kind.slice("CREATE_OUTPUT_".length),
			containers: muxings.map((m) => m.kind.slice("CREATE_MUXING_".length)),
			manifests: manifests.map((m) => m.kind.slice("CREATE_MANIFEST_".length)),
			videoCount: videos.length,
			muxedAudio: segments.some(
				(m) =>
					Array.isArray(m.refs.additionalStreamIds) &&
					m.refs.additionalStreamIds.length > 0,
			),
			segmentMs,
			frameRate,
			fixedGop,
			hlsWindowMs:
				hls.timeshift === undefined ? null : Number(hls.timeshift) * 1000,
			hasArchive: archives.length === 1,
			scte35,
		},
		delivery[index],
		id,
	);
}
const records = presets.map((preset, index) => {
	const result = checkWizard(fixture(preset));
	validateOperations(index, result.plan, result.ops);
	const baseline = previous.get(preset ?? "standard");
	if (baseline)
		assert.equal(
			createHash("sha256").update(result.bytes).digest("hex"),
			baseline,
			preset ?? "standard",
		);
	return result;
});
console.log(
	"Live presets: 13 compiled profiles match both Lean models, 5 existing profiles unchanged, 24 admission decisions checked",
);

// A fixed RTMPS source is independent of the output. Exercise each editable
// RTMP(S) preset on first air and repeat without requiring live credentials.
let variants = 0;
for (const preset of presets) {
	if (preset === "srt-redundant") continue;
	for (const type of ["GENERATE", "ASSIGN"] as const) {
		const state = fixture(preset);
		state.inputKind = "REDUNDANT_RTMP";
		state.start.streamKey = "";
		state.redundantRtmp.pointsMode = "STATIC";
		const names: string[] =
			preset === "redundant-rtmps-dvr" ? ["primary", "backup"] : ["primary"];
		const points: LiveWizardState["redundantRtmp"]["staticIngestPoints"] =
			names.map((name, i) => ({
				name,
				streamKeyType: type,
				streamKeyId:
					type === "ASSIGN"
						? `00000000-0000-4000-8000-00000000000${i + 3}`
						: "",
			}));
		state.redundantRtmp.staticIngestPoints = points;
		const expected: {
			name: string;
			streamKeyConfiguration: { type: string; streamKeyId?: string };
		}[] = points.map(({ name, streamKeyId }) => ({
			name,
			streamKeyConfiguration: { type, ...(streamKeyId && { streamKeyId }) },
		}));
		const { plan, ops } = checkWizard(state);
		assert.equal(plan.liveInput.kind, "REDUNDANT_RTMP");
		assert.equal(plan.liveInput.ingestPoints, undefined);
		assert.equal(plan.start.streamKey, "autoprimary");
		assert.deepEqual(serialized(plan.liveInput.staticIngestPoints), expected);
		assert.deepEqual(
			one(
				ops.filter((op) => op.kind === "CREATE_INPUT_REDUNDANT_RTMP"),
				"fixed input",
			).payload.staticIngestPoints,
			expected,
		);
		for (const address of [null, "192.0.2.1"])
			assert.equal(deriveFeederRtmpTarget(plan, null, address).ok, false);
		for (const seq of [1, 2]) {
			const { entries, outputPrefix } = compileLiveRunStepLog(
				liveChannelPlanSchema.parse(plan),
				{
					seq,
					runId: "21abcd12-1234-4567-8000-123456789012",
				},
			);
			const op = one(
				entries.filter((op) => op.kind === "CREATE_INPUT_REDUNDANT_RTMP"),
				"fixed run input",
			);
			assert.deepEqual(serialized(op.payload.staticIngestPoints), expected);
			if (preset === "cmaf-abr-30fps") {
				assert.equal(outputPrefix, "");
				const media = entries.filter((op) => op.kind === "CREATE_MUXING_CMAF");
				assert.equal(media.length, 4);
				assert.deepEqual(
					media.map((m) => m.payload.initSegmentNameTemplate),
					[
						"v1080-init.mp4",
						"v720-init.mp4",
						"v360-init.mp4",
						"audio-init.mp4",
					],
				);
				assert.deepEqual(
					media.map((m) => m.payload.segmentNaming),
					[
						"v1080-%number%.m4s",
						"v720-%number%.m4s",
						"v360-%number%.m4s",
						"audio-%number%.m4s",
					],
				);
				assert.ok(
					media.every(
						(m) =>
							m.payload.outputPath === "/" && m.payload.segmentLength === 1.6,
					),
				);
			}
		}
		variants++;
	}
}
assert.equal(variants, 24);

// Mutate one serialized operation on an isolated copy. Require the specific
// assertion to fire, then check the pristine record again after every case.
type Kind = CompiledOperation["kind"];
function counterexample(preset: LivePreset, kind: Kind, occurrence = 0) {
	const index = ids.indexOf(preset);
	const original = records[index];
	assert.ok(original);
	return (field: string, value: unknown, check: string) => {
		const ops = structuredClone(original.ops);
		const op = ops.filter((o) => o.kind === kind).at(occurrence);
		assert.ok(op, kind);
		if (field === "duplicate") ops.push(op);
		else {
			const parts = field.split(".");
			const key = parts.pop();
			assert.ok(key);
			const node = record(
				parts.reduce<unknown>((parent, key) => record(parent)[key], op),
			);
			if (value === undefined) delete node[key];
			else node[key] = value;
		}
		assert.notDeepEqual(ops, original.ops, field);
		assert.throws(
			() => validateOperations(index, original.plan, ops),
			(err) =>
				err instanceof assert.AssertionError &&
				err.message.split("\n")[0] === check,
			[preset, kind, field, check].join(" / "),
		);
		validateOperations(index, original.plan, original.ops);
		rejected++;
	};
}
let rejected = 0;
const cmaf = "cmaf-abr-30fps";
const redundant = "redundant-rtmps-dvr";
const fixed = "CREATE_INPUT_REDUNDANT_RTMP";
const start = "START_LIVE_ENCODING";
const audio = counterexample(cmaf, "CREATE_MUXING_CMAF", -1);
audio("payload.segmentLength", 1.92, "segment duration");
audio(
	"payload.initSegmentNameTemplate",
	"v1080-init.mp4",
	"initSegmentNameTemplate",
);
counterexample("scte35-ad-dvr", "CREATE_MUXING_FMP4", 1)(
	"payload.signalScte35AsEmsg",
	undefined,
	"segment emsg",
);
const archive = counterexample("live-archive-mp4", "CREATE_MUXING_MP4");
archive("refs.additionalStreamIds", [], "archive audio");
archive("duplicate", null, "archive count");
for (const op of [
	"CREATE_MUXING_FMP4",
	"CREATE_MANIFEST_HLS",
	"CREATE_MUXING_MP4",
] as const)
	counterexample("live-archive-mp4", op)(
		"payload.acl",
		undefined,
		"private AWS delivery",
	);
counterexample("ott-1080p-abr", "CREATE_CODEC_H264", -1)(
	"payload.maxGop",
	121,
	"fixed GOP",
);
const dvr = counterexample(redundant, start);
dvr(
	"payload.autoShutdownConfiguration.streamTimeoutMinutes",
	undefined,
	"shutdown",
);
dvr("payload.dashManifests.dash.timeshift", 60, "DVR window");
counterexample("ott-1080p60-sports", start)(
	"payload.encodingOption",
	"HD",
	"processing class",
);

const srt = counterexample("srt-redundant", "CREATE_INPUT_SRT");
srt("payload.backupSrtInputs", undefined, "SRT input");
for (const prefix of ["payload.", "payload.backupSrtInputs.srtInputs.0."]) {
	srt(`${prefix}port`, prefix === "payload." ? 2090 : 2088, "SRT input");
	srt(`${prefix}mode`, "CALLER", "SRT input");
	srt(`${prefix}latency`, 200000, "SRT input");
	srt(`${prefix}keyLength`, prefix === "payload." ? 128 : 256, "SRT input");
}
const rt = counterexample(redundant, fixed);
const points = "payload.staticIngestPoints";
const generated = (name: string) => ({
	name,
	streamKeyConfiguration: { type: "GENERATE" },
});
rt(points, [generated("primary")], "static points");
rt(`${points}.1.name`, "primary", "static points");
rt(`${points}.1.streamKeyConfiguration.type`, "ASSIGN", "static points");
dvr("payload.autoRestartConfiguration", undefined, "restart");
dvr("payload.autoRestartConfiguration.restartOnEncoderError", false, "restart");
dvr("payload.hlsManifests.hls.insertProgramDateTime", false, "program date");
counterexample("low-latency-fmp4", start)(
	"payload.liveEncodingMode",
	"SINGLE_PASS",
	"start mode",
);
counterexample("low-latency-fmp4", "CREATE_CODEC_H264")(
	"payload.presetConfiguration",
	"LIVE_STANDARD",
	"short-segment preset",
);
counterexample("low-latency-fmp4", "CREATE_CODEC_H264")(
	"payload.encodingMode",
	"TWO_PASS",
	"codec mode",
);

const relay = counterexample(cmaf, fixed);
relay("kind", "CREATE_INPUT_RTMP", "input kind/count");
relay("duplicate", null, "input kind/count");
relay(points, [], "static points");
relay(`${points}.0.name`, "backup", "static points");
relay("payload.ingestPoints", [], "static points");
relay(
	`${points}.0.streamKeyConfiguration.streamKeyId`,
	"unexpected",
	"static points",
);
counterexample(cmaf, start)("payload.streamKey", "demo", "start key");
rt(points, [generated("backup"), generated("primary")], "static points");
for (const preset of ["cmaf-abr", "moq"] as const)
	counterexample(preset, "CREATE_INPUT_RTMP")(
		"kind",
		fixed,
		"input kind/count",
	);
assert.equal(rejected, 40);
console.log(
	"Live ingest: 24 fixed-input variants checked on both runs, 40 counterexamples rejected at the intended assertions",
);
