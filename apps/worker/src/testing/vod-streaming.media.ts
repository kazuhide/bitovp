import assert from "node:assert/strict";
import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import {
	type CompiledOperation,
	compileExpectedArtefacts,
	compilePlan,
	validatePlan,
} from "@bitovp/core";
import fc from "fast-check";
import { runMediaProcess } from "../library-editing/process";
import { parseDashText, parseHlsText } from "../verify/adapters";
import {
	fixtureAudioDelayMs,
	fixtureCaptions,
	fixtureFfmpeg,
	fixtureFrequencies,
	streamingFixturePlan,
	type VodStreamingCase,
	writeStreamingFixture,
} from "./vod-streaming-fixture";

const fixtureLocation = {
	accountId: "11111111-1111-4111-8111-111111111111",
	credentialId: "22222222-2222-4222-8222-222222222222",
	bucket: "media-fixture",
	prefix: "case/",
	name: "Generated streaming fixture",
};

const plainVideo = {
	audio: false,
	subtitles: false,
	fps: 24,
	seconds: 4,
	segmentSeconds: 2,
} as const;

test("a clear video-only HLS variant does not reference an absent audio group", () => {
	const plan = streamingFixturePlan(plainVideo, fixtureLocation);
	assert.deepEqual(
		validatePlan(plan).filter((issue) => issue.level === "error"),
		[],
	);
	const operations = compilePlan(plan);
	const variant = operations.find((op) => op.kind === "CREATE_HLS_STREAM_INFO");
	assert.ok(variant);
	assert.equal(
		operations.some((op) => op.kind === "CREATE_HLS_AUDIO_MEDIA"),
		false,
	);
	assert.equal(
		variant.payload.audio,
		undefined,
		"variant points to an audio group absent from the master manifest",
	);
	const expected =
		compileExpectedArtefacts(plan).manifests[0]?.manifestRenditions
			?.hlsVariants;
	assert.equal(expected?.length, 1);
	assert.equal(expected[0]?.audioGroup, undefined);
});

function stringField(op: CompiledOperation, key: string) {
	const value = op.payload[key];
	assert(
		typeof value === "string" && value.length > 0,
		`${op.step} needs ${key}`,
	);
	return value;
}

function numberField(op: CompiledOperation, key: string) {
	const value = op.payload[key];
	assert(
		typeof value === "number" && Number.isFinite(value) && value > 0,
		`${op.step} needs ${key}`,
	);
	return value;
}

function localPath(root: string, reference: string, base = root) {
	assert(
		/^[a-zA-Z0-9_.%/-]+$/.test(reference),
		"Expected a plain local reference",
	);
	const target = resolve(base, reference);
	assert(
		target.startsWith(`${root}/`),
		"Reference leaves the fixture directory",
	);
	return target;
}

function linkedOperations(ops: readonly CompiledOperation[]) {
	const byStep = new Map(ops.map((op) => [op.step, op]));
	return (op: CompiledOperation, field: string) => {
		const ref = op.refs[field];
		assert(typeof ref === "string", `${op.step} needs ${field}`);
		const target = byStep.get(ref);
		assert(target, `${op.step} points to missing ${ref}`);
		return target;
	};
}

// Translate this small subset of compiled bitovp operations into local FFmpeg
// executions. The muxer writes the bytes, independently of the HLS references
// from the compiler. A wrong segmentPath cannot be repaired by this adapter.
function compileFixture(fixture: VodStreamingCase, includeDash: boolean) {
	const plan = streamingFixturePlan(fixture, {
		...fixtureLocation,
		includeDash,
	});
	assert.deepEqual(
		validatePlan(plan).filter((issue) => issue.level === "error"),
		[],
	);
	return compilePlan(plan);
}

