import { extname } from "node:path";
import {
	avcDeviceArgs,
	remediationStreamIndexSchema as indexSchema,
	isLocalGpuEnabled,
	type RemediationLoudnessRecipe as LoudnessRecipe,
	remediationLoudnessRecipeSchema as loudnessRecipeSchema,
	type RemediationRecipe,
	remediationRecipeSchema,
	resolveAvcHardware,
	remediationTimecodePattern as timecodePattern,
} from "@bitovp/core";
import { localGpuAllowsRemediation } from "@bitovp/core/local-gpu";
import { z } from "zod";
import {
	FILE_QC_SINGLE_FILE_DEMUXERS,
	requireAbsoluteFileQcPath,
} from "./filter-graph";
import {
	canonicalAvcPixelFormat,
	planRemediationAvc,
	type RemediationAvcTarget,
	remediationAvcRange,
} from "./remediation-avc";
import {
	createRemediationCadenceReader,
	type RemediationTelecineEvidence,
} from "./remediation-cadence";
import {
	conflictsWithScanType,
	needsDecodedOrder,
	remediationOrders,
} from "./remediation-decoded-video";
import type { NormalizedStructuralProbe } from "./structure";

export { type RemediationRecipe, remediationRecipeSchema } from "@bitovp/core";

/** A local file staged and structurally probed by the worker. */
export type VerifiedRemediationInput = {
	path: string;
	structure: NormalizedStructuralProbe;
};

const cadenceInputs = new WeakMap<
	RemediationTelecineEvidence,
	VerifiedRemediationInput
>();

const statsSchema = z.strictObject({
	inputI: z.number().min(-99).max(0),
	inputTruePeak: z.number().min(-99).max(99),
	inputLra: z.number().min(0).max(99),
	inputThreshold: z.number().min(-99).max(0),
	targetOffset: z.number().min(-99).max(99),
});
export type RemediationLoudnessStats = z.infer<typeof statsSchema>;

function numericLoudnessMetric(value: unknown): number {
	if (typeof value === "string" && /^-?\d{1,3}(?:\.\d{1,6})?$/u.test(value))
		return Number(value);
	if (typeof value === "number") return value;
	return Number.NaN;
}

/** Recover the one named filter's summary. Silence-only infinities cannot drive pass two. */
export function parseRemediationLoudnessStats(
	stderr: string,
): RemediationLoudnessStats {
	const marker =
		/^\[loudnorm@remediation @ 0x[0-9a-f]+\] \[info\][ \t]*\r?$/gimu;
	const reports = [...stderr.matchAll(marker)];
	if (reports.length !== 1)
		throw new Error("Expected one loudness measurement from FFmpeg");
	const report = reports[0];
	if (!report) throw new Error("Expected one loudness measurement from FFmpeg");
	const tail = stderr.slice(
		report.index + report[0].length,
		report.index + 4096,
	);
	const body = /^\n?\s*(\{[^{}]+\})/u.exec(tail)?.[1];
	if (!body) throw new Error("Invalid FFmpeg loudness measurement");
	let values: Record<string, unknown>;
	try {
		values = JSON.parse(body) as Record<string, unknown>;
	} catch {
		throw new Error("Invalid FFmpeg loudness measurement");
	}
	const parsed = statsSchema.safeParse({
		inputI: numericLoudnessMetric(values.input_i),
		inputTruePeak: numericLoudnessMetric(values.input_tp),
		inputLra: numericLoudnessMetric(values.input_lra),
		inputThreshold: numericLoudnessMetric(values.input_thresh),
		targetOffset: numericLoudnessMetric(values.target_offset),
	});
	if (!parsed.success)
		throw new Error("FFmpeg did not measure finite loudness");
	return parsed.data;
}

function inputArgs(path: string, threads: number): string[] {
	return [
		"-threads",
		String(threads),
		"-protocol_whitelist",
		"file",
		"-format_whitelist",
		FILE_QC_SINGLE_FILE_DEMUXERS,
		"-i",
		path,
	];
}

function commandPrefix(threads: number): string[] {
	z.int().min(1).max(64).parse(threads);
	return [
		"-hide_banner",
		"-n",
		"-nostdin",
		"-nostats",
		"-loglevel",
		"repeat+level+info",
		"-progress",
		"pipe:1",
		"-filter_threads",
		String(threads),
	];
}

