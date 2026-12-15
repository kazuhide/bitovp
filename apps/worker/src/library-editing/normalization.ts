import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, rm } from "node:fs/promises";
import {
	type EditingNormalizationEvidence,
	type EditingNormalizationSource,
	editingNormalizationEvidenceSchema,
	editingNormalizationFilters,
	editingNormalizationSourceSchema,
	editingSquarePixelDimensions,
	hashEditingEvidence,
	planLocalAvc,
} from "@bitovp/core";
import {
	assertLocalMediaPath,
	type EditingMediaFacts,
	inspectEditingProbe,
	probeEditingMedia,
	validateEditingFrameTimes,
} from "./media";
import { MediaOperationError, runMediaProcess } from "./process";
import { MAX_EDITING_SOURCE_BYTES } from "./source-limits";

const fail = (): never => {
	throw new MediaOperationError("UNSUPPORTED_MEDIA");
};
const object = (value: unknown): Record<string, unknown> =>
	value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
const numeric = (value: unknown) =>
	value !== "" && value !== null && value !== undefined ? Number(value) : NaN;
const positiveInteger = (value: unknown) =>
	Number.isSafeInteger(numeric(value)) && numeric(value) > 0;
function ratio(value: unknown) {
	if (typeof value !== "string" || !/^\d+\/\d+$/.test(value)) return fail();
	const [num, den] = value.split("/").map(Number);
	if (!num || !den || !Number.isSafeInteger(num) || !Number.isSafeInteger(den))
		return fail();
	const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
	const divisor = gcd(num, den);
	return { num: num / divisor, den: den / divisor };
}
type AudioMetadata = {
	sampleRate: 44100 | 48000;
	channels: 1 | 2;
	timeBase: { num: number; den: number };
};
export type NormalizationMetadata = Omit<
	EditingNormalizationSource,
	"videoPtsHash" | "audio"
> & { audio: AudioMetadata | null };

function sourceColorProfile(
	video: Record<string, unknown>,
): EditingNormalizationSource["colorProfile"] {
	const color = [
		video.color_primaries,
		video.color_transfer,
		video.color_space,
	];
	if (
		video.color_range !== undefined &&
		!["tv", "unknown", "unspecified"].includes(String(video.color_range))
	)
		return fail();
	if (color.every((value) => value === "bt709")) return "BT709_8BIT_LIMITED";
	if (
		color.every(
			(value) =>
				value === undefined || value === "unknown" || value === "unspecified",
		)
	)
		// Compatibility interpretation, not a claim about the untagged original.
		return "BT709_8BIT_LIMITED_ASSUMED";
	return fail();
}

function sourceAspect(
	video: Record<string, unknown>,
	width: number,
	height: number,
) {
	const sar = video.sample_aspect_ratio;
	if (sar === "1:1") return {};
	if (typeof sar !== "string" || !/^[1-9]\d{0,4}:[1-9]\d{0,4}$/.test(sar))
		return fail();
	const [num, den] = sar.split(":").map(Number);
	if (!num || !den) return fail();
	const sampleAspectRatio = { num, den };
	if (!editingSquarePixelDimensions({ width, height, sampleAspectRatio }))
		return fail();
	// Rotation alone cannot identify a mirror or a nonuniform display matrix.
	// The recipe uses the entire decoded raster, without a clean-aperture crop.
	if (
		video.side_data_list !== undefined &&
		(!Array.isArray(video.side_data_list) ||
			video.side_data_list.some((entry) => {
				const side = object(entry);
				return (
					side.displaymatrix !== undefined ||
					/display\s*matrix|cropping/i.test(String(side.side_data_type))
				);
			}))
	)
		return fail();
	const dar = video.display_aspect_ratio;
	if (dar !== undefined) {
		if (typeof dar !== "string" || !/^[1-9]\d{0,8}:[1-9]\d{0,8}$/.test(dar))
			return fail();
		const [w, h] = dar.split(":").map(BigInt);
		if (!w || !h) return fail();
		const exact = ratio(`${width * num}/${height * den}`);
		// ffprobe limits both DAR terms to 2^20. Require equality whenever
		// representable, otherwise allow less than one part per million.
		const cap = 1n << 20n;
		const reference = BigInt(exact.num) * h;
		const error = reference - BigInt(exact.den) * w;
		if (
			error !== 0n &&
			(BigInt(Math.max(exact.num, exact.den)) <= cap ||
				w > cap ||
				h > cap ||
				(error < 0n ? -error : error) * cap > reference)
		)
			return fail();
	}
	return { sampleAspectRatio };
}