async function renderHls(
	root: string,
	fixture: VodStreamingCase,
	operations: readonly CompiledOperation[],
	signal: AbortSignal,
) {
	const link = linkedOperations(operations);
	const master = operations.find((op) => op.kind === "CREATE_MANIFEST_HLS");
	assert(master);
	const masterDir = localPath(root, stringField(master, "outputPath"));
	const variant = operations.find((op) => op.kind === "CREATE_HLS_STREAM_INFO");
	assert(variant);
	const videoCodec = link(link(variant, "streamId"), "codecConfigId");
	const tracks = operations.filter(
		(op) =>
			op.refs.manifestId === master.step &&
			(op.kind === "CREATE_HLS_STREAM_INFO" ||
				op.kind === "CREATE_HLS_AUDIO_MEDIA" ||
				op.kind === "CREATE_HLS_SUBTITLES_MEDIA"),
	);
	const rows = ["#EXTM3U", "#EXT-X-VERSION:7"];
	for (const track of tracks) {
		const mux = link(track, "muxingId");
		const stream = link(mux, "streamId");
		assert.equal(stream.step, link(track, "streamId").step);
		const input = link(stream, "inputStreamId");
		const codec = link(stream, "codecConfigId");
		const source = localPath(root, stringField(input, "inputPath"));
		const directory = localPath(root, stringField(mux, "outputPath"));
		const cadence = numberField(mux, "segmentLength");
		const uri = stringField(track, "uri");
		const segmentPath = stringField(track, "segmentPath").replace(/\/?$/, "/");
		const segmentNaming = stringField(mux, "segmentNaming");
		assert.equal(segmentNaming.split("%number%").length, 2);
		const playlist = localPath(root, uri, masterDir);

		await mkdir(directory, { recursive: true });
		if (track.kind === "CREATE_HLS_SUBTITLES_MEDIA") {
			assert.equal(input.kind, "CREATE_FILE_INPUT_STREAM");
			assert.equal(codec.kind, "CREATE_CODEC_WEBVTT");
			assert.equal(mux.kind, "CREATE_MUXING_CHUNKED_TEXT");
			const text = await readFile(source, "utf8");
			assert(text.startsWith("WEBVTT\n\n"));
			const cues = text.trim().split("\n\n").slice(1);
			const lines = [
				"#EXTM3U",
				"#EXT-X-VERSION:7",
				"#EXT-X-PLAYLIST-TYPE:VOD",
				"#EXT-X-MEDIA-SEQUENCE:0",
				`#EXT-X-TARGETDURATION:${Math.round(cadence)}`,
			];
			const count = Math.ceil(fixture.seconds / cadence);
			for (let index = 0; index < count; index++) {
				const start = index * cadence;
				const fromMs = Math.round(start * 1000);
				const toMs = Math.round((index + 1) * cadence * 1000);
				const name = segmentNaming.replace("%number%", String(index));
				const chunk = cues.filter((cue) => {
					const cueStart = timestampMs(cue.slice(0, 12));
					const cueEnd = timestampMs(cue.slice(17, 29));
					// RFC 8216 §3.5 keeps the full cue in each segment it overlaps.
					return cueEnd > fromMs && cueStart < toMs;
				});
				await writeFile(
					localPath(root, name, directory),
					`WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:${(fixture.sourceStartMs ?? 0) * 90}\n\n` +
						chunk.join("\n\n") +
						"\n\n",
				);
				lines.push(
					`#EXTINF:${Math.min(cadence, fixture.seconds - start)},`,
					segmentPath + name,
				);
			}
			await writeFile(playlist, [...lines, "#EXT-X-ENDLIST", ""].join("\n"));
		} else {
			assert.equal(input.kind, "CREATE_INGEST_INPUT_STREAM");
			assert.equal(mux.kind, "CREATE_MUXING_FMP4");
			const video: boolean = track === variant;
			const position = input.payload.position;
			assert(
				typeof position === "number" &&
					Number.isInteger(position) &&
					position >= 0,
			);
			assert.equal(
				input.payload.selectionMode,
				video ? "VIDEO_RELATIVE" : "AUDIO_RELATIVE",
			);
			assert.equal(
				codec.kind,
				video ? "CREATE_CODEC_H264" : "CREATE_CODEC_AAC",
			);
			const init = stringField(mux, "initSegmentName");
			const nativePlaylist = join(directory, "native.m3u8");
			await fixtureFfmpeg(
				[
					"-protocol_whitelist",
					"file,crypto",
					...(fixture.sourceStartMs ? ["-copyts"] : []),
					"-i",
					source,
					"-map",
					`0:${video ? "v" : "a"}:${position}`,
					...(video
						? [
								"-c:v",
								"libx264",
								"-preset",
								"ultrafast",
								"-threads:v",
								"1",
								"-s",
								numberField(codec, "width") +
									"x" +
									numberField(codec, "height"),
								"-r",
								String(numberField(codec, "rate")),
								"-g",
								String(Math.round(cadence * numberField(codec, "rate"))),
							]
						: fixture.sourceStartMs
							? // AAC stream copy holds the source sample presentation time
								// fixed while testing the muxer, including existing priming.
								["-c:a", "copy"]
							: ["-c:a", "aac", "-ar", String(numberField(codec, "rate"))]),
					...(!video && fixture.sourceStartMs
						? []
						: [
								`-b:${video ? "v" : "a"}`,
								String(numberField(codec, "bitrate")),
							]),
					"-f",
					"hls",
					"-hls_segment_type",
					"fmp4",
					// Give MP4 edit lists exact ticks for both the 30 kHz video
					// and 48 kHz audio clocks used by the fractional fixture.
					...(fixture.sourceStartMs
						? ["-hls_segment_options", "movie_timescale=240000"]
						: []),
					"-hls_time",
					String(cadence),
					"-hls_playlist_type",
					"vod",
					"-hls_fmp4_init_filename",
					init,
					"-hls_segment_filename",
					localPath(root, segmentNaming.replace("%number%", "%d"), directory),
					nativePlaylist,
				],
				signal,
			);
			const lines = (await readFile(nativePlaylist, "utf8")).split("\n");
			await writeFile(
				playlist,
				lines
					.map((line) => {
						if (line.startsWith("#EXT-X-MAP:"))
							return line.replace('URI="', `URI="${segmentPath}`);
						return line && !line.startsWith("#") ? segmentPath + line : line;
					})
					.join("\n"),
			);
		}

		if (track !== variant) {
			const type =
				track.kind === "CREATE_HLS_AUDIO_MEDIA" ? "AUDIO" : "SUBTITLES";
			rows.push(
				"#EXT-X-MEDIA:TYPE=" +
					type +
					',GROUP-ID="' +
					stringField(track, "groupId") +
					'",NAME="' +
					stringField(track, "name") +
					'",LANGUAGE="' +
					stringField(track, "language") +
					'",URI="' +
					uri +
					'"',
			);
		}
	}
	const attrs = [
		`BANDWIDTH=${numberField(videoCodec, "bitrate")}`,
		"RESOLUTION=" +
			numberField(videoCodec, "width") +
			"x" +
			numberField(videoCodec, "height"),
	];
	for (const key of ["audio", "subtitles"])
		if (key in variant.payload)
			attrs.push(`${key.toUpperCase()}="${stringField(variant, key)}"`);
	rows.push(
		`#EXT-X-STREAM-INF:${attrs.join(",")}`,
		stringField(variant, "uri"),
		"",
	);
	const path = localPath(root, stringField(master, "manifestName"), masterDir);
	await writeFile(path, rows.join("\n"));
	return path;
}