function command(args: string[], localPaths: ReadonlyMap<string, string>) {
	return {
		args,
		redactedArgv: args.map((argument) => localPaths.get(argument) ?? argument),
	};
}

type Video = NormalizedStructuralProbe["video"][number];
type Audio = NormalizedStructuralProbe["audio"][number];

function allStreams({ structure }: VerifiedRemediationInput) {
	const streams = [
		...structure.video,
		...structure.audio,
		...structure.text,
		...structure.other,
	];
	const indices = streams.map(({ index }) => indexSchema.parse(index));
	if (new Set(indices).size !== indices.length)
		throw new Error("Remediation requires unique input stream indices");
	return streams.sort((a, b) => a.index - b.index);
}

function primaryVideo({ structure }: VerifiedRemediationInput): Video {
	const video = structure.video.filter(
		({ attachedPicture }) => !attachedPicture,
	);
	if (video.length !== 1 || !video[0]?.codec)
		throw new Error("Remediation requires one identified video stream");
	return video[0];
}

function targetAudio(
	{ structure }: VerifiedRemediationInput,
	streamIndex?: number,
): Audio {
	const audio =
		streamIndex === undefined
			? structure.audio.length === 1
				? structure.audio[0]
				: undefined
			: structure.audio.find(({ index }) => index === streamIndex);
	if (
		!audio?.codec ||
		audio.skipAudioAnalysis ||
		audio.isDolbyE !== false ||
		audio.hasAtmos === true ||
		(audio.channels ?? 0) < 1 ||
		(audio.sampleRate ?? 0) < 1
	) {
		throw new Error(
			"Loudness remediation requires an identified decodable audio track",
		);
	}
	indexSchema.parse(audio.index);
	return audio;
}

function loudnessFilter(
	recipe: LoudnessRecipe,
	stats?: RemediationLoudnessStats,
): string {
	const target = `loudnorm@remediation=I=${recipe.targetLufs}:TP=${recipe.truePeakDbtp}:LRA=${recipe.targetLra}`;
	return stats === undefined
		? `${target}:print_format=json`
		: `${target}:measured_I=${stats.inputI}:measured_TP=${stats.inputTruePeak}:measured_LRA=${stats.inputLra}:measured_thresh=${stats.inputThreshold}:offset=${stats.targetOffset}:linear=true:print_format=json`;
}

export function buildRemediationLoudnessAnalysis(options: {
	input: VerifiedRemediationInput;
	recipe: LoudnessRecipe;
	threads?: number;
}) {
	const { input, threads = 2 } = options;
	const recipe = loudnessRecipeSchema.parse(options.recipe);
	const path = requireAbsoluteFileQcPath(input.path);
	const audio = targetAudio(input, recipe.audioStreamIndex);
	const args = [
		...commandPrefix(threads),
		...inputArgs(path, threads),
		"-map",
		`0:${audio.index}`,
		"-af",
		loudnessFilter(recipe),
		"-f",
		"null",
		"-",
	];
	return command(args, new Map([[path, "<local-input>"]]));
}

function requireVideoRate(video: Video, numerator: number): void {
	const rates = [video.frameRate, video.nominalFrameRate];
	if (
		rates[0] === null ||
		rates.some(
			(rate) => rate !== null && (rate.num !== numerator || rate.den !== 1001),
		) ||
		video.frameRateMode === "VFR"
	) {
		throw new Error(`Remediation requires constant ${numerator}/1001 video`);
	}
}

