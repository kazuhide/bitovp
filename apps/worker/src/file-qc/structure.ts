import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
	identifyFileQcRangeContainer,
	isStandardFileQcFrameRate,
} from "@bitovp/core";
import { z } from "zod";
import {
	FILE_QC_SINGLE_FILE_DEMUXERS,
	requireAbsoluteFileQcPath,
} from "./filter-graph";

const exec = promisify(execFile);
const nativeMediaInfo = "/usr/local/bin/bitovp-file-qc-mediainfo";
// Probes run sequentially. Leave part of the shared 512 MiB reservation
// for the parent's output buffers, JSON parsing and range bridge.
const PROBE_ADDRESS_SPACE_BYTES = 384 * 1024 ** 2;
const allowedDemuxers = new Set(FILE_QC_SINGLE_FILE_DEMUXERS.split(","));
const containerScanOrderFormats = new Set(["mov", "mxf", "matroska", "webm"]);
const fields = z.record(z.string(), z.unknown());
const ffprobeSchema = z.object({
	streams: z.array(fields).max(512),
	format: fields,
	program_version: fields.optional(),
	chapters: z.array(fields).max(1024).optional(),
});
const mediaInfoSchema = z.object({
	creatingLibrary: fields.optional(),
	media: z.object({ track: z.array(fields).max(512) }),
});

type RawFields = Record<string, unknown>;
type ScanOrder = "TFF" | "BFF" | "PROGRESSIVE";
type Ratio = { num: number; den: number };

function record(value: unknown): RawFields {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as RawFields)
		: {};
}

function checkMetadataLogBoundary(evidence: unknown): void {
	const section = record(evidence);
	const control = /[\p{Cc}\p{Cs}]/u;
	const tags = Object.entries(record(section.tags));
	// ffprobe emits IAMF annotation names as field keys in nested group sections.
	// FFmpeg prints dictionary keys, stream languages and program names directly.
	if (
		Object.keys(section).some((name) => control.test(name)) ||
		tags.some(
			([name, value]) =>
				control.test(name) ||
				(/^(language|name)$/iu.test(name) &&
					typeof value === "string" &&
					control.test(value)),
		)
	)
		throw new Error(
			"File QC cannot analyze control characters in media metadata names",
		);
	for (const key of [
		"streams",
		"chapters",
		"programs",
		"stream_groups",
		"components",
		"subcomponents",
		"pieces",
		"subpieces",
	]) {
		const entries = section[key];
		if (Array.isArray(entries)) {
			for (const entry of entries) checkMetadataLogBoundary(entry);
		}
	}
	if (section.format !== undefined) checkMetadataLogBoundary(section.format);
}

function token(value: unknown): string | null {
	return typeof value === "string" &&
		/^[A-Za-z0-9][A-Za-z0-9 .,+():;_-]{0,99}$/.test(value) &&
		!["unknown", "unspecified", "n/a"].includes(value.toLowerCase())
		? value
		: null;
}

function integer(value: unknown): number | null {
	const parsed =
		typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
	return typeof parsed === "number" &&
		Number.isSafeInteger(parsed) &&
		parsed >= 0
		? parsed
		: null;
}

function positiveInteger(value: unknown): number | null {
	return integer(value) || null;
}

function milliseconds(value: unknown): number | null {
	if (typeof value !== "string" || !/^-?\d+(?:\.\d+)?$/.test(value))
		return null;
	const result = Math.round(Number(value) * 1_000);
	return Number.isSafeInteger(result) ? result : null;
}

function reduceRatio(
	value: unknown,
	delimiter: "/" | ":",
	allowZeroNumerator = false,
): Ratio | null {
	if (typeof value !== "string") return null;
	const parts = value.split(delimiter);
	if (parts.length !== 2) return null;
	const numerator = integer(parts[0]);
	const denominator = positiveInteger(parts[1]);
	if (
		numerator === null ||
		(!allowZeroNumerator && numerator === 0) ||
		!denominator
	)
		return null;
	let a = numerator;
	let b = denominator;
	while (b > 0) [a, b] = [b, a % b];
	return { num: numerator / a, den: denominator / a };
}

function scanOrder(order: unknown, scanType?: unknown): ScanOrder | null {
	switch (order) {
		case "TFF":
		case "tt":
		case "bt":
			return "TFF";
		case "BFF":
		case "bb":
		case "tb":
			return "BFF";
		case "progressive":
		case "Progressive":
			return "PROGRESSIVE";
		default:
			return scanType === "Progressive" ? "PROGRESSIVE" : null;
	}
}