/** Metadata is only admission; full decoded video/audio indices are also required. */
export function inspectNormalizationSourceMetadata(
	raw: unknown,
): NormalizationMetadata {
	const probe = object(raw);
	const streams = Array.isArray(probe.streams) ? probe.streams.map(object) : [];
	const video = streams.filter((s) => s.codec_type === "video");
	const audio = streams.filter((s) => s.codec_type === "audio");
	if (
		video.length !== 1 ||
		audio.length > 1 ||
		streams.length !== video.length + audio.length ||
		!String(object(probe.format).format_name).split(",").includes("mov")
	)
		return fail();
	const v = video[0] ?? {};
	const fps = ratio(v.r_frame_rate);
	const avg = ratio(v.avg_frame_rate);
	const frameCount = numeric(v.nb_frames);
	const width = numeric(v.width),
		height = numeric(v.height);
	const supported = [
		[24, 1],
		[25, 1],
		[30000, 1001],
		[30, 1],
	].some(([n, d]) => fps.num === n && fps.den === d);
	const sides = Array.isArray(v.side_data_list)
		? v.side_data_list.map(object)
		: [];
	const colorProfile = sourceColorProfile(v);
	if (
		!supported ||
		fps.num !== avg.num ||
		fps.den !== avg.den ||
		!["h264", "hevc"].includes(String(v.codec_name)) ||
		!(v.codec_name === "h264"
			? v.codec_tag_string === "avc1"
			: ["hvc1", "hev1"].includes(String(v.codec_tag_string))) ||
		v.pix_fmt !== "yuv420p" ||
		v.field_order !== "progressive" ||
		numeric(v.start_time) !== 0 ||
		(object(v.tags).rotate !== undefined &&
			numeric(object(v.tags).rotate) !== 0) ||
		sides.some(
			(s) =>
				(s.rotation !== undefined && numeric(s.rotation) !== 0) ||
				/encrypt|drm|hdr|dolby|dovi|mastering display|content light/i.test(
					String(s.side_data_type),
				),
		) ||
		!positiveInteger(width) ||
		!positiveInteger(height) ||
		width < 2 ||
		height < 2 ||
		width > 8192 ||
		height > 8192 ||
		width % 2 ||
		height % 2 ||
		!positiveInteger(frameCount) ||
		frameCount > 108000 ||
		!Number.isFinite(numeric(v.duration)) ||
		Math.abs(numeric(v.duration) - (frameCount * fps.den) / fps.num) > 0.000002
	)
		return fail();
	const durationUs = Number(
		(BigInt(frameCount) * BigInt(fps.den) * 1_000_000n + BigInt(fps.num) - 1n) /
			BigInt(fps.num),
	);
	if (durationUs > 3_600_000_000) return fail();
	const a = audio[0];
	if (
		a &&
		(a.codec_name !== "aac" ||
			a.codec_tag_string === "enca" ||
			![44100, 48000].includes(numeric(a.sample_rate)) ||
			![1, 2].includes(numeric(a.channels)) ||
			numeric(a.start_time) !== 0)
	)
		return fail();
	return {
		width,
		height,
		...sourceAspect(v, width, height),
		codec: v.codec_name as "h264" | "hevc",
		fps,
		timeBase: ratio(v.time_base),
		frameCount,
		durationUs,
		colorProfile,
		audio: a
			? {
					sampleRate: numeric(a.sample_rate) as 44100 | 48000,
					channels: numeric(a.channels) as 1 | 2,
					timeBase: ratio(a.time_base),
				}
			: null,
	};
}

export function validateNormalizationVideoIndex(
	source: NormalizationMetadata,
	csv: string,
): string {
	const sar = source.sampleAspectRatio;
	// The pinned CSV writer emits width, height, four crop offsets and SAR.
	// Any additional rotation value (including zero) indicates a display matrix.
	const geometry = sar
		? `,${source.width},${source.height},0,0,0,0,${sar.num}:${sar.den}`
		: undefined;
	const values: string[] = [];
	for (const row of csv.split(/\r?\n/)) {
		if (!row.trim()) continue;
		const pts = row.split(",", 1)[0]?.trim() ?? "";
		if (geometry && row !== pts + geometry) return fail();
		if (pts) values.push(pts);
	}
	if (values.length !== source.frameCount)
		throw new MediaOperationError("SOURCE_INCOMPLETE");
	for (const [index, value] of values.entries()) {
		if (
			!/^\d+$/.test(value) ||
			BigInt(value) * BigInt(source.timeBase.num) * BigInt(source.fps.num) !==
				BigInt(index) * BigInt(source.fps.den) * BigInt(source.timeBase.den)
		)
			return fail();
	}
	return hashEditingEvidence(values);
}