async function readMediaPlaylist(root: string, playlist: string) {
	const text = await readFile(playlist, "utf8");
	const child = await parseHlsText(text);
	assert(child.segmentUris?.length);
	const assetPaths = child.segmentUris.map((reference) =>
		localPath(root, reference, dirname(playlist)),
	);
	for (const path of child.mapUri
		? [...assetPaths, localPath(root, child.mapUri, dirname(playlist))]
		: assetPaths) {
		assert((await stat(path)).size > 0, `${relative(root, path)} is empty`);
	}
	const durations = [...text.matchAll(/^#EXTINF:([\d.]+),/gm)].map((match) =>
		Number(match[1]),
	);
	assert.equal(durations.length, assetPaths.length);
	return { playlist, child, assetPaths, durations };
}

function near(
	actual: number,
	expected: number,
	tolerance: number,
	label: string,
) {
	assert(
		Math.abs(actual - expected) <= tolerance,
		`${label}: expected ${expected}, observed ${actual}`,
	);
}

async function probeTrack(
	path: string,
	entries: string,
	signal: AbortSignal,
	select?: string,
) {
	const { stdout, stderr } = await runMediaProcess(
		"ffprobe",
		[
			"-v",
			"error",
			"-cpucount",
			"2",
			"-protocol_whitelist",
			"file,crypto",
			...(select ? ["-select_streams", select] : []),
			"-show_frames",
			"-show_streams",
			"-show_entries",
			entries,
			"-of",
			"json",
			path,
		],
		{ timeoutMs: 15_000, maxOutputBytes: 1_000_000, signal },
	);
	assert.equal(stderr, "", `Decode errors in ${path}`);
	return JSON.parse(stdout) as {
		streams: {
			codec_name: string;
			codec_type: string;
			width?: number;
			height?: number;
			sample_rate?: string;
			r_frame_rate?: string;
			time_base?: string;
		}[];
		frames: {
			best_effort_timestamp_time: string;
			best_effort_timestamp?: number;
			duration_time?: string;
			nb_samples?: number;
		}[];
	};
}

function timestampMs(value: string) {
	const milliseconds = Date.parse(`1970-01-01T${value}Z`);
	assert(Number.isFinite(milliseconds), `Invalid fixture timestamp ${value}`);
	return milliseconds;
}

function readCues(content: string, offsetMs: number) {
	const [header, ...blocks] = content
		.replace(/\r\n?/g, "\n")
		.replace(/\n+$/, "")
		.split(/\n{2,}/);
	assert(/^WEBVTT(?:[ \t]|\n|$)/.test(header ?? ""));
	const timing = /^([\d:.]+)[ \t]+-->[ \t]+([\d:.]+)(?:[ \t]+.*)?$/;
	return blocks.flatMap((block) => {
		const lines = block.split("\n");
		const [first = "", second = ""] = lines;
		if (/^NOTE(?:[ \t]|$)/.test(first)) return [];
		// A cue may start with its timing or with an identifier on its own line.
		const direct = timing.exec(first);
		const match = direct ?? timing.exec(second);
		if (!match && /^(?:STYLE|REGION)[ \t]*$/.test(first)) return [];
		assert(match?.[1] && match[2], "Invalid fixture WebVTT cue timing");
		return {
			startMs: timestampMs(match[1]) + offsetMs,
			endMs: timestampMs(match[2]) + offsetMs,
			text: lines.slice(direct ? 1 : 2).join("\n"),
		};
	});
}

function expectedCues(
	fixture: VodStreamingCase,
	durations: readonly number[],
	index: number,
	offsetMs = 0,
) {
	const startMs = Math.round(
		durations.slice(0, index).reduce((sum, length) => sum + length, 0) * 1000,
	);
	const endMs = startMs + Math.round((durations[index] ?? 0) * 1000);
	return fixtureCaptions(fixture)
		.filter((cue) => cue.startMs < endMs && cue.endMs > startMs)
		.map((cue) => ({
			...cue,
			startMs: cue.startMs + offsetMs,
			endMs: cue.endMs + offsetMs,
		}));
}

function firstAudioPts(fixture: VodStreamingCase, selection: 0 | 1) {
	if (!fixture.sourceStartMs) return 0;
	// One AAC priming frame precedes the generated tone's sample timeline.
	return (
		(fixture.sourceStartMs + fixtureAudioDelayMs[selection]) / 1000 -
		1024 / 48_000
	);
}

const frameTiming = "frame=best_effort_timestamp_time,duration_time,nb_samples";

async function renderDash(
	root: string,
	fixture: VodStreamingCase,
	operations: readonly CompiledOperation[],
	signal: AbortSignal,
) {
	const master = operations.find((op) => op.kind === "CREATE_MANIFEST_DASH");
	assert(master);
	const base = localPath(root, stringField(master, "outputPath"));
	const link = linkedOperations(operations);
	const representations = operations.filter(
		(op) =>
			op.refs.manifestId === master.step &&
			(op.kind === "CREATE_DASH_REPRESENTATION_FMP4" ||
				op.kind === "CREATE_DASH_REPRESENTATION_CHUNKED_TEXT"),
	);
	const sets = [];
	for (const rep of representations) {
		assert.equal(rep.payload.type, "TIMELINE");
		const set = link(rep, "adaptationSetId");
		const period = link(rep, "periodId");
		assert.equal(period.kind, "CREATE_DASH_PERIOD");
		assert.equal(period.refs.manifestId, master.step);
		assert.equal(set.refs.periodId, period.step);
		assert.equal(set.refs.manifestId, master.step);
		const mux = link(rep, "muxingId");
		const codec = link(link(mux, "streamId"), "codecConfigId");
		const dir = localPath(root, stringField(mux, "outputPath"));
		const segmentPath = stringField(rep, "segmentPath").replace(/\/?$/, "/");
		const name = stringField(mux, "segmentNaming").replace(
			"%number%",
			"$Number$",
		);
		const text = mux.kind === "CREATE_MUXING_CHUNKED_TEXT";
		const video = codec.kind === "CREATE_CODEC_H264";
		const kind = text ? "text" : video ? "video" : "audio";
		assert.equal(
			set.kind,
			`CREATE_DASH_ADAPTATION_SET_${text ? "SUBTITLE" : kind.toUpperCase()}`,
		);
		let start = 0;
		let timescale = 1000;
		let initialization = "";
		let durations: number[];
		if (text) {
			assert.equal(codec.kind, "CREATE_CODEC_WEBVTT");
			const cadence = numberField(mux, "segmentLength");
			durations = Array.from(
				{ length: Math.ceil(fixture.seconds / cadence) },
				(_, i) => Math.min(cadence, fixture.seconds - i * cadence),
			);
		} else {
			assert.equal(mux.kind, "CREATE_MUXING_FMP4");
			assert.equal(
				codec.kind,
				video ? "CREATE_CODEC_H264" : "CREATE_CODEC_AAC",
			);
			// Read the media at the muxer's destination, independently from both
			// of the compiler's manifest segment paths.
			const track = await readMediaPlaylist(root, join(dir, "native.m3u8"));
			const probe = await probeTrack(
				track.playlist,
				"stream=time_base:frame=best_effort_timestamp",
				signal,
			);
			const scale = /^1\/(\d+)$/.exec(probe.streams[0]?.time_base ?? "");
			const first = probe.frames[0]?.best_effort_timestamp;
			assert(scale?.[1] && typeof first === "number");
			timescale = Number(scale[1]);
			start = first;
			durations = track.durations;
			initialization = ` initialization="${segmentPath}${stringField(mux, "initSegmentName")}"`;
		}
		const timeline = durations.map((seconds) => {
			const duration = Math.round(seconds * timescale);
			const tag = `<S t="${start}" d="${duration}"/>`;
			start += duration;
			return tag;
		});
		const origin = text
			? 0
			: Math.round(((fixture.sourceStartMs ?? 0) * timescale) / 1000);
		const media = text
			? 'mimeType="text/vtt"'
			: `mimeType="${kind}/mp4" codecs="${video ? "avc1.42c00b" : "mp4a.40.2"}"`;
		const language = text ? ` lang="${stringField(set, "lang")}"` : "";
		const size = video
			? ` width="${numberField(codec, "width")}" height="${numberField(codec, "height")}"`
			: "";
		sets.push(
			`<AdaptationSet contentType="${kind}"${language}><Representation id="${kind}" ${media} bandwidth="${text ? 2000 : numberField(codec, "bitrate")}"${size}>`,
			`<SegmentTemplate timescale="${timescale}" presentationTimeOffset="${origin}" startNumber="0" media="${segmentPath}${name}"${initialization}>`,
			`<SegmentTimeline>${timeline.join("")}</SegmentTimeline></SegmentTemplate></Representation></AdaptationSet>`,
		);
	}
	const path = localPath(root, stringField(master, "manifestName"), base);
	await writeFile(
		path,
		[
			`<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" profiles="urn:mpeg:dash:profile:isoff-live:2011" minBufferTime="PT1S" mediaPresentationDuration="PT${fixture.seconds}S"><Period start="PT0S">`,
			...sets,
			"</Period></MPD>",
		].join("\n"),
	);
	return path;
}

async function verifyHls(
	root: string,
	masterPath: string,
	fixture: VodStreamingCase,
	signal: AbortSignal,
) {
	const {
		audio,
		subtitles,
		fps,
		seconds,
		segmentSeconds,
		sourceStartMs = 0,
	} = fixture;
	const master = await parseHlsText(await readFile(masterPath, "utf8"));
	assert.equal(master.variants.length, 1);
	const [variant] = master.variants;
	assert(variant);
	assert.equal(variant.resolution, "160x90");
	assert.equal(variant.audio, audio === false ? undefined : "original");
	assert.equal(variant.subtitles, subtitles ? "captions" : undefined);
	assert.deepEqual(master.media.map((row) => row.type).sort(), [
		...(audio === false ? [] : ["AUDIO"]),
		...(subtitles ? ["SUBTITLES"] : []),
	]);

	const video = await readMediaPlaylist(
		root,
		localPath(root, variant.uri, dirname(masterPath)),
	);
	assert(video.child.mapUri);
	assert.equal(video.durations.length, Math.ceil(seconds / segmentSeconds));
	for (const [index, duration] of video.durations.entries())
		near(
			duration,
			Math.min(segmentSeconds, seconds - index * segmentSeconds),
			0.001,
			"video segment length",
		);
	const info = await probeTrack(
		video.playlist,
		"stream=codec_name,codec_type,width,height,r_frame_rate:frame=best_effort_timestamp_time",
		signal,
	);
	assert.deepEqual(
		info.streams.map(({ codec_name, codec_type, width, height }) => [
			codec_name,
			codec_type,
			width,
			height,
		]),
		[["h264", "video", 160, 90]],
	);
	if (sourceStartMs) assert.equal(info.streams[0]?.r_frame_rate, "30000/1001");
	assert.equal(info.frames.length, Math.round(seconds * fps));
	for (const [i, frame] of info.frames.entries())
		near(
			Number(frame.best_effort_timestamp_time),
			sourceStartMs / 1000 + i / fps,
			0.000_01,
			`video PTS at frame ${i}`,
		);

	let audioTrack: Awaited<ReturnType<typeof readMediaPlaylist>> | undefined;
	if (audio !== false) {
		const row = master.media.find(
			(row) => row.type === "AUDIO" && row.groupId === variant.audio,
		);
		assert(row?.uri);
		const selected = await readMediaPlaylist(
			root,
			localPath(root, row.uri, dirname(masterPath)),
		);
		audioTrack = selected;
		assert(selected.child.mapUri);
		const pcm = join(root, "audio-pcm.bin");
		await fixtureFfmpeg(
			[
				"-y",
				"-protocol_whitelist",
				"file,crypto",
				"-i",
				selected.playlist,
				"-map",
				"0:a:0",
				"-ar",
				"8000",
				"-ac",
				"1",
				"-f",
				"s16le",
				pcm,
			],
			signal,
		);
		const samples = await readFile(pcm);
		const audioSeconds =
			seconds - (sourceStartMs ? fixtureAudioDelayMs[audio] / 1000 : 0);
		near(samples.length / 16_000, audioSeconds, 0.07, "decoded audio duration");
		for (const from of [0.25, audioSeconds - 0.75]) {
			const first = Math.round(from * 8000) * 2;
			const end = first + 8000;
			let crossings = 0;
			for (let i = first + 2; i < end; i += 2)
				if (samples.readInt16LE(i - 2) < 0 !== samples.readInt16LE(i) < 0)
					crossings++;
			near(crossings, fixtureFrequencies[audio], 5, "decoded audio frequency");
		}
		const probe = await probeTrack(
			selected.playlist,
			"stream=codec_name,codec_type,sample_rate:frame=best_effort_timestamp_time,nb_samples",
			signal,
		);
		assert.deepEqual(
			probe.streams.map(({ codec_name, codec_type, sample_rate }) => [
				codec_name,
				codec_type,
				sample_rate,
			]),
			[["aac", "audio", "48000"]],
		);
		assert(probe.frames.length > 0);
		const audioStart = firstAudioPts(fixture, audio);
		let audioTime = audioStart;
		for (const [index, frame] of probe.frames.entries()) {
			const count = frame.nb_samples;
			assert(typeof count === "number" && count > 0);
			near(
				Number(frame.best_effort_timestamp_time),
				audioTime,
				0.001,
				`audio PTS at frame ${index}`,
			);
			audioTime += count / 48_000;
		}
		near(
			audioTime - audioStart,
			audioSeconds,
			0.07,
			"audio presentation duration",
		);
	}
	let textTrack: Awaited<ReturnType<typeof readMediaPlaylist>> | undefined;
	if (subtitles) {
		const row = master.media.find(
			(row) => row.type === "SUBTITLES" && row.groupId === variant.subtitles,
		);
		assert.equal(row?.language, "en");
		assert(row?.uri);
		const text = await readMediaPlaylist(
			root,
			localPath(root, row.uri, dirname(masterPath)),
		);
		textTrack = text;
		assert.equal(text.child.mapUri, undefined);
		assert.deepEqual(text.durations, video.durations);
		for (const [i, asset] of text.assetPaths.entries()) {
			const content = await readFile(asset, "utf8");
			const [header] = content.split("\n\n", 1);
			const timing = /^X-TIMESTAMP-MAP=LOCAL:([\d:.]+),MPEGTS:(\d+)$/m.exec(
				header ?? "",
			);
			assert(timing?.[1] && timing[2], "Fixture WebVTT timestamp map");
			const offsetMs = Number(timing[2]) / 90 - timestampMs(timing[1]);
			assert.deepEqual(
				readCues(content, offsetMs),
				expectedCues(fixture, text.durations, i, sourceStartMs),
				`subtitle presentation time or cue content for segment ${i}`,
			);
		}
	}
	return { video, audio: audioTrack, text: textTrack };
}

type DashSegment = NonNullable<
	import("mpd-parser").MpdPlaylist["segments"]
>[number] & {
	presentationTime?: number;
	duration?: number;
};

async function verifyDash(
	root: string,
	path: string,
	fixture: VodStreamingCase,
	hls: Awaited<ReturnType<typeof verifyHls>>,
	signal: AbortSignal,
	sourceAudioFrames: number,
) {
	const { sourceStartMs, audio } = fixture;
	assert(sourceStartMs && audio !== false);
	const mpd = await import("mpd-parser");
	const xml = await readFile(path, "utf8");
	const uri = new URL(relative(root, path), "https://fixture.invalid/");
	const parsed = await parseDashText(xml, uri.href);
	assert.equal(parsed.periods, 1);
	near(
		Number(parsed.durationSec),
		fixture.seconds,
		0.000_01,
		"DASH presentation duration",
	);
	assert.deepEqual(parsed.representations.map((rep) => rep.kind).sort(), [
		"audio",
		"text",
		"video",
	]);
	assert(parsed.representations.every((rep) => rep.addressing === "TIMELINE"));
	const subtitle = parsed.representations.find((rep) => rep.kind === "text");
	assert.equal(subtitle?.language, "en");
	assert(subtitle?.subtitleSegments);
	assert(subtitle.subtitleSegments.every((segment) => !segment.init));

	const pathFor = (address: string) => {
		const resolved = new URL(address, uri);
		assert.equal(resolved.origin, uri.origin);
		return localPath(root, resolved.pathname.slice(1));
	};
	const { representationInfo } = mpd.inheritAttributes(
		mpd.stringToMpdXml(xml),
		{ manifestUri: uri.href },
	);
	for (const representation of representationInfo) {
		const kind = representation.attributes.contentType;
		assert(kind === "text" || kind === "video" || kind === "audio");
		const expected = hls[kind];
		assert(expected);
		const [playlist] = mpd.toPlaylists([representation]);
		const segments: DashSegment[] | undefined = playlist?.segments;
		assert(segments);
		const references = segments.map((segment) => {
			assert(segment.resolvedUri, `DASH ${kind} resolved fragment reference`);
			// mpd-parser supplies an empty map for templates without initialization.
			// Its resolved URI names the base, while these plain-text segments are complete files.
			const map =
				segment.map?.uri || segment.map?.byterange ? segment.map : undefined;
			if (kind !== "text" || map)
				assert(map?.resolvedUri, `DASH ${kind} resolved init reference`);
			return {
				media: pathFor(segment.resolvedUri),
				init: map?.resolvedUri ? pathFor(map.resolvedUri) : undefined,
			};
		});
		assert.deepEqual(
			references.map((reference) => reference.media),
			expected.assetPaths,
			`DASH ${kind} fragment references`,
		);
		const expectedInit = expected.child.mapUri
			? localPath(root, expected.child.mapUri, dirname(expected.playlist))
			: undefined;
		assert(
			references.every((reference) => reference.init === expectedInit),
			`DASH ${kind} init reference`,
		);
		const map = references[0]?.init;
		const init = map ? await readFile(map) : undefined;
		if (init) assert(init.length > 0);
		let elapsed = 0;
		let frameIndex = 0;
		let audioPts = firstAudioPts(fixture, audio);
		for (const [index, segment] of segments.entries()) {
			const reference = references[index];
			assert(reference);
			const bytes: Buffer = await readFile(reference.media);
			assert(bytes.length > 0);
			near(
				Number(segment.duration),
				expected.durations[index] ?? Number.NaN,
				0.000_01,
				`DASH ${kind} segment ${index} duration`,
			);
			if (kind === "text") {
				near(
					Number(segment.presentationTime),
					elapsed,
					0.000_01,
					`DASH subtitle segment ${index} presentation time`,
				);
				assert.deepEqual(
					readCues(bytes.toString("utf8"), 0),
					expectedCues(fixture, expected.durations, index),
					`DASH subtitle cues in segment ${index}`,
				);
			} else {
				assert(init);
				const fragment = join(root, "fragment.mp4");
				await writeFile(fragment, Buffer.concat([init, bytes]));
				const probe = await probeTrack(
					fragment,
					`stream=codec_name:${frameTiming}`,
					signal,
				);
				assert.equal(
					probe.streams[0]?.codec_name,
					kind === "video" ? "h264" : "aac",
				);
				assert(probe.frames.length);
				const first = Number(probe.frames[0]?.best_effort_timestamp_time);
				near(
					Number(segment.presentationTime),
					first - sourceStartMs / 1000,
					0.000_01,
					`DASH ${kind} segment ${index} presentation time`,
				);
				let end = first;
				for (const frame of probe.frames) {
					const pts = Number(frame.best_effort_timestamp_time);
					const expectedPts =
						kind === "video"
							? sourceStartMs / 1000 + frameIndex / fixture.fps
							: audioPts;
					near(
						pts,
						expectedPts,
						0.000_01,
						`DASH ${kind} PTS at frame ${frameIndex}`,
					);
					if (kind === "audio") {
						assert.equal(frame.nb_samples, 1024);
						audioPts += frame.nb_samples / 48_000;
					}
					// The final AAC frame can decode 1,024 samples while
					// the container declares a shorter presentation duration.
					end = pts + Number(frame.duration_time);
					frameIndex++;
				}
				near(
					end - first,
					Number(segment.duration),
					0.000_01,
					`DASH ${kind} segment ${index} decoded duration`,
				);
			}
			elapsed += Number(segment.duration);
		}
		if (kind === "video")
			assert.equal(frameIndex, Math.round(fixture.seconds * fixture.fps));
		if (kind === "audio") assert.equal(frameIndex, sourceAudioFrames);
	}
}

async function withRenderedFixture(
	fixture: VodStreamingCase,
	signal: AbortSignal,
	check: (
		root: string,
		master: string,
		operations: readonly CompiledOperation[],
	) => Promise<unknown>,
	includeDash = false,
) {
	const root = await mkdtemp(join(tmpdir(), "bitovp-vod-streaming-"));
	try {
		const sourceDir = join(root, fixtureLocation.prefix);
		await mkdir(sourceDir);
		await writeStreamingFixture(sourceDir, fixture, signal);
		const operations = compileFixture(fixture, includeDash);
		await check(
			root,
			await renderHls(root, fixture, operations, signal),
			operations,
		);
	} finally {
		await rm(root, { force: true, recursive: true });
	}
}

const audioChoices = [false, 0, 1] as const;
const fractionalFixture = {
	audio: 1,
	subtitles: true,
	fps: 30_000 / 1001,
	seconds: 4.004,
	segmentSeconds: 2.002,
	sourceStartMs: 3003,
} as const;

async function verifyFractionalSource(
	root: string,
	fixture: VodStreamingCase,
	signal: AbortSignal,
) {
	const { sourceStartMs, audio } = fixture;
	assert(sourceStartMs && audio !== false);
	const path = join(root, fixtureLocation.prefix, "source.mp4");
	const video = await probeTrack(
		path,
		`stream=r_frame_rate:${frameTiming}`,
		signal,
		"v:0",
	);
	assert.equal(video.streams[0]?.r_frame_rate, "30000/1001");
	assert.equal(video.frames.length, 120);
	for (const [index, frame] of video.frames.entries()) {
		near(
			Number(frame.best_effort_timestamp_time),
			sourceStartMs / 1000 + (index * 1001) / 30_000,
			0.000_01,
			`source PTS at frame ${index}`,
		);
	}
	const track = await probeTrack(path, frameTiming, signal, `a:${audio}`);
	near(
		Number(track.frames[0]?.best_effort_timestamp_time),
		firstAudioPts(fixture, audio),
		0.000_01,
		"selected source audio first PTS",
	);
	assert(track.frames.length > 0);
	return track.frames.length;
}

test("fractional-frame HLS and DASH preserve the shared presentation timeline", {
	timeout: 45_000,
}, async (context) => {
	const { signal } = context;
	const seed = 20261203;
	const choices = fc.tuple(
		fc.constantFrom(3003, 6006, 9009),
		fc.constantFrom(1.001, 2.002),
		fc.constantFrom<0 | 1>(0, 1),
	);
	await fc.assert(
		fc.asyncProperty(
			choices,
			async ([sourceStartMs, segmentSeconds, audio]) => {
				const fixture = {
					...fractionalFixture,
					sourceStartMs,
					segmentSeconds,
					audio,
				};
				await withRenderedFixture(
					fixture,
					signal,
					async (root, master, operations) => {
						const frames = await verifyFractionalSource(root, fixture, signal);
						const hls = await verifyHls(root, master, fixture, signal);
						const dash = await renderDash(root, fixture, operations, signal);
						await verifyDash(root, dash, fixture, hls, signal, frames);
					},
					true,
				);
			},
		),
		{
			seed,
			numRuns: 4,
			examples: [[[3003, 2.002, 1]], [[6006, 1.001, 0]], [[9009, 2.002, 0]]],
		},
	);
	context.diagnostic(
		`media seed=${seed} decoded HLS/DASH cases=4 frames per video=120`,
	);
});

test("the media oracle rejects clock shifts, redirected DASH media, and a missing cue", {
	timeout: 25_000,
}, async ({ signal }) => {
	const fixture = fractionalFixture;
	await withRenderedFixture(
		fixture,
		signal,
		async (root, master, operations) => {
			const frames = await verifyFractionalSource(root, fixture, signal);
			const hls = await verifyHls(root, master, fixture, signal);
			const captionPath = hls.text?.assetPaths[1];
			assert(captionPath);
			const caption = await readFile(captionPath, "utf8");
			const crossing = caption
				.split("\n\n")
				.find((block) => block.includes("\nFixture crosses boundary"));
			assert(crossing);
			await writeFile(
				captionPath,
				caption.replace(crossing, `NOTE Hidden crossing cue\n${crossing}`),
			);
			await assert.rejects(
				verifyHls(root, master, fixture, signal),
				/subtitle presentation time or cue content for segment 1/,
			);
			await writeFile(captionPath, caption);
			const dash = await renderDash(root, fixture, operations, signal);
			await verifyDash(root, dash, fixture, hls, signal, frames);
			const mpd = await readFile(dash, "utf8");
			const shifted = mpd.replace(
				/presentationTimeOffset="[1-9]\d*"/,
				'presentationTimeOffset="0"',
			);
			assert.notEqual(shifted, mpd);
			await writeFile(dash, shifted);
			await assert.rejects(
				verifyDash(root, dash, fixture, hls, signal, frames),
				/DASH (video|audio) segment 0 presentation time/,
			);
			const redirected = mpd.replace(
				'<AdaptationSet contentType="video">',
				'<AdaptationSet contentType="video"><BaseURL>missing/</BaseURL>',
			);
			assert.notEqual(redirected, mpd);
			await writeFile(dash, redirected);
			await assert.rejects(
				verifyDash(root, dash, fixture, hls, signal, frames),
				/DASH video fragment references/,
			);

			const zeroed = join(dirname(master), "zeroed");
			await mkdir(zeroed);
			// FFmpeg's default time base normalization resets the leading video
			// PTS even though the same original encoded frames are still present.
			await fixtureFfmpeg(
				[
					"-protocol_whitelist",
					"file,crypto",
					"-i",
					hls.video.playlist,
					"-map",
					"0:v:0",
					"-c",
					"copy",
					"-f",
					"hls",
					"-hls_segment_type",
					"fmp4",
					"-hls_playlist_type",
					"vod",
					"-hls_time",
					String(fixture.segmentSeconds),
					"-hls_segment_filename",
					join(zeroed, "segment_%d.m4s"),
					join(zeroed, "video.m3u8"),
				],
				signal,
			);
			const masterText = await readFile(master, "utf8");
			const variantUri = relative(dirname(master), hls.video.playlist);
			const rebased = masterText.replace(
				`\n${variantUri}\n`,
				"\nzeroed/video.m3u8\n",
			);
			assert.notEqual(rebased, masterText);
			await writeFile(master, rebased);
			await assert.rejects(
				verifyHls(root, master, fixture, signal),
				/video PTS at frame 0/,
			);
		},
		true,
	);
});

const examples = audioChoices.flatMap((audio) =>
	[false, true].flatMap((subtitles) =>
		[1, 2].map(
			(segmentSeconds) =>
				[{ ...plainVideo, audio, subtitles, segmentSeconds }] as [
					VodStreamingCase,
				],
		),
	),
);

test("generated HLS plays the selected source tracks and preserves media time", {
	timeout: 100_000,
}, async (context) => {
	const { signal } = context;
	const seed = 20261203;
	let checked = 0;
	const covered = new Set<string>();
	const fixture = fc.record({
		audio: fc.constantFrom(...audioChoices),
		subtitles: fc.boolean(),
		fps: fc.constantFrom(24, 25, 30),
		seconds: fc.integer({ min: 3, max: 5 }),
		segmentSeconds: fc.constantFrom(1, 2),
	});
	await fc.assert(
		fc.asyncProperty(fixture, async (value) => {
			await withRenderedFixture(value, signal, (root, master) =>
				verifyHls(root, master, value, signal),
			);
			covered.add(
				JSON.stringify([value.audio, value.subtitles, value.segmentSeconds]),
			);
			checked++;
		}),
		{ seed, numRuns: 18, examples },
	);
	assert.equal(checked, 18);
	assert.equal(covered.size, 12);
	context.diagnostic(
		"media seed=" +
			seed +
			" decoded=" +
			checked +
			" track/cadence combinations=" +
			covered.size,
	);
});

test("the media oracle rejects a playlist pointing at the wrong bytes", {
	timeout: 25_000,
}, async ({ signal }) => {
	const fixture = { ...plainVideo, audio: 1 } as const;
	await withRenderedFixture(fixture, signal, async (root, master) => {
		await verifyHls(root, master, fixture, signal);
		const audio = join(dirname(master), "audio.m3u8");
		const variant = (await parseHlsText(await readFile(master, "utf8")))
			.variants[0];
		assert(variant);
		await writeFile(
			audio,
			await readFile(join(dirname(master), variant.uri), "utf8"),
		);
		await assert.rejects(verifyHls(root, master, fixture, signal), {
			code: "PROCESS_FAILED",
		});
	});
});

for (const track of ["audio", "subtitles"] as const) {
	test(track === "audio"
		? "the media oracle rejects a timeline shift in audio"
		: "the media oracle rejects subtitle shifts and corrupted captions", {
		timeout: 25_000,
	}, async ({ signal }) => {
		const fixture = { ...plainVideo, audio: 1, subtitles: true } as const;
		await withRenderedFixture(fixture, signal, async (root, master) => {
			const directory = dirname(master);
			if (track === "audio") {
				const delayed = join(directory, "delayed");
				await mkdir(delayed);
				await fixtureFfmpeg(
					[
						"-itsoffset",
						"0.25",
						"-i",
						join(directory, "audio.m3u8"),
						"-map",
						"0:a:0",
						"-c",
						"copy",
						"-copyts",
						"-f",
						"hls",
						"-hls_segment_type",
						"fmp4",
						"-hls_playlist_type",
						"vod",
						"-hls_time",
						"2",
						"-hls_segment_filename",
						join(delayed, "segment_%d.m4s"),
						join(delayed, "audio.m3u8"),
					],
					signal,
				);
				await writeFile(
					master,
					(await readFile(master, "utf8")).replace(
						'URI="audio.m3u8"',
						'URI="delayed/audio.m3u8"',
					),
				);
			} else {
				const child = await readMediaPlaylist(
					root,
					join(dirname(master), "captions.m3u8"),
				);
				const crossing = child.assetPaths[1];
				assert(crossing);
				const captions = await readFile(crossing, "utf8");
				const changed = captions.replace(
					"\nFixture crossing continuation\n",
					"\nUnexpected continuation\n",
				);
				assert.notEqual(changed, captions);
				await writeFile(crossing, changed);
				await assert.rejects(
					verifyHls(root, master, fixture, signal),
					/subtitle presentation time or cue content for segment 1/,
				);
				await writeFile(
					crossing,
					`${captions.trimEnd()}\n\nREGION\n00:00:03.200 --> 00:00:03.500\nUnexpected cue\n\n`,
				);
				await assert.rejects(
					verifyHls(root, master, fixture, signal),
					/subtitle presentation time or cue content for segment 1/,
				);
				await writeFile(crossing, captions);
				const first = child.assetPaths[0];
				assert(first);
				await writeFile(
					first,
					(await readFile(first, "utf8")).replace("MPEGTS:0", "MPEGTS:90000"),
				);
			}
			await assert.rejects(
				verifyHls(root, master, fixture, signal),
				track === "audio" ? /audio PTS/ : /subtitle presentation time/,
			);
		});
	});
}