export function createRemediationCadenceAnalysis(options: {
	input: VerifiedRemediationInput;
	recipe: Extract<RemediationRecipe, { kind: "INVERSE_TELECINE" }>;
	threads?: number;
	outputFd?: 3 | 4;
}) {
	const { input, recipe, threads = 2 } = options;
	const path = requireAbsoluteFileQcPath(input.path);
	const video = primaryVideo(input);
	requireReencodableVideo(video);
	requireVideoRate(video, 30_000);
	const pixelFormat = exactPixelFormat(video);
	if (!video.width || !video.height || video.height % 4 !== 0)
		throw new Error("Inverse telecine requires known field dimensions");
	const cadence = createRemediationCadenceReader(
		recipe.order,
		`${video.width}x${video.height / 2}`,
	);
	const args = [
		...commandPrefix(threads),
		...inputArgs(path, threads),
		"-map",
		`0:${video.index}`,
		"-vf",
		`setfield=${recipe.order},separatefields`,
		"-c:v",
		"rawvideo",
		"-threads:v",
		"1",
		"-pix_fmt",
		pixelFormat,
		"-fps_mode:v",
		"passthrough",
		"-enc_time_base:v",
		"filter",
		"-f",
		"framehash",
		"-hash",
		"sha256",
		`pipe:${options.outputFd ?? 3}`,
	];
	return {
		...command(args, new Map([[path, "<local-input>"]])),
		write: cadence.write,
		finish() {
			const evidence = cadence.finish();
			if (
				video.declaredFrameCount !== null &&
				video.declaredFrameCount !== evidence.sourceFrameCount
			)
				throw new Error(
					"Inverse telecine did not measure every declared video frame",
				);
			cadenceInputs.set(evidence, input);
			return evidence;
		},
	};
}

function verifiedScanOrder(video: Video) {
	const orders = new Set(remediationOrders(video));
	const [order] = orders;
	if (orders.size > 1 || (order && conflictsWithScanType(video, order)))
		throw new Error("Conflicting scan-order evidence for video remediation");
	if (!order || needsDecodedOrder(video))
		throw new Error("Video remediation requires verified source field order");
	return order;
}

function timecodeArgs(video: Video, timecode: string): string[] {
	const parsed = timecodePattern.exec(timecode);
	const rate = video.frameRate;
	if (!parsed || !rate || video.frameRateMode === "VFR")
		throw new Error(
			"Timecode rewrap requires a measured constant video frame rate",
		);
	const nominal = Math.round(rate.num / rate.den);
	const frame = Number(parsed[5]);
	if (nominal < 1 || nominal > 100 || frame >= nominal)
		throw new Error("Timecode frame number does not match the video rate");
	if (parsed[4] === ";") {
		if (rate.den !== 1001 || ![30_000, 60_000].includes(rate.num))
			throw new Error(
				"Drop-frame timecode requires a 29.97 or 59.94 frame rate",
			);
		if (
			Number(parsed[2]) % 10 !== 0 &&
			Number(parsed[3]) === 0 &&
			frame < nominal / 15
		)
			throw new Error("Timecode names a skipped drop-frame number");
	}
	return ["-timecode", timecode, "-write_tmcd", "1"];
}

function sourceTimecode(
	input: VerifiedRemediationInput,
	timecodeTracks: ReadonlySet<number>,
) {
	const videoIndexes = new Set(
		input.structure.video
			.filter(({ attachedPicture }) => !attachedPicture)
			.map(({ index }) => index),
	);
	if (videoIndexes.size === 0) return undefined;
	const timecodes = new Set<string>();
	if (input.structure.timecode.container)
		timecodes.add(input.structure.timecode.container);
	for (const { index, first } of input.structure.timecode.ffprobeTracks) {
		if (videoIndexes.has(index) || timecodeTracks.has(index))
			timecodes.add(first);
	}
	if (timecodes.size > 1)
		throw new Error("Conflicting timecode evidence for video remediation");
	return [...timecodes][0];
}

const cadenceFormats = new Set([
	"yuv420p",
	"yuv422p",
	"yuv444p",
	"yuv420p10le",
	"yuv422p10le",
	"yuv444p10le",
	"yuvj420p",
	"yuvj422p",
	"yuvj444p",
	"gray",
	"gray10le",
]);

function requireReencodableVideo(video: Video) {
	const transfer = video.color.transfer;
	const hdrTransfer = [
		transfer?.ffprobe,
		transfer?.container,
		transfer?.bitstream,
	].some(
		(value) =>
			value !== null &&
			value !== undefined &&
			/(?:smpte\s*2084|pq|arib.std.b67|hlg)/iu.test(value),
	);
	if (hdrTransfer || video.hdr.masteringDisplay || video.hdr.contentLightLevel)
		throw new Error(
			"This video recipe cannot preserve the input HDR signaling",
		);
}

function exactPixelFormat(video: Video): string {
	if (!video.pixelFormat || !cadenceFormats.has(video.pixelFormat))
		throw new Error("Unsupported pixel format for video remediation");
	return video.pixelFormat;
}