function audioIndex(audio: AudioMetadata, csv: string) {
	const rows = csv.split(/\r?\n/).filter((r) => r.trim());
	let count = 0;
	for (const row of rows) {
		const [pts, samples] = row.split(",");
		if (
			!pts ||
			!/^\d+$/.test(pts) ||
			!positiveInteger(samples) ||
			numeric(samples) > 8192 ||
			BigInt(pts) * BigInt(audio.timeBase.num) * BigInt(audio.sampleRate) !==
				BigInt(count) * BigInt(audio.timeBase.den)
		)
			return fail();
		count += numeric(samples);
	}
	if (!count || count > 180_000_000) return fail();
	return {
		sampleRate: audio.sampleRate,
		channels: audio.channels,
		sampleCount: count,
		ptsHash: hashEditingEvidence(rows),
	};
}

export function buildNormalizationRecipe(
	source: Pick<
		EditingNormalizationSource,
		"frameCount" | "fps" | "width" | "height" | "sampleAspectRatio"
	> & {
		audio: object | null;
	},
) {
	const outputFrameCount = Number(
		(BigInt(source.frameCount) * 30n * BigInt(source.fps.den)) /
			BigInt(source.fps.num),
	);
	if (!outputFrameCount || outputFrameCount > 108000) return fail();
	const sourceFrameIndex = Array.from({ length: outputFrameCount }, (_, j) =>
		Number(
			(BigInt(j) * BigInt(source.fps.num)) / (30n * BigInt(source.fps.den)),
		),
	);
	const sourceEndUs = Math.ceil((outputFrameCount * 1_000_000) / 30);
	const filters = editingNormalizationFilters(source, outputFrameCount);
	if (!filters) return fail();
	return { outputFrameCount, sourceFrameIndex, sourceEndUs, ...filters };
}

const readInput = (path: string) => [
	"-threads",
	"2",
	"-protocol_whitelist",
	"file,pipe",
	"-format_whitelist",
	"mov",
	"-enable_drefs",
	"0",
	"-use_absolute_path",
	"0",
	"-i",
	path,
];
async function digestFile(path: string) {
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.size < 1 || stat.size > MAX_EDITING_SOURCE_BYTES)
			throw new MediaOperationError("SOURCE_TOO_LARGE");
		const hash = createHash("sha256");
		let bytes = 0;
		for await (const chunk of file.createReadStream({ autoClose: false })) {
			hash.update(chunk);
			bytes += chunk.length;
		}
		if (bytes !== stat.size) throw new MediaOperationError("SOURCE_CHANGED");
		return { sha256: hash.digest("hex"), bytes };
	} finally {
		await file.close();
	}
}

type NormalizationSourceInput = {
	sourcePath: string;
	ffprobePath?: string;
	signal?: AbortSignal;
	timeoutMs?: number;
};

function isIdentitySource(metadata: NormalizationMetadata) {
	return (
		metadata.sampleAspectRatio === undefined &&
		metadata.codec === "h264" &&
		metadata.fps.num === 30 &&
		metadata.fps.den === 1 &&
		metadata.colorProfile === "BT709_8BIT_LIMITED"
	);
}

/** Project only the leading frame fields. Nested side data may follow them. */
function pairedFrameTimes(stdout: string) {
	const ticks: string[] = [];
	const seconds: string[] = [];
	const tickKey = "best_effort_timestamp=";
	const timeKey = "best_effort_timestamp_time=";
	for (const row of stdout.split(/\r?\n/)) {
		if (!row.trim()) continue;
		const [section, ...fields] = row.split("|", 3);
		const tick = fields.find((field) => field.startsWith(tickKey));
		const time = fields.find((field) => field.startsWith(timeKey));
		if (section !== "frame" || tick === undefined || time === undefined)
			return undefined;
		ticks.push(tick.slice(tickKey.length));
		seconds.push(time.slice(timeKey.length));
	}
	return { ticks: ticks.join("\n"), seconds: seconds.join("\n") };
}

