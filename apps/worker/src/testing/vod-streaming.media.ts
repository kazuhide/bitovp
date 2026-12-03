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
import { parseHlsText } from "../verify/adapters";
import {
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

// Translate this small subset of compiled BitOVP operations into local FFmpeg
// executions. The muxer writes the bytes, independently of the HLS references
// from the compiler. A wrong segmentPath cannot be repaired by this adapter.
async function renderHls(
	root: string,
	fixture: VodStreamingCase,
	signal: AbortSignal,
) {
	const plan = streamingFixturePlan(fixture, fixtureLocation);
	assert.deepEqual(
		validatePlan(plan).filter((issue) => issue.level === "error"),
		[],
	);
	const operations = compilePlan(plan);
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
				`#EXT-X-TARGETDURATION:${cadence}`,
			];
			for (let start = 0; start < fixture.seconds; start += cadence) {
				const name = segmentNaming.replace("%number%", String(start / cadence));
				const chunk = cues.filter((cue) => {
					const time = Date.parse(`1970-01-01T${cue.slice(0, 12)}Z`) / 1_000;
					return time >= start && time < start + cadence;
				});
				await writeFile(
					localPath(root, name, directory),
					"WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:0\n\n" +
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
								String(cadence * numberField(codec, "rate")),
							]
						: ["-c:a", "aac", "-ar", String(numberField(codec, "rate"))]),
					`-b:${video ? "v" : "a"}`,
					String(numberField(codec, "bitrate")),
					"-f",
					"hls",
					"-hls_segment_type",
					"fmp4",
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

async function readChildren(root: string, master: string, uri: string) {
	const playlist = localPath(root, uri, dirname(master));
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

async function probeHlsTrack(
	playlist: string,
	entries: string,
	signal: AbortSignal,
) {
	const { stdout } = await runMediaProcess(
		"ffprobe",
		[
			"-v",
			"error",
			"-cpucount",
			"2",
			"-protocol_whitelist",
			"file,crypto",
			"-show_frames",
			"-show_streams",
			"-show_entries",
			entries,
			"-of",
			"json",
			playlist,
		],
		{ timeoutMs: 15_000, maxOutputBytes: 1_000_000, signal },
	);
	return JSON.parse(stdout) as {
		streams: {
			codec_name: string;
			codec_type: string;
			width?: number;
			height?: number;
			sample_rate?: string;
		}[];
		frames: { best_effort_timestamp_time: string; nb_samples?: number }[];
	};
}

function timestampMs(value: string) {
	const milliseconds = Date.parse(`1970-01-01T${value}Z`);
	assert(Number.isFinite(milliseconds), `Invalid fixture timestamp ${value}`);
	return milliseconds;
}

async function verifyHls(
	root: string,
	masterPath: string,
	fixture: VodStreamingCase,
	signal: AbortSignal,
) {
	const { audio, subtitles, fps, seconds, segmentSeconds } = fixture;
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

	const video = await readChildren(root, masterPath, variant.uri);
	assert(video.child.mapUri);
	assert.equal(video.durations.length, Math.ceil(seconds / segmentSeconds));
	for (const [index, duration] of video.durations.entries())
		near(
			duration,
			Math.min(segmentSeconds, seconds - index * segmentSeconds),
			0.001,
			"video segment length",
		);
	const info = await probeHlsTrack(
		video.playlist,
		"stream=codec_name,codec_type,width,height:frame=best_effort_timestamp_time",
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
	assert.equal(info.frames.length, seconds * fps);
	for (const [i, frame] of info.frames.entries())
		near(
			Number(frame.best_effort_timestamp_time),
			i / fps,
			0.001,
			`video PTS at frame ${i}`,
		);

	if (audio !== false) {
		const row = master.media.find(
			(row) => row.type === "AUDIO" && row.groupId === variant.audio,
		);
		assert(row?.uri);
		const selected = await readChildren(root, masterPath, row.uri);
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
		near(samples.length / 16_000, seconds, 0.07, "decoded audio duration");
		for (const from of [0.25, seconds - 0.75]) {
			const first = Math.round(from * 8000) * 2;
			const end = first + 8000;
			let crossings = 0;
			for (let i = first + 2; i < end; i += 2)
				if (samples.readInt16LE(i - 2) < 0 !== samples.readInt16LE(i) < 0)
					crossings++;
			near(crossings, fixtureFrequencies[audio], 5, "decoded audio frequency");
		}
		const probe = await probeHlsTrack(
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
		const videoStart = Number(info.frames[0]?.best_effort_timestamp_time);
		let audioTime = videoStart;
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
		near(audioTime - videoStart, seconds, 0.07, "audio presentation duration");
	}
	if (subtitles) {
		const row = master.media.find(
			(row) => row.type === "SUBTITLES" && row.groupId === variant.subtitles,
		);
		assert.equal(row?.language, "en");
		assert(row?.uri);
		const text = await readChildren(root, masterPath, row.uri);
		assert.equal(text.child.mapUri, undefined);
		assert.deepEqual(text.durations, video.durations);
		const expected = fixtureCaptions(fixture);
		for (const [i, asset] of text.assetPaths.entries()) {
			const content = await readFile(asset, "utf8");
			assert(content.startsWith("WEBVTT\n"));
			const timing = /^X-TIMESTAMP-MAP=LOCAL:([\d:.]+),MPEGTS:(\d+)$/m.exec(
				content,
			);
			assert(timing?.[1] && timing[2], "Fixture WebVTT timestamp map");
			const offsetMs = Number(timing[2]) / 90 - timestampMs(timing[1]);
			const cues = [
				...content.matchAll(/^([\d:.]+) --> ([\d:.]+)\n(.+)$/gm),
			].map(([, start, end, cueText]) => {
				assert(start && end);
				return {
					startMs: timestampMs(start) + offsetMs,
					endMs: timestampMs(end) + offsetMs,
					text: cueText,
				};
			});
			assert.deepEqual(
				cues,
				expected.filter(
					(cue) => Math.floor(cue.startMs / (segmentSeconds * 1000)) === i,
				),
				`subtitle presentation time or cue content for segment ${i}`,
			);
		}
	}
}

async function withRenderedFixture(
	fixture: VodStreamingCase,
	signal: AbortSignal,
	check: (root: string, master: string) => Promise<void>,
) {
	const root = await mkdtemp(join(tmpdir(), "bitovp-vod-streaming-"));
	try {
		const sourceDir = join(root, fixtureLocation.prefix);
		await mkdir(sourceDir);
		await writeStreamingFixture(sourceDir, fixture, signal);
		await check(root, await renderHls(root, fixture, signal));
	} finally {
		await rm(root, { force: true, recursive: true });
	}
}

const audioChoices = [false, 0, 1] as const;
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
	test(`the media oracle rejects a timeline shift in ${track}`, {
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
				const child = await readChildren(root, master, "captions.m3u8");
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
