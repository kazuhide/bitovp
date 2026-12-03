import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { encodingPlanSchema } from "@bitovp/core";
import { runMediaProcess } from "../library-editing/process";

export type VodStreamingCase = {
	audio: false | 0 | 1;
	subtitles: boolean;
	fps: number;
	seconds: number;
	segmentSeconds: number;
	sourceStartMs?: number;
};

export const fixtureFrequencies = [440, 880] as const;
export const fixtureAudioDelayMs = [128, 256] as const;

export function fixtureCaptions(fixture: VodStreamingCase) {
	const boundary = Math.round(fixture.segmentSeconds * 1000);
	return [
		{ startMs: 250, endMs: 750, text: "Fixture start" },
		{
			startMs: boundary - 200,
			endMs: boundary,
			text: "Fixture ends at boundary",
		},
		{
			startMs: boundary - 125,
			endMs: boundary + 125,
			text: "Fixture crosses boundary\nFixture crossing continuation",
		},
		{
			startMs: boundary,
			endMs: boundary + 200,
			text: "Fixture starts at boundary",
		},
		{
			startMs: boundary + 250,
			endMs: boundary + 750,
			text: "Fixture after boundary",
		},
	];
}

function vttTimestamp(milliseconds: number) {
	return new Date(milliseconds).toISOString().slice(11, 23);
}

export function fixtureWebVtt(cues: ReturnType<typeof fixtureCaptions>) {
	return [
		"WEBVTT",
		"",
		...cues.flatMap(({ startMs, endMs, text }) => [
			`${vttTimestamp(startMs)} --> ${vttTimestamp(endMs)}`,
			text,
			"",
		]),
		"",
	].join("\n");
}

export function fixtureFfmpeg(args: readonly string[], signal?: AbortSignal) {
	// Match the CPU quota inside the media job. Each lavfi input has its own pool.
	return runMediaProcess(
		"ffmpeg",
		["-v", "error", "-nostdin", "-cpucount", "2", ...args],
		{
			timeoutMs: 15_000,
			maxOutputBytes: 1_000_000,
			signal,
		},
	);
}

export async function writeStreamingFixture(
	directory: string,
	fixture: VodStreamingCase,
	signal?: AbortSignal,
) {
	const { fps, seconds, audio, sourceStartMs } = fixture;
	const source = join(directory, "source.mp4");
	await fixtureFfmpeg(
		[
			"-f",
			"lavfi",
			"-i",
			`testsrc2=size=160x90:rate=${fps}:duration=${seconds}`,
			...(audio === false
				? []
				: fixtureFrequencies.flatMap((frequency, index) => {
						const delay = sourceStartMs
							? (fixtureAudioDelayMs[index] ?? 0) / 1000
							: 0;
						return [
							...(delay ? ["-itsoffset", String(delay)] : []),
							"-f",
							"lavfi",
							"-i",
							`sine=frequency=${frequency}:sample_rate=48000:duration=${(seconds - delay).toFixed(3)}`,
						];
					})),
			"-map",
			"0:v:0",
			...(audio === false
				? []
				: ["-map", "1:a:0", "-map", "2:a:0", "-c:a", "aac", "-b:a", "96k"]),
			"-c:v",
			"libx264",
			"-threads:v",
			"1",
			"-preset",
			"ultrafast",
			"-pix_fmt",
			"yuv420p",
			"-movflags",
			"+faststart",
			...(sourceStartMs
				? [
						"-output_ts_offset",
						String(sourceStartMs / 1000),
						"-movie_timescale",
						"48000",
					]
				: []),
			source,
		],
		signal,
	);
	if (fixture.subtitles)
		await writeFile(
			join(directory, "captions.vtt"),
			fixtureWebVtt(fixtureCaptions(fixture)),
		);
}

export function streamingFixturePlan(
	fixture: VodStreamingCase,
	{
		accountId,
		bucket,
		credentialId,
		prefix,
		name,
		includeDash = false,
	}: {
		accountId: string;
		bucket: string;
		credentialId: string;
		prefix: string;
		name: string;
		includeDash?: boolean;
	},
) {
	const { audio, subtitles, fps, segmentSeconds } = fixture;
	const destination = (path: string) => ({
		outputKey: "origin",
		path: prefix + path,
		acl: "PRIVATE",
	});
	const fmp4 = (streamKey: string) => ({
		key: `${streamKey}-mux`,
		kind: "FMP4",
		streamKey,
		segmentLength: segmentSeconds,
		destination: destination(`${streamKey}/`),
	});
	const ingest = (key: string, selectionMode: string, position: number) => ({
		key,
		inputKey: "source",
		inputPath: `${prefix}source.mp4`,
		selectionMode,
		position,
	});
	return encodingPlanSchema.parse({
		planVersion: 1,
		name,
		bitmovin: {
			accountId,
			cloudRegion: "GOOGLE_EUROPE_WEST_1",
			encoderVersion: "STABLE",
		},
		inputs: [{ key: "source", kind: "GCS", credentialId, bucket }],
		outputs: [{ key: "origin", kind: "GCS", credentialId, bucket }],
		ingest: [
			ingest("source-video", "VIDEO_RELATIVE", 0),
			...(audio === false
				? []
				: [ingest("source-audio", "AUDIO_RELATIVE", audio)]),
		],
		fileStreams: subtitles
			? [
					{
						key: "source-text",
						inputKey: "source",
						inputPath: `${prefix}captions.vtt`,
						fileType: "WEBVTT",
					},
				]
			: [],
		renditions: [
			{
				key: "video",
				codec: "H264",
				ingestKey: "source-video",
				width: 160,
				height: 90,
				rate: fps,
				bitrate: 300_000,
				profile: "HIGH",
				presetConfiguration: "VOD_STANDARD",
				mode: "STANDARD",
			},
			...(audio === false
				? []
				: [
						{
							key: "audio",
							codec: "AAC",
							ingestKey: "source-audio",
							bitrate: 96_000,
							rate: 48_000,
							channelLayout: "MONO",
							hlsMedia: {
								name: "Fixture tone",
								groupId: "original",
								uri: "audio.m3u8",
							},
						},
					]),
			...(subtitles
				? [
						{
							key: "text",
							codec: "WEBVTT",
							ingestKey: "source-text",
							language: "en",
							label: "Fixture captions",
							groupId: "captions",
							uri: "captions.m3u8",
						},
					]
				: []),
		],
		muxings: [
			fmp4("video"),
			...(audio === false ? [] : [fmp4("audio")]),
			...(subtitles
				? [
						{
							key: "text-mux",
							kind: "CHUNKED_TEXT",
							streamKey: "text",
							segmentLength: segmentSeconds,
							destination: destination("text/"),
						},
					]
				: []),
		],
		manifests: [
			{
				key: "hls",
				kind: "HLS",
				manifestName: "stream.m3u8",
				audioGroupId: "original",
				destination: destination(""),
			},
			...(includeDash
				? [
						{
							key: "dash",
							kind: "DASH",
							manifestName: "stream.mpd",
							representationType: "TIMELINE",
							destination: destination(""),
						},
					]
				: []),
		],
		generation: { timing: "POST_ENCODING" },
	});
}