async function readNormalizationSource(
	input: NormalizationSourceInput,
	collectIdentityFacts: boolean,
) {
	assertLocalMediaPath(input.sourcePath);
	const options = { signal: input.signal, timeoutMs: input.timeoutMs };
	const read = async (args: string[]) => {
		const result = await runMediaProcess(
			input.ffprobePath ?? "ffprobe",
			["-v", "error", ...readInput(input.sourcePath), ...args],
			options,
		);
		if (result.stderr.trim())
			throw new MediaOperationError("SOURCE_INCOMPLETE");
		return result;
	};
	const probe = await read(["-show_streams", "-show_format", "-of", "json"]);
	const rawProbe: unknown = JSON.parse(probe.stdout);
	const metadata = inspectNormalizationSourceMetadata(rawProbe);
	const videoArgs = ["-select_streams", "v:0", "-show_frames", "-show_entries"];
	let paired:
		| {
				times: NonNullable<ReturnType<typeof pairedFrameTimes>>;
				stderr: string;
		  }
		| undefined;
	if (collectIdentityFacts && isIdentitySource(metadata)) {
		try {
			const decoded = await read([
				...videoArgs,
				"frame=best_effort_timestamp,best_effort_timestamp_time",
				"-of",
				"compact=p=1:nk=0",
			]);
			const times = pairedFrameTimes(decoded.stdout);
			if (times) paired = { times, stderr: decoded.stderr };
		} catch (error) {
			// The named writer can be larger than the two individual outputs.
			if (
				!(error instanceof MediaOperationError) ||
				error.code !== "OUTPUT_LIMIT"
			)
				throw error;
		}
	}
	let videoIndex = paired?.times.ticks;
	if (videoIndex === undefined) {
		try {
			// Exclude frame tags (e.g. stereo_mode=mono) and side-data payloads.
			// They add unrelated CSV fields or rows and can exhaust the index budget.
			const decoded = await read([
				// Match the FFmpeg CLI when an SPS crops an unaligned left edge.
				...(metadata.sampleAspectRatio ? ["-flags:v", "+unaligned"] : []),
				...videoArgs,
				metadata.sampleAspectRatio
					? "frame=best_effort_timestamp,width,height,crop_top,crop_bottom,crop_left,crop_right,sample_aspect_ratio:frame_tags=:frame_side_data=rotation"
					: "frame=best_effort_timestamp",
				"-of",
				"csv=p=0",
			]);
			videoIndex = decoded.stdout;
		} catch (error) {
			// If the bounded geometry index overflows, decline the optional
			// capture so ordinary ingest can still use the original source.
			if (
				!collectIdentityFacts &&
				metadata.sampleAspectRatio &&
				error instanceof MediaOperationError &&
				error.code === "OUTPUT_LIMIT"
			)
				return fail();
			throw error;
		}
	}
	const videoPtsHash = validateNormalizationVideoIndex(metadata, videoIndex);
	const audio = metadata.audio
		? audioIndex(
				metadata.audio,
				(
					await read([
						"-select_streams",
						"a:0",
						"-show_frames",
						"-show_entries",
						"frame=best_effort_timestamp,nb_samples",
						"-of",
						"csv=p=0",
					])
				).stdout,
			)
		: null;
	const source = editingNormalizationSourceSchema.parse({
		...metadata,
		audio,
		videoPtsHash,
	});
	let identityFacts: EditingMediaFacts | undefined;
	if (paired) {
		if (probe.stderr.length > 0 || paired.stderr.length > 0)
			throw new MediaOperationError("SOURCE_INCOMPLETE");
		identityFacts = validateEditingFrameTimes(
			inspectEditingProbe(rawProbe),
			paired.times.seconds,
		);
	}
	return { source, metadata, identityFacts };
}

export async function probeEditingNormalizationSource(
	input: NormalizationSourceInput,
): Promise<{
	source: EditingNormalizationSource;
	metadata: NormalizationMetadata;
}> {
	const { source, metadata } = await readNormalizationSource(input, false);
	return { source, metadata };
}