function scaleRange(range: RemediationAvcTarget["range"]) {
	return range ? `:in_range=${range}:out_range=${range}` : "";
}

function videoEncoderArgs(options: {
	ordinal: number;
	threads: number;
	target: RemediationAvcTarget;
	filter?: string;
}) {
	const { ordinal, threads, target, filter } = options;
	const { pixelFormat, range, order, intra } = target;
	const hardware = resolveAvcHardware();
	const interlaced = order === "TFF" || order === "BFF";
	const plan = planRemediationAvc({
		encoder: hardware.encoder,
		pixelFormat,
		interlaced,
		intra,
	});
	if (!plan)
		throw new Error(
			`${hardware.encoder} cannot encode ${pixelFormat} with the requested remediation settings`,
		);
	const stream = `v:${ordinal}`;
	// The '+' pixel format prevents implicit negotiation with a lower
	// precision or a different chroma format. Convert layouts explicitly.
	const vaapi = plan.encoder === "h264_vaapi";
	const scale =
		[
			"scale=iw:ih:flags=accurate_rnd",
			...(interlaced ? ["interl=1"] : []),
		].join(":") + scaleRange(range);
	const graph = [
		filter,
		scale,
		`format=${plan.surface}`,
		...(interlaced ? [`setfield=${order.toLowerCase()}`] : []),
		...(vaapi ? ["hwupload"] : []),
	]
		.filter(Boolean)
		.join(",");
	const args = [
		`-filter:${stream}`,
		graph,
		`-c:${stream}`,
		plan.encoder,
		`-threads:${stream}`,
		String(threads),
		...(plan.profile ? [`-profile:${stream}`, plan.profile] : []),
		`-pix_fmt:${stream}`,
		`+${vaapi ? "vaapi" : plan.surface}`,
		`-fps_mode:${stream}`,
		"passthrough",
	];
	switch (plan.encoder) {
		case "h264_nvenc":
			args.push(
				`-preset:${stream}`,
				"p5",
				`-rc:${stream}`,
				"vbr",
				`-cq:${stream}`,
				"16",
				`-b:${stream}`,
				"0",
			);
			break;
		case "h264_vaapi":
			args.push(`-rc_mode:${stream}`, "CQP", `-qp:${stream}`, "16");
			break;
		case "h264_videotoolbox":
			args.push(`-allow_sw:${stream}`, "0", `-q:${stream}`, "86");
			break;
	}
	if (range) args.push(`-color_range:${stream}`, range);
	if (interlaced) args.push(`-flags:${stream}`, "+ilme+ildct");
	// NVENC's all-intra mode is GOP 0. GOP 1 is rejected by the driver.
	if (plan.intra)
		args.push(
			`-g:${stream}`,
			"0",
			`-bf:${stream}`,
			"0",
			`-maxrate:${stream}`,
			"100M",
			`-bufsize:${stream}`,
			"100M",
		);
	return { args, deviceArgs: avcDeviceArgs(hardware) };
}

function pillarboxFilter(
	video: Video,
	recipe: Extract<RemediationRecipe, { kind: "PILLARBOX_SCALE_PAD" }>,
	range: RemediationAvcTarget["range"],
	interlaced: boolean,
): string {
	const { width, height, sar = { num: 1, den: 1 } } = recipe;
	const dar = video.displayAspectRatio;
	if (!dar || dar.num <= 0 || dar.den <= 0)
		throw new Error(
			"Pillarbox remediation requires a measured display aspect ratio",
		);
	const numerator = BigInt(height) * BigInt(dar.num) * BigInt(sar.den);
	const denominator = BigInt(dar.den) * BigInt(sar.num);
	const innerWidth = Number((numerator / (denominator * 2n)) * 2n);
	if (innerWidth < 2 || numerator >= BigInt(width) * denominator)
		throw new Error(
			"Pillarbox requires content narrower than the target canvas",
		);
	if (interlaced && height % 4 !== 0)
		throw new Error("Interlaced pillarbox height must be divisible by four");
	const scale = `scale=${innerWidth}:${height}:flags=lanczos${interlaced ? ":interl=1" : ""}`;
	return [
		scale + scaleRange(range),
		`pad=${width}:${height}:(ow-iw)/2:0:color=black`,
		`setsar=sar=${sar.num}/${sar.den}:max=65535`,
	].join(",");
}