function streamId(value: unknown): number | null {
	if (typeof value !== "string") return integer(value);
	const decimal = value.match(/^(\d+)(?: \(0x[0-9a-f]+\))?$/i)?.[1];
	return /^0x[0-9a-f]+$/i.test(value)
		? integer(Number(value))
		: integer(decimal);
}

function typeTracks(
	streams: IndexedStream[],
	tracks: RawFields[],
	type: string,
) {
	const candidates = tracks.filter((track) => track["@type"] === type);
	const picks = streams.map((stream) => {
		const id = streamId(stream.id);
		const byId =
			id === null
				? []
				: candidates.filter((track) => streamId(track.ID) === id);
		if (byId.length === 1) return byId[0];
		if (byId.length > 1 || streams.length !== candidates.length)
			return undefined;
		const byOrder = candidates.filter(
			(track) =>
				integer(track.StreamOrder) === stream.index &&
				(id === null || streamId(track.ID) === null),
		);
		if (byOrder.length === 1) return byOrder[0];
		const onlyTrack = candidates.length === 1 ? candidates[0] : undefined;
		return onlyTrack && (id === null || streamId(onlyTrack.ID) === null)
			? onlyTrack
			: undefined;
	});
	return picks.map((pick) =>
		pick && picks.indexOf(pick) === picks.lastIndexOf(pick) ? pick : undefined,
	);
}

function timecode(value: unknown): string | null {
	return typeof value === "string" &&
		/^\d{2}:[0-5]\d:[0-5]\d[:;]\d{2}$/.test(value)
		? value
		: null;
}

const colorFields = {
	primaries: ["color_primaries", "colour_primaries"],
	transfer: ["color_transfer", "transfer_characteristics"],
	matrix: ["color_space", "matrix_coefficients"],
	range: ["color_range", "colour_range"],
} as const;

function comparableColor(value: string) {
	return value.toLowerCase().replaceAll(/[ ._-]/g, "");
}

function colorSources(value: unknown): string[] {
	return typeof value === "string" ? value.split(/\s*\/\s*/) : [];
}

function colorEvidence(stream: RawFields, media: RawFields) {
	return Object.fromEntries(
		Object.entries(colorFields).map(([attribute, [probeField, mediaField]]) => {
			const current = token(media[mediaField]);
			const original = token(media[`${mediaField}_Original`]);
			const source = colorSources(media[`${mediaField}_Source`]);
			const originalSource = colorSources(
				media[`${mediaField}_Original_Source`],
			);
			const container = source.includes("Container")
				? current
				: originalSource.includes("Container")
					? original
					: null;
			const bitstream = source.includes("Stream")
				? current
				: originalSource.includes("Stream")
					? original
					: null;
			return [
				attribute,
				{
					ffprobe: token(stream[probeField]),
					container,
					bitstream,
					matches:
						container && bitstream
							? comparableColor(container) === comparableColor(bitstream)
							: null,
				},
			];
		}),
	);
}

function commercialFormat(fields: RawFields): string | null {
	return (
		token(fields.Format_Commercial_IfAny) ??
		token(fields.Format_Commercial) ??
		token(fields.Format)
	);
}

const audioFormatFields = [
	"Format",
	"Format_Commercial",
	"Format_Commercial_IfAny",
] as const;

function audioFormats(track: RawFields): string[] {
	return audioFormatFields
		.map((field) => token(track[field]))
		.filter((value): value is string => value !== null);
}