export async function normalizeEditingMedia(input: {
	sourcePath: string;
	destinationPath: string;
	expectedSourceSha256: string;
	ffmpegPath?: string;
	ffprobePath?: string;
	signal?: AbortSignal;
	timeoutMs?: number;
}): Promise<{
	path: string;
	facts: EditingMediaFacts;
	originalSha256: string;
	preparedSha256: string;
	bytes: number;
	normalization: EditingNormalizationEvidence;
}> {
	assertLocalMediaPath(input.sourcePath);
	assertLocalMediaPath(input.destinationPath);
	if (input.signal?.aborted) throw new MediaOperationError("CANCELED");
	if (
		input.sourcePath === input.destinationPath ||
		!/^[a-f0-9]{64}$/.test(input.expectedSourceSha256)
	)
		throw new MediaOperationError("SOURCE_UNVERIFIED");
	const original = await digestFile(input.sourcePath);
	if (original.sha256 !== input.expectedSourceSha256)
		throw new MediaOperationError("SOURCE_CHANGED");
	const options = { signal: input.signal, timeoutMs: input.timeoutMs };
	const { source, metadata, identityFacts } = await readNormalizationSource(
		input,
		true,
	);
	const audio = source.audio;
	const recipe = buildNormalizationRecipe(metadata);
	let facts = identityFacts;
	if (!facts && isIdentitySource(metadata))
		facts = await probeEditingMedia({
			sourcePath: input.sourcePath,
			ffprobePath: input.ffprobePath,
			...options,
		});
	let owned = false;
	try {
		if (!facts) {
			const avc = planLocalAvc({ kind: "editing" });
			const output = await open(input.destinationPath, "wx", 0o600);
			owned = true;
			await output.close();
			await runMediaProcess(
				input.ffmpegPath ?? "ffmpeg",
				[
					"-hide_banner",
					"-v",
					"error",
					"-nostdin",
					"-filter_threads",
					"2",
					"-y",
					...avc.globalArgs,
					"-noautorotate",
					...readInput(input.sourcePath),
					"-map",
					"0:v:0",
					...(audio ? ["-map", "0:a:0"] : ["-an"]),
					"-vf",
					avc.filter(recipe.videoFilter),
					...(recipe.audioFilter
						? [
								"-af",
								recipe.audioFilter,
								"-c:a",
								"aac",
								"-ar",
								"48000",
								"-ac",
								String(audio?.channels),
							]
						: []),
					...avc.codecArgs,
					"-threads",
					"4",
					"-color_range",
					"tv",
					"-fps_mode",
					"cfr",
					"-r",
					"30",
					"-frames:v",
					String(recipe.outputFrameCount),
					"-map_metadata",
					"-1",
					"-map_chapters",
					"-1",
					"-video_track_timescale",
					"90000",
					"-movflags",
					"+faststart",
					"-fs",
					String(MAX_EDITING_SOURCE_BYTES),
					"-f",
					"mp4",
					input.destinationPath,
				],
				options,
			);
			facts = await probeEditingMedia({
				sourcePath: input.destinationPath,
				ffprobePath: input.ffprobePath,
				...options,
			});
		}
		if (
			facts.frameCount !== recipe.outputFrameCount ||
			facts.width !== recipe.dimensions.width ||
			facts.height !== recipe.dimensions.height ||
			facts.hasAudio !== (audio !== null)
		)
			throw new MediaOperationError("SOURCE_INCOMPLETE");
		if ((await digestFile(input.sourcePath)).sha256 !== original.sha256)
			throw new MediaOperationError("SOURCE_CHANGED");
		const path = owned ? input.destinationPath : input.sourcePath;
		const prepared = owned ? await digestFile(path) : original;
		const normalization = editingNormalizationEvidenceSchema.parse({
			schemaVersion: 1,
			profile: "SDR_CFR30_INDEXED_V1",
			mode: owned ? "NORMALIZE" : "IDENTITY_COPY",
			originalSha256: original.sha256,
			preparedSha256: prepared.sha256,
			originalBytes: original.bytes,
			preparedBytes: prepared.bytes,
			source,
			output: {
				width: facts.width,
				height: facts.height,
				frameCount: facts.frameCount,
				durationUs: facts.durationUs,
				fps: facts.fps,
				hasAudio: facts.hasAudio,
			},
			sourceStartUs: 0,
			sourceEndUs: recipe.sourceEndUs,
			sourceFrameIndex: recipe.sourceFrameIndex,
			indexMapHash: hashEditingEvidence(recipe.sourceFrameIndex),
			recipeHash: hashEditingEvidence({
				profile: "SDR_CFR30_INDEXED_V1",
				mode: owned ? "NORMALIZE" : "IDENTITY_COPY",
				source,
				videoFilter: recipe.videoFilter,
				audioFilter: recipe.audioFilter,
			}),
		});
		return {
			path,
			facts,
			originalSha256: original.sha256,
			preparedSha256: prepared.sha256,
			bytes: prepared.bytes,
			normalization,
		};
	} catch (error) {
		if (owned) await rm(input.destinationPath, { force: true });
		throw error;
	}
}