export function buildRemediationCommand(options: {
	input: VerifiedRemediationInput;
	outputPath: string;
	recipe: RemediationRecipe;
	audioSource?: VerifiedRemediationInput;
	loudnessStats?: RemediationLoudnessStats;
	telecineEvidence?: RemediationTelecineEvidence;
	threads?: number;
}) {
	const {
		input,
		audioSource,
		loudnessStats,
		telecineEvidence,
		threads = 2,
	} = options;
	const recipe = remediationRecipeSchema.parse(options.recipe);
	if (!localGpuAllowsRemediation(recipe.kind, isLocalGpuEnabled()))
		throw new Error("LOCAL_GPU_DISABLED");
	const path = requireAbsoluteFileQcPath(input.path);
	const output = requireAbsoluteFileQcPath(options.outputPath);
	const secondary = audioSource && requireAbsoluteFileQcPath(audioSource.path);
	if (path === output || secondary === output)
		throw new Error("Remediation must write to a different local file");
	if ((recipe.kind === "REMUX_AUDIO_PASSTHROUGH") !== Boolean(audioSource))
		throw new Error(
			"Only an audio rewrap accepts a separate verified audio input",
		);
	if (
		(recipe.kind === "LOUDNESS_2PASS_NORMALIZE") !==
		(loudnessStats !== undefined)
	)
		throw new Error("Loudness normalization requires its pass-one measurement");

	const outputExtension = extname(output).toLowerCase();
	const format =
		outputExtension === ".mov"
			? "mov"
			: outputExtension === ".mkv"
				? "matroska"
				: null;
	if (!format || (recipe.kind === "REMUX_TIMECODE" && format !== "mov"))
		throw new Error("Remediation requires a supported local output container");

	const changesCadence =
		recipe.kind === "HARD_TELECINE" || recipe.kind === "INVERSE_TELECINE";
	const replacesTimecode = changesCadence || recipe.kind === "REMUX_TIMECODE";
	const timecodeTracks = new Set(
		input.structure.other
			.filter(({ index }) =>
				input.structure.timecode.ffprobeTracks.some(
					(tag) => tag.index === index,
				),
			)
			.map(({ index }) => index),
	);
	// Copying the old MOV data packets can lose the tmcd drop-frame flag.
	const retainedTimecode =
		format === "mov" && !replacesTimecode
			? sourceTimecode(input, timecodeTracks)
			: undefined;
	if (format !== "mov" && !replacesTimecode && timecodeTracks.size > 0)
		throw new Error("Remediation must use MOV to retain its timecode track");
	const rebuildsTimecode = replacesTimecode || retainedTimecode !== undefined;
	const audioIndexes = new Set(input.structure.audio.map(({ index }) => index));
	const streams = allStreams(input).filter(
		({ index }) =>
			!(rebuildsTimecode && timecodeTracks.has(index)) &&
			!(recipe.kind === "REMUX_AUDIO_PASSTHROUGH" && audioIndexes.has(index)),
	);
	if (streams.some(({ index, codec }) => !codec && !timecodeTracks.has(index)))
		throw new Error("Remediation cannot preserve an unidentified stream codec");

	const maps = streams.map(({ index }) => `0:${index}`);
	const codecArgs: string[] = [];
	const deviceArgs: string[] = [];
	let avcTarget: RemediationAvcTarget | undefined;
	const metadataArgs: string[] = [];
	let loudnessAudioOrdinal: number | undefined;
	if (changesCadence) {
		metadataArgs.push("-metadata", "timecode=", "-metadata:s:v", "timecode=");
		if (format === "mov") metadataArgs.push("-write_tmcd", "0");
	}
	if (retainedTimecode !== undefined)
		metadataArgs.push(...timecodeArgs(primaryVideo(input), retainedTimecode));

	switch (recipe.kind) {
		case "LOUDNESS_2PASS_NORMALIZE": {
			const audio = targetAudio(input, recipe.audioStreamIndex);
			const ordinal = streams
				.filter(({ index }) => audioIndexes.has(index))
				.findIndex(({ index }) => index === audio.index);
			loudnessAudioOrdinal = ordinal;
			if (audio.sampleRate === null || !Number.isSafeInteger(audio.sampleRate))
				throw new Error("Loudness remediation requires a measured sample rate");
			codecArgs.push(
				`-filter:a:${ordinal}`,
				loudnessFilter(recipe, statsSchema.parse(loudnessStats)),
				`-c:a:${ordinal}`,
				"pcm_s24le",
				`-ar:a:${ordinal}`,
				String(audio.sampleRate),
			);
			break;
		}
		case "REMUX_TIMECODE": {
			const video = primaryVideo(input);
			metadataArgs.push(...timecodeArgs(video, recipe.timecode));
			break;
		}
		case "REMUX_AUDIO_PASSTHROUGH": {
			primaryVideo(input);
			if (!audioSource) throw new Error("Missing verified audio source");
			allStreams(audioSource);
			for (const index of recipe.audioStreamIndexes) {
				if (
					!audioSource.structure.audio.find((track) => track.index === index)
						?.codec
				)
					throw new Error("Passthrough requires an identified audio stream");
				maps.push(`1:${index}`);
			}
			break;
		}
		case "INVERSE_TELECINE":
		case "HARD_TELECINE":
		case "PILLARBOX_SCALE_PAD":
		case "NORMALIZE_INTERMEDIATE_CODEC": {
			const video = primaryVideo(input);
			requireReencodableVideo(video);
			const range = remediationAvcRange(video);
			if (range === "conflict")
				throw new Error("Conflicting color range for video remediation");
			const ordinal = input.structure.video.filter(
				(track) => track.index < video.index,
			).length;
			let filter: string | undefined;
			let fieldOrder: NonNullable<Video["ffprobeScanOrder"]>;
			if (recipe.kind === "INVERSE_TELECINE") {
				requireVideoRate(video, 30_000);
				if (
					!telecineEvidence ||
					cadenceInputs.get(telecineEvidence) !== input ||
					telecineEvidence.order !== recipe.order
				)
					throw new Error(
						"Inverse telecine requires verified 3:2 cadence for this source and order",
					);
				const firstField = recipe.order === "tff" ? "top" : "bottom";
				filter = `detelecine=first_field=${firstField}:pattern=${telecineEvidence.pattern}:start_frame=${telecineEvidence.startFrame},setfield=prog`;
				fieldOrder = "PROGRESSIVE";
			} else if (recipe.kind === "HARD_TELECINE") {
				requireVideoRate(video, 24_000);
				const sourceOrder = verifiedScanOrder(video);
				if (sourceOrder !== "PROGRESSIVE")
					throw new Error("Hard telecine requires progressive source video");
				filter = "telecine=pattern=23:first_field=top";
				fieldOrder = "TFF";
			} else {
				fieldOrder = verifiedScanOrder(video);
				if (recipe.kind === "PILLARBOX_SCALE_PAD")
					filter = pillarboxFilter(
						video,
						recipe,
						range,
						fieldOrder === "TFF" || fieldOrder === "BFF",
					);
			}
			const normalize = recipe.kind === "NORMALIZE_INTERMEDIATE_CODEC";
			const pixelFormat = normalize
				? recipe.codec === "H264_INTRA_10BIT"
					? "yuv422p10le"
					: "yuv422p"
				: canonicalAvcPixelFormat(exactPixelFormat(video));
			avcTarget = {
				pixelFormat,
				range,
				order: fieldOrder,
				intra:
					normalize ||
					(video.codec === "h264" && video.profile === "High 4:2:2 Intra"),
			};
			const encode = videoEncoderArgs({
				ordinal,
				threads,
				target: avcTarget,
				filter,
			});
			deviceArgs.push(...encode.deviceArgs);
			codecArgs.push(...encode.args);
			break;
		}
	}

	const args = [
		...commandPrefix(threads),
		...deviceArgs,
		...inputArgs(path, threads),
		...(secondary ? inputArgs(secondary, threads) : []),
		...maps.flatMap((map) => ["-map", map]),
		"-map_metadata",
		"0",
		"-map_chapters",
		"0",
		"-c",
		"copy",
		...codecArgs,
		...metadataArgs,
		"-f",
		format,
		output,
	];
	const localPaths = new Map([
		[path, "<local-input>"],
		[output, "<local-output>"],
	]);
	if (secondary && secondary !== path)
		localPaths.set(secondary, "<local-audio>");
	return { ...command(args, localPaths), loudnessAudioOrdinal, avcTarget };
}