function hasDolbyE(track: RawFields): boolean {
	return audioFormatFields.some((field) => {
		const value = track[field];
		return (
			typeof value === "string" &&
			/^Dolby E(?:$|\s*\(|\s*\/)/iu.test(value.trim())
		);
	});
}

function canCarryDolbyE(codec: string | null): boolean {
	return (
		codec === null ||
		codec === "dolby_e" ||
		codec === "s302m" ||
		codec.startsWith("pcm_")
	);
}

function dolbyEStatus(
	codec: string | null,
	media: RawFields,
	unresolvedDolbyE: boolean,
): boolean | null {
	if (codec === "dolby_e" || hasDolbyE(media)) return true;
	const formats = audioFormats(media);
	if (codec === null || formats.length === 0) return null;
	// PCM transport may contain Dolby E. Require a compatible payload
	// identification with no unassigned Dolby E observation.
	if (
		canCarryDolbyE(codec) &&
		(unresolvedDolbyE ||
			!formats.every((format) => /^(?:Linear )?PCM(?:$|[ (])/iu.test(format)))
	)
		return null;
	return false;
}

function staticHdrMetadata(stream: RawFields) {
	const sides = Array.isArray(stream.side_data_list)
		? stream.side_data_list.map(record)
		: [];
	const display = sides.find(
		({ side_data_type }) => side_data_type === "Mastering display metadata",
	);
	const light = sides.find(
		({ side_data_type }) => side_data_type === "Content light level metadata",
	);
	const chromaticity = (x: unknown, y: unknown) => ({
		x: reduceRatio(x, "/"),
		y: reduceRatio(y, "/"),
	});
	return {
		masteringDisplay: display
			? {
					red: chromaticity(display.red_x, display.red_y),
					green: chromaticity(display.green_x, display.green_y),
					blue: chromaticity(display.blue_x, display.blue_y),
					whitePoint: chromaticity(
						display.white_point_x,
						display.white_point_y,
					),
					minLuminance: reduceRatio(display.min_luminance, "/", true),
					maxLuminance: reduceRatio(display.max_luminance, "/"),
				}
			: null,
		contentLightLevel: light
			? {
					maxCll: integer(light.max_content),
					maxFall: integer(light.max_average),
				}
			: null,
	};
}

type IndexedStream = RawFields & { index: number };

function summarizeStream(stream: IndexedStream) {
	return {
		index: stream.index,
		codec: token(stream.codec_name),
		profile: token(stream.profile),
		startMs: milliseconds(stream.start_time),
		durationMs: milliseconds(stream.duration),
		timeBase: reduceRatio(stream.time_base, "/"),
		declaredFrameCount: integer(stream.nb_frames),
		language: token(record(stream.tags).language),
	};
}

// Keep the second probe's conflicting count private to the live scan. The
// normalized v2 probe, persisted profile and exported report stay byte-identical.
const disputedChannels = new WeakSet<object>();
export function hasFileQcChannelConflict(track: object) {
	return disputedChannels.has(track);
}

/**
 * ffprobe owns stream indices and rational timing. MediaInfo evidence is used
 * only for tracks independently identified in both reports.
 */
export function normalizeFileQcStructure(
	ffprobe: unknown,
	mediaInfo: unknown | null,
	options: { requireRangeContainer?: boolean } = {},
) {
	const ff = ffprobeSchema.parse(ffprobe);
	const mi = mediaInfo === null ? null : mediaInfoSchema.parse(mediaInfo);
	const tracks = mi?.media.track ?? [];
	const general = tracks.find((track) => track["@type"] === "General") ?? {};
	const formats = token(ff.format.format_name)?.split(",") ?? [];
	const originalIsBitstream = formats.some((format) =>
		containerScanOrderFormats.has(format),
	);
	const containerOrderIsTemporal = formats.includes("mxf");

	const indices = new Set<number>();
	const streams = ff.streams
		.map((stream) => {
			const index = integer(stream.index);
			if (index === null || indices.has(index))
				throw new Error("Invalid ffprobe stream index");
			indices.add(index);
			return { ...stream, index } as IndexedStream;
		})
		.sort((a, b) => a.index - b.index);
	const videoStreams = streams.filter(
		(stream) => stream.codec_type === "video",
	);
	const audioStreams = streams.filter(
		(stream) => stream.codec_type === "audio",
	);
	// A contractual zero is a positive assertion. An empty ffprobe stream list,
	// an incomplete MediaInfo inventory or contradictory counts cannot prove it.
	const miAudio = tracks.filter((track) => track["@type"] === "Audio").length;
	const miVideo = tracks.filter((track) => track["@type"] === "Video").length;
	const corroboratedCount =
		mi &&
		general["@type"] === "General" &&
		miVideo === videoStreams.length &&
		miAudio === audioStreams.length &&
		(miAudio > 0 ||
			videoStreams.some(
				(stream) => integer(record(stream.disposition).attached_pic) !== 1,
			)) &&
		(general.AudioCount === undefined ||
			integer(general.AudioCount) === miAudio) &&
		(general.VideoCount === undefined ||
			integer(general.VideoCount) === miVideo);
	const videoMatches = typeTracks(videoStreams, tracks, "Video");
	const audioMatches = typeTracks(audioStreams, tracks, "Audio");
	const mediaInfoFormat = token(general.Format);
	const rangeContainer = options.requireRangeContainer
		? normalizeRangeContainer(
				ff.format,
				formats,
				general,
				mediaInfoFormat,
				audioStreams,
				audioMatches,
			)
		: {};
	const unresolvedDolbyE = tracks.some((track) => {
		if (track["@type"] !== "Audio" || !hasDolbyE(track)) return false;
		const match = audioStreams[audioMatches.indexOf(track)];
		return !match || !canCarryDolbyE(token(match.codec_name));
	});
	const timecodeTracks = tracks.flatMap((track) => {
		const first = timecode(track.TimeCode_FirstFrame);
		const last = timecode(track.TimeCode_LastFrame);
		return first || last
			? [{ first, last, source: token(track.TimeCode_Source) }]
			: [];
	});

	return {
		tools: {
			ffprobeVersion: token(ff.program_version?.version),
			mediaInfoVersion: token(mi?.creatingLibrary?.version),
			mediaInfoAvailable: mi !== null,
		},
		container: {
			formats,
			...(corroboratedCount ? { audioStreamCount: miAudio } : {}),
			mediaInfoFormat,
			formatProfile: token(general.Format_Profile),
			startMs: milliseconds(ff.format.start_time),
			durationMs: milliseconds(ff.format.duration),
			sizeBytes: integer(ff.format.size),
			bitRate: integer(ff.format.bit_rate),
			...rangeContainer,
		},
		video: videoStreams.map((stream, ordinal) => {
			const media = videoMatches[ordinal] ?? {};
			const frameRate = reduceRatio(stream.avg_frame_rate, "/");
			const nominalFrameRate = reduceRatio(stream.r_frame_rate, "/");
			const ffprobeScanOrder = scanOrder(stream.field_order);
			const order = scanOrder(media.ScanOrder, media.ScanType);
			const originalOrder = scanOrder(
				media.ScanOrder_Original,
				media.ScanType_Original,
			);
			// MediaInfo retains the MOV fiel, MXF descriptor, or Matroska
			// FieldOrder value and puts differing essence in the Original fields.
			// Attribution requires a known container and paired observations.
			const hasOriginal =
				token(media.ScanOrder_Original) !== null ||
				token(media.ScanType_Original) !== null;
			let containerScanOrder: ScanOrder | null = null;
			if (originalIsBitstream && hasOriginal) {
				if (containerOrderIsTemporal || order === "PROGRESSIVE") {
					containerScanOrder = order;
				} else {
					// MOV and Matroska primary parity is stored order. A mixed
					// ffprobe value retains both demuxer-declared parities.
					// Same-order values can originate in codec probing.
					if (
						(stream.field_order === "tb" && order === "TFF") ||
						(stream.field_order === "bt" && order === "BFF")
					) {
						containerScanOrder = ffprobeScanOrder;
					}
				}
			}
			const bitstreamScanOrder = originalIsBitstream ? originalOrder : null;
			return {
				...summarizeStream(stream),
				attachedPicture: integer(record(stream.disposition).attached_pic) === 1,
				width: integer(stream.width),
				height: integer(stream.height),
				pixelFormat: token(stream.pix_fmt),
				sampleAspectRatio: reduceRatio(stream.sample_aspect_ratio, ":"),
				displayAspectRatio: reduceRatio(stream.display_aspect_ratio, ":"),
				frameRate,
				nominalFrameRate,
				standardFrameRate: frameRate
					? isStandardFileQcFrameRate(frameRate)
					: null,
				frameRateMode: token(media.FrameRate_Mode),
				ffprobeScanOrder,
				containerScanOrder,
				bitstreamScanOrder,
				scanType: token(media.ScanType),
				scanStorage: token(media.ScanType_StoreMethod),
				scanOrderMatchesContainer:
					containerScanOrder && bitstreamScanOrder
						? containerScanOrder === bitstreamScanOrder
						: null,
				color: colorEvidence(stream, media),
				hdr: staticHdrMetadata(stream),
			};
		}),
		audio: audioStreams.map((stream, ordinal) => {
			const media = audioMatches[ordinal] ?? {};
			const codec = token(stream.codec_name);
			const format = commercialFormat(media);
			const isDolbyE = dolbyEStatus(codec, media, unresolvedDolbyE);
			const track = {
				...summarizeStream(stream),
				channels: integer(stream.channels),
				sampleRate: integer(stream.sample_rate),
				channelLayout: token(stream.channel_layout),
				bitDepth:
					positiveInteger(stream.bits_per_raw_sample) ??
					positiveInteger(stream.bits_per_sample) ??
					positiveInteger(media.BitDepth),
				format,
				isDolbyE,
				hasAtmos: format === null ? null : /\bAtmos\b/i.test(format),
				bitRateMode: token(media.BitRate_Mode),
				skipAudioAnalysis:
					isDolbyE === true ||
					(isDolbyE === null && (unresolvedDolbyE || canCarryDolbyE(codec))),
			};
			const corroborated = positiveInteger(media.Channels);
			if (
				corroborated !== null &&
				track.channels !== null &&
				track.channels !== corroborated
			)
				disputedChannels.add(track);
			return track;
		}),
		text: streams
			.filter((stream) => stream.codec_type === "subtitle")
			.map(summarizeStream),
		other: streams
			.filter(
				(stream) =>
					!["video", "audio", "subtitle"].includes(String(stream.codec_type)),
			)
			.map(summarizeStream),
		timecode: {
			container: timecode(record(ff.format.tags).timecode),
			tmcdTracks: streams
				.filter(
					(stream) =>
						stream.codec_type === "data" && stream.codec_tag_string === "tmcd",
				)
				.map((stream) => ({
					index: stream.index,
					first: timecode(record(stream.tags).timecode),
				})),
			ffprobeTracks: streams.flatMap((stream) => {
				const first = timecode(record(stream.tags).timecode);
				return first ? [{ index: stream.index, first }] : [];
			}),
			mediaInfoTracks: timecodeTracks,
		},
		chapters: (ff.chapters ?? []).map((chapter) => ({
			startMs: milliseconds(chapter.start_time),
			endMs: milliseconds(chapter.end_time),
		})),
		unresolvedDolbyE,
	};
}

function normalizeRangeContainer(
	format: RawFields,
	formats: string[],
	general: RawFields,
	mediaInfoFormat: string | null,
	audioStreams: IndexedStream[],
	audioMatches: (RawFields | undefined)[],
) {
	const tags = record(format.tags);
	const legacyQuickTimePcmTag = audioStreams.find((stream, ordinal) => {
		const id = streamId(stream.id);
		const media = audioMatches[ordinal];
		const entry = stream.codec_tag_string;
		return (
			id !== null &&
			streamId(media?.ID) === id &&
			media?.Format === "PCM" &&
			media.CodecID === entry &&
			((entry === "sowt" && stream.codec_name === "pcm_s16le") ||
				(entry === "twos" && stream.codec_name === "pcm_s16be"))
		);
	})?.codec_tag_string;
	const proof = identifyFileQcRangeContainer({
		formats,
		mediaInfoFormat,
		rangeEvidence: {
			ffprobeMajorBrand: tags.major_brand ?? null,
			mediaInfoMajorBrand: general.CodecID ?? null,
			ffprobeCompatibleBrands: tags.compatible_brands ?? null,
			mediaInfoCompatibleBrands:
				typeof general.CodecID_Compatible === "string"
					? general.CodecID_Compatible.split("/")
					: (general.CodecID_Compatible ?? null),
			mediaInfoProfile: general.Format_Profile ?? null,
			legacyQuickTimePcmTag: legacyQuickTimePcmTag ?? null,
		},
	});
	if (!proof) {
		throw new Error(
			"File QC requires a confirmed MOV or MP4 container for range inspection",
		);
	}
	return { rangeFamily: proof.family, rangeEvidence: proof.evidence };
}

export type NormalizedStructuralProbe = ReturnType<
	typeof normalizeFileQcStructure
>;

type FileQcProbeOptions = {
	ffprobePath?: string;
	/** Trusted executable enforcing MediaInfo's staged-file and resource limits. */
	mediaInfoPath?: string;
	signal?: AbortSignal;
};

async function executeStructureProbe(
	binary: string,
	argv: string[],
	tool: "ffprobe" | "MediaInfo",
	signal?: AbortSignal,
	optional = false,
) {
	try {
		signal?.throwIfAborted();
		// Legacy launcher names need the worker's search path. Absolute paths
		// (including FILE_QC_BIN_DIR) need no environment at all.
		const launcherEnv =
			!binary.includes("/") && process.env.PATH !== undefined
				? { PATH: process.env.PATH }
				: {};
		const execution = exec(binary, argv, {
			timeout: 60_000,
			killSignal: "SIGKILL",
			maxBuffer: 4 * 1024 * 1024,
			encoding: "utf8",
			env: tool === "MediaInfo" ? launcherEnv : undefined,
		});
		const { child } = execution;
		const closed = new Promise<void>((resolve) => {
			child.once("close", () => resolve());
		});
		// execFile's killSignal applies to timeout and buffer limits. Cancel
		// these read-only probes directly and wait for the child and its pipes.
		const abort = () => {
			child.stdout?.destroy();
			child.stderr?.destroy();
			child.kill("SIGKILL");
		};
		signal?.addEventListener("abort", abort, { once: true });
		try {
			if (signal?.aborted) abort();
			const result = await execution.finally(() => closed);
			signal?.throwIfAborted();
			return JSON.parse(result.stdout) as unknown;
		} finally {
			signal?.removeEventListener("abort", abort);
		}
	} catch (error) {
		signal?.throwIfAborted();
		if (optional && (error as NodeJS.ErrnoException).code === "ENOENT")
			return null;
		throw new Error(`${tool} did not produce usable structural evidence`);
	}
}

async function readFfprobeStructure(
	input: string,
	inputOptions: string[],
	options: FileQcProbeOptions,
) {
	let binary = options.ffprobePath ?? process.env.FFPROBE_PATH ?? "ffprobe";
	let argv = [
		"-v",
		"error",
		"-threads",
		"1",
		...inputOptions,
		"-of",
		"json",
		"-show_program_version",
		"-show_format",
		"-show_streams",
		"-show_chapters",
		"-show_programs",
		"-show_stream_groups",
		input,
	];
	if (process.platform === "linux") {
		argv = [`--as=${PROBE_ADDRESS_SPACE_BYTES}`, "--", binary, ...argv];
		binary = "/usr/bin/prlimit";
	}
	const output = await executeStructureProbe(
		binary,
		argv,
		"ffprobe",
		options.signal,
	);
	checkMetadataLogBoundary(output);
	const ffprobe = ffprobeSchema.parse(output);
	const formats = token(ffprobe.format.format_name)?.split(",") ?? [];
	if (!formats.some((format) => allowedDemuxers.has(format))) {
		throw new Error(
			"ffprobe did not identify a supported single-file container",
		);
	}
	return ffprobe;
}

/** Only the bounded loopback bridge may serve the first, MOV-family range probe. */
export async function inspectFileQcRangeStructure(
	loopbackUrl: string,
	options: Pick<FileQcProbeOptions, "ffprobePath" | "signal">,
	readMediaInfo: () => Promise<unknown>,
): Promise<NormalizedStructuralProbe> {
	if (!/^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}\/\d+$/u.test(loopbackUrl)) {
		throw new Error("File QC requires a registered loopback range source");
	}
	const ffprobe = await readFfprobeStructure(
		loopbackUrl,
		[
			"-protocol_whitelist",
			"http,tcp",
			"-http_proxy",
			"",
			"-format_whitelist",
			"mov",
			"-max_alloc",
			"67108864",
			"-rw_timeout",
			"15000000",
			"-probesize",
			"8388608",
			"-analyzeduration",
			"5000000",
			"-enable_drefs",
			"0",
			"-use_absolute_path",
			"0",
		],
		options,
	);
	return normalizeFileQcStructure(ffprobe, await readMediaInfo(), {
		requireRangeContainer: true,
	});
}

export async function inspectFileQcStructure(
	inputPath: string,
	options: FileQcProbeOptions = {},
): Promise<NormalizedStructuralProbe> {
	const localInput = requireAbsoluteFileQcPath(inputPath);
	const ffprobe = await readFfprobeStructure(
		localInput,
		[
			"-protocol_whitelist",
			"file",
			"-format_whitelist",
			FILE_QC_SINGLE_FILE_DEMUXERS,
		],
		options,
	);
	// A successful allowlisted probe must precede even the confined parser.
	// The override, if set, is a trusted launcher with the same confinement.
	const mediaInfo = await executeStructureProbe(
		options.mediaInfoPath ?? process.env.MEDIAINFO_PATH ?? nativeMediaInfo,
		["--Output=JSON", "--Full", localInput],
		"MediaInfo",
		options.signal,
		true,
	);
	return normalizeFileQcStructure(ffprobe, mediaInfo);
}
