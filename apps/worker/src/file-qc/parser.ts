import { redactSecrets } from "@bitovp/core";
import {
	type ChannelReviewEvidence,
	channelMeter,
	type ReviewPhasePair,
} from "./channel-meter";
import { channelWave, type ReviewWave, type WaveTap } from "./channel-wave";
import {
	assertFileQcFilterInstanceSuffix,
	DEFAULT_MINIMUM_BLACK_MS,
	DEFAULT_MINIMUM_FREEZE_MS,
	FILE_QC_EOF_MARKER,
	type FileQcPhaseStream,
} from "./filter-graph";
import { createLineReader } from "./parser-lines";
import {
	createLumaMeter,
	createSoundMeter,
	type SceneMeter,
} from "./scene-meter";

const MAX_TRACKS = 128;
const MAX_CHANNELS = 64;
const MAX_FILTER_INSTANCES = 16;
const MAX_DIAGNOSTICS = 200;
const MAX_DIAGNOSTIC_LENGTH = 512;
const MAX_RETAINED_SAMPLE_BUCKETS = 200_000;
// ebur128 logs ten measurements per second. Leave room for timestamp
// rounding while bounding storage for a discontinuous clock.
const MAX_SAMPLES_PER_BUCKET = 16;
const DEFAULT_LIMITS = { lineLength: 8192, intervals: 3200, samples: 14400 };

type Chunk = string | Uint8Array;
export type FileQcInterval = { startMs: number; endMs: number };
type AudioTrack = { stream: number; isDolbyE: boolean };
export type FileQcIdetCounts = {
	tff: number;
	bff: number;
	progressive: number;
	undetermined: number;
	repeatNeither: number;
	repeatTop: number;
	repeatBottom: number;
};
type IdetSummary = { pointer: string; counts: FileQcIdetCounts };
type AstatsMetrics = {
	peakCentiDb: number | null;
	rmsCentiDb: number | null;
	dcOffsetMicro: number | null;
	flatFactorMilli: number | null;
	peakCount: number | null;
	nanCount: number | null;
	infCount: number | null;
};
type AstatsDetails = AstatsMetrics & {
	peakIsNegativeInfinity: boolean;
	rmsIsNegativeInfinity: boolean;
	bitDepth: number[] | null;
	sampleCount: number | null;
};
type LoudnessMetrics = {
	integratedCentiLufs: number | null;
	rangeCentiLu: number | null;
	truePeakCentiDbTp: number | null;
};
type LoudnessDetails = LoudnessMetrics & {
	integratedThresholdCentiLufs: number | null;
	rangeThresholdCentiLufs: number | null;
	rangeLowCentiLufs: number | null;
	rangeHighCentiLufs: number | null;
	truePeakIsNegativeInfinity: boolean;
};
type PhaseSample = { atMs: number; correlationMilli: number };
type CropSample = {
	atMs: number;
	width: number;
	height: number;
	x: number;
	y: number;
};
type LoudnessSample = {
	atMs: number;
	momentaryCentiLufs: number | null;
	shortTermCentiLufs: number | null;
	integratedCentiLufs: number | null;
};
type Diagnostic = {
	atMs: number | null;
	level: "ERROR" | "FATAL";
	message: string;
};
type Diagnostics = { count: number; evidence: Diagnostic[] };

type AudioEvent =
	| { silenceStart: { atMs: number } }
	| { silenceEnd: { atMs: number } }
	| { astatsChannel: { channel: number; stats: AstatsMetrics } }
	| { astatsOverall: { stats: AstatsMetrics } }
	| { ebur128Summary: { metrics: LoudnessMetrics } }
	| { phaseSample: { sample: PhaseSample } };

type VideoEvent =
	| { idetSummary: IdetSummary }
	| { blackInterval: { interval: FileQcInterval } }
	| { freezeStart: { atMs: number } }
	| { freezeEnd: { atMs: number } };

export type FileQcParserEvent =
	| { audio: { stream: number; signal: AudioEvent } }
	| { video: { stream: number; signal: VideoEvent } }
	| { decodeError: { error: Diagnostic } };

/** Exact filter sample clock. Both PTS values use ticks of 1 / sampleRate. */
type AudioPresentationClock = {
	firstPts: number;
	endPts: number;
	sampleRate: number;
};

type AudioAnalysis = {
	soundMeter?: SceneMeter;
	track: AudioTrack;
	channelReview?: ChannelReviewEvidence;
	signedWave?: ReviewWave;
	observedEndMs?: number;
	observedClock?: AudioPresentationClock;
	silence: FileQcInterval[];
	openSilenceAtMs: number | null;
	channels: { channel: number; stats: AstatsDetails }[];
	overall: AstatsDetails | null;
	loudness: LoudnessDetails | null;
	loudnessSamples: LoudnessSample[];
	phaseSamples: PhaseSample[];
};

type ActiveAreaEvidence = {
	version: 1;
	observations: number;
	unknown: { signal: number; clock: number; format: number };
};

type VideoAnalysis = {
	lumaMeter?: SceneMeter;
	motionMeter?: SceneMeter;
	activeArea?: ActiveAreaEvidence;
	stream: number;
	idet: IdetSummary[];
	black: FileQcInterval[];
	freeze: FileQcInterval[];
	openFreezeAtMs: number | null;
	cropSamples: CropSample[];
};

export type FileQcAnalysis = {
	durationMs: number | null;
	audio: AudioAnalysis[];
	video: VideoAnalysis[];
	decodeErrors: Diagnostics;
	processErrors: Diagnostics;
	progress: { outTimeUs: number | null; speed: number | null; ended: boolean };
	completed: boolean;
	truncated: {
		stderrLines: number;
		progressLines: number;
		phaseLines: number;
		intervals: number;
		intervalEdges: number;
		samples: number;
		filterInstances: number;
	};
};

export type FileQcParserOptions = {
	shadow?: import("./shadow/session").ShadowSession;
	captureScene?: boolean;
	durationMs: number | null;
	captureAudioClock?: boolean;
	minimumBlackMs?: number;
	minimumFreezeMs?: number;
	filterInstanceSuffix?: string;
	/** Full video scans require a terminal observation from the decoded frame. */
	requireExactVideoEnd?: boolean;
	/** A full scan must receive an observation even if no picture bounds are known. */
	requireActiveArea?: boolean;
	/** Global input indices selected for audio measurement. */
	analyzedAudioStreams?: readonly number[];
	/** Decoded audio streams whose complete terminal summaries are required. */
	loudnessStreams?: readonly number[];
	loudnessTimeSeries?: boolean;
	phaseStreams?: readonly FileQcPhaseStream[];
	reviewPairs?: readonly ReviewPhasePair[];
	waveTaps?: readonly WaveTap[];
	channelCounts?: Readonly<Record<number, number | undefined>>;
	/** Declared stream ends relative to the input's presentation origin. */
	audioTrackEndsMs?: Readonly<Record<number, number | null>>;
	videoTrackEndsMs?: Readonly<Record<number, number | null>>;
	audioTracks: readonly AudioTrack[];
	videoTracks: readonly number[];
	/** Local names supplied to FFmpeg. The parser never returns these in diagnostics. */
	privatePaths?: readonly string[];
	limits?: Partial<typeof DEFAULT_LIMITS>;
	/** Called as observations are normalized, without retaining an event ledger. */
	onEvent?: (event: FileQcParserEvent) => void;
};

type IntervalState = {
	overflow?: boolean;
	open: number | null;
	intervals: FileQcInterval[];
	pending: { starts: boolean; atMs: number }[];
};
type AstatsBlock = { channel: number | null; stats: AstatsDetails };
type TrackTiming = {
	declaredEndMs: number | null;
	observedEndMs: number | null;
	observedEndPts: bigint | null;
	exactEndPts?: bigint | null;
	pendingEnd: {
		atMs: number;
		pts: bigint | null;
		first: boolean;
		pointer: string;
	} | null;
	fallbackToContainer: boolean;
};
type SampleBuckets<T> = Map<number, T[]>;
type TimedSample<T> = T & { pts: bigint | null };
type PhaseState = {
	samplesPerWindow: number;
	windows: number;
	pending: { atMs: number; pts: bigint } | null;
	incomplete: boolean;
};
type AudioState = {
	soundMeter?: ReturnType<typeof createSoundMeter>;
	track: AudioTrack;
	meter: ReturnType<typeof channelMeter>;
	presentationUnavailable: boolean;
	timing: TrackTiming;
	clockStart?: Omit<AudioPresentationClock, "endPts"> | null;
	silence: IntervalState;
	channels: Map<number, AstatsDetails>;
	overall: AstatsDetails | null;
	astats: Map<string, AstatsBlock>;
	loudness: LoudnessDetails | null;
	loudnessSamples: SampleBuckets<LoudnessSample>;
	loudnessWindows: number;
	loudnessWindowReceipt: number | null;
	phase: PhaseState | null;
	phaseSamples: SampleBuckets<TimedSample<PhaseSample>>;
};
type RepeatCounts = Pick<
	FileQcIdetCounts,
	"repeatNeither" | "repeatTop" | "repeatBottom"
>;
type VideoTime = { numerator: bigint; denominator: bigint };
type VideoRange = {
	start: VideoTime;
	end: VideoTime;
	closedBy?: "frame" | "padding";
};
type VideoEdge = { starts: boolean; at: VideoTime };
type VideoState = {
	lumaMeter?: ReturnType<typeof createLumaMeter>;
	motionMeter?: ReturnType<typeof createLumaMeter>;
	stream: number;
	presentationUnavailable: boolean;
	timingUnavailable: boolean;
	timing: TrackTiming;
	observedEndUs: number | null;
	decodedEnd: VideoTime | null;
	activeArea?: ActiveAreaEvidence;
	repeated: Map<string, RepeatCounts>;
	idet: Map<string, IdetSummary>;
	black: VideoRange[];
	freezeEdges: VideoEdge[];
	cropSamples: SampleBuckets<CropSample & { at: VideoTime }>;
};
type LoudnessBlock = {
	audio: AudioState;
	pointer: string;
	section: "integrated" | "range" | "peak" | null;
	details: LoudnessDetails;
	nextRow?: number;
	windows?: number;
};

const LOUDNESS_SUMMARY_ROWS = [
	"Integrated loudness:",
	"I:LUFS",
	"Threshold:LUFS",
	"Loudness range:",
	"LRA:LU",
	"Threshold:LUFS",
	"LRA low:LUFS",
	"LRA high:LUFS",
	"True peak:",
	"Peak:dBFS",
];

const NUMERIC = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u;
const LOG_LEVEL = "panic|fatal|error|warning|info|verbose|debug|trace";
const BARE_LOG = new RegExp(`^\\[(${LOG_LEVEL})\\]\\s*(.*)$`, "u");
const CONTEXT_LOG = new RegExp(
	`^\\[([^\\]]+)\\]\\s+\\[(${LOG_LEVEL})\\]\\s*(.*)$`,
	"u",
);
const NAMED_FILTER =
	/^(idet|blackdetect|freezedetect|activeareadetect|bitovp_active_area|silencedetect|astats|ebur128|metadata|ametadata|ashowinfo|tpad)@([avp][0-9]+)(?:_([0-9a-f]{32}))? @ (0x[0-9a-f]+)$/iu;
const REPEATED_FIELDS =
	/^Repeated Fields:\s+Neither:\s*(\d+)\s+Top:\s*(\d+)\s+Bottom:\s*(\d+)$/u;
const MULTI_FRAME_FIELDS =
	/^Multi frame detection:\s+TFF:\s*(\d+)\s+BFF:\s*(\d+)\s+Progressive:\s*(\d+)\s+Undetermined:\s*(\d+)$/u;
const ASTATS_CHANNEL = /^Channel:\s*(\d+)$/u;
const ACTIVE_AREA =
	/^pts:(-?\d{1,19}) tb=([1-9]\d{0,9})\/([1-9]\d{0,9}) size=([1-9]\d{0,9})x([1-9]\d{0,9}) active=([1-9]\d{0,9}):([1-9]\d{0,9}):(\d{1,10}):(\d{1,10})$/u;
const BLACK_RANGE =
	/^black_start:(\S+)\s+black_end:(\S+)(?:\s+black_duration:(\S+))?/u;
const BLACK_TICKS =
	/^black_start_pts:(-?\d{1,19}) black_end_pts:(-?\d{1,19}) tb=([1-9]\d{0,9})\/([1-9]\d{0,9})(?: close=(frame|padding))?$/u;
const FREEZE_EDGE = /^(?:lavfi\.freezedetect\.)?freeze_(start|end):\s*(\S+)/u;
const FREEZE_TICKS =
	/^lavfi\.freezedetect\.freeze_(start|end)_pts: (-?\d{1,19}) tb=([1-9]\d{0,9})\/([1-9]\d{0,9})$/u;
const VIDEO_FRAME_END =
	/^Decoded video frame end: pts=(\d{1,19}) tb=([1-9]\d{0,9})\/([1-9]\d{0,9})$/u;
const SILENCE_EDGE = /^silence_(start|end):\s*(\S+)/u;
const TIME = /(?:^|\s)t:\s*(\S+)/u;
const METADATA_FRAME = /^frame:\s*(\d+)\s+pts:\s*(\S+)\s+pts_time:\s*(\S+)$/u;
const FIRST_AUDIO_FRAME =
	/^n:0 pts:(-?\d{1,19}) pts_time:\S+ fmt:\S+ channels:[1-9]\d* chlayout:.+ rate:([1-9]\d{0,5}) nb_samples:[1-9]\d* checksum:[0-9A-F]{8}\b/u;
const LOUDNESS_WINDOW_COUNT = /^File QC windows: (\d+)$/u;
const ASTATS_VALUE = /^([^:]+):\s*(\S+)$/u;

function parsePts(text: string | undefined): bigint | null {
	return text && /^-?\d{1,19}$/u.test(text) ? BigInt(text) : null;
}

function numberOf(text: string | undefined): number | null {
	if (!text || !NUMERIC.test(text)) return null;
	const value = Number(text);
	return Number.isFinite(value) ? value : null;
}

function scaledNumber(text: string | undefined, scale: number): number | null {
	const value = numberOf(text);
	if (value === null) return null;
	const rounded = Math.round(value * scale);
	return Number.isSafeInteger(rounded) ? rounded || 0 : null;
}

function nonnegativeInteger(text: string | undefined): number | null {
	const value = numberOf(text);
	return value !== null && value >= 0 && Number.isSafeInteger(value)
		? value || 0
		: null;
}

function timestamp(text: string | undefined): number | null {
	const milliseconds = scaledNumber(text, 1000);
	return milliseconds === null ? null : Math.max(0, milliseconds);
}

function legacyVideoTime(text: string | undefined): VideoTime | null {
	const microseconds = scaledNumber(text, 1_000_000);
	return microseconds === null
		? null
		: { numerator: BigInt(Math.max(0, microseconds)), denominator: 1_000_000n };
}

function decodedVideoTime(
	ticks: string | undefined,
	timeBaseNum: string | undefined,
	timeBaseDen: string | undefined,
): VideoTime | null {
	if (!ticks || !timeBaseNum || !timeBaseDen) return null;
	const value = BigInt(ticks);
	const scale = BigInt(timeBaseNum);
	const denominator = BigInt(timeBaseDen);
	// FFmpeg AV_NOPTS_VALUE and out-of-range clock values cannot attest an endpoint.
	if (
		value <= -(1n << 63n) ||
		value >= 1n << 63n ||
		scale > 2_147_483_647n ||
		denominator > 2_147_483_647n
	)
		return null;
	const numerator = value >= 0n ? value * scale : 0n;
	return (numerator * 1_000_000n) / denominator <= Number.MAX_SAFE_INTEGER
		? { numerator, denominator }
		: null;
}

function compareVideoTimes(a: VideoTime, b: VideoTime): bigint {
	return a.numerator * b.denominator - b.numerator * a.denominator;
}

function reachesVideoThreshold(
	start: VideoTime,
	end: VideoTime,
	minimumMs: number,
): boolean {
	return (
		compareVideoTimes(end, start) * 1000n >=
		BigInt(minimumMs) * start.denominator * end.denominator
	);
}

function reportVideoTimeMs(time: VideoTime): number {
	return Number(
		(time.numerator * 2000n + time.denominator) / (2n * time.denominator),
	);
}

function boundedLimit(value: number | undefined, fallback: number): number {
	if (value === undefined) return fallback;
	if (!Number.isSafeInteger(value) || value < 1 || value > fallback) {
		throw new RangeError("File QC parser limit is outside its supported range");
	}
	return value;
}

function validInventory(streams: readonly number[]): boolean {
	return (
		streams.length <= MAX_TRACKS &&
		new Set(streams).size === streams.length &&
		streams.every((stream) => Number.isSafeInteger(stream) && stream >= 0)
	);
}

function logEntry(line: string) {
	const bare = BARE_LOG.exec(line);
	if (bare?.[1] && bare[2] !== undefined) {
		return { context: "", level: bare[1], message: bare[2].trimEnd() };
	}
	const contextual = CONTEXT_LOG.exec(line);
	if (contextual?.[1] && contextual[2] && contextual[3] !== undefined) {
		return {
			context: contextual[1],
			level: contextual[2],
			message: contextual[3].trimEnd(),
		};
	}
	return null;
}

function inputDiagnostic(context: string, message: string): boolean {
	if (
		/^(?:out#|[vasd]ost#|[vasd]?enc[# :]|Parsed_|auto_scale|AVFilterGraph|fg#)/iu.test(
			context,
		)
	)
		return false;
	if (
		/^(?:in#\d+\b|[vasd]ist#\d+:\d+\b|[vasd]?dec(?:oder)?[# :])/iu.test(context)
	)
		return true;
	return /\b(?:decod(?:e|er|ing)|demux(?:er|ing)?|corrupt(?:ed|ion)?|invalid NAL unit|invalid data found when processing input)\b/iu.test(
		message,
	);
}

function astatsDetails(): AstatsDetails {
	return {
		peakCentiDb: null,
		rmsCentiDb: null,
		dcOffsetMicro: null,
		flatFactorMilli: null,
		peakCount: null,
		nanCount: null,
		infCount: null,
		peakIsNegativeInfinity: false,
		rmsIsNegativeInfinity: false,
		bitDepth: null,
		sampleCount: null,
	};
}

function loudnessDetails(): LoudnessDetails {
	return {
		integratedCentiLufs: null,
		rangeCentiLu: null,
		truePeakCentiDbTp: null,
		integratedThresholdCentiLufs: null,
		rangeThresholdCentiLufs: null,
		rangeLowCentiLufs: null,
		rangeHighCentiLufs: null,
		truePeakIsNegativeInfinity: false,
	};
}

function astatsWire(stats: AstatsDetails): AstatsMetrics {
	const {
		peakCentiDb,
		rmsCentiDb,
		dcOffsetMicro,
		flatFactorMilli,
		peakCount,
		nanCount,
		infCount,
	} = stats;
	return {
		peakCentiDb,
		rmsCentiDb,
		dcOffsetMicro,
		flatFactorMilli,
		peakCount,
		nanCount,
		infCount,
	};
}

function loudnessWire(details: LoudnessDetails): LoudnessMetrics {
	const { integratedCentiLufs, rangeCentiLu, truePeakCentiDbTp } = details;
	return { integratedCentiLufs, rangeCentiLu, truePeakCentiDbTp };
}

function completeLoudness(details: LoudnessDetails): boolean {
	return (
		[
			details.integratedCentiLufs,
			details.integratedThresholdCentiLufs,
			details.rangeCentiLu,
			details.rangeThresholdCentiLufs,
			details.rangeLowCentiLufs,
			details.rangeHighCentiLufs,
		].every((value) => value !== null) &&
		(details.truePeakCentiDbTp !== null || details.truePeakIsNegativeInfinity)
	);
}

function readAstatsField(
	details: AstatsDetails,
	name: string,
	text: string,
): void {
	switch (name) {
		case "Peak level dB":
			details.peakCentiDb = scaledNumber(text, 100);
			details.peakIsNegativeInfinity = text === "-inf";
			break;
		case "RMS level dB":
			details.rmsCentiDb = scaledNumber(text, 100);
			details.rmsIsNegativeInfinity = text === "-inf";
			break;
		case "DC offset":
			details.dcOffsetMicro = scaledNumber(text, 1_000_000);
			break;
		case "Flat factor": {
			const value = scaledNumber(text, 1000);
			details.flatFactorMilli = value !== null && value >= 0 ? value : null;
			break;
		}
		case "Peak count":
			details.peakCount = nonnegativeInteger(text);
			break;
		case "Number of NaNs":
			details.nanCount = nonnegativeInteger(text);
			break;
		case "Number of Infs":
			details.infCount = nonnegativeInteger(text);
			break;
		case "Bit depth": {
			const values = text.split("/").map(nonnegativeInteger);
			if (values.length <= 4 && values.every((value) => value !== null))
				details.bitDepth = values;
			break;
		}
		case "Number of samples":
			details.sampleCount = nonnegativeInteger(text);
			break;
	}
}

function readLoudnessField(block: LoudnessBlock, line: string): boolean {
	const text = line.trim();
	if (text === "") return true;
	if (
		block.nextRow === LOUDNESS_SUMMARY_ROWS.length &&
		block.windows === undefined
	) {
		const windows = nonnegativeInteger(LOUDNESS_WINDOW_COUNT.exec(text)?.[1]);
		if (windows !== null) {
			block.windows = windows;
			return true;
		}
	}
	const field = /^([^:]+):\s*(\S+)\s+(LUFS|LU|dBFS|dBTP)$/u.exec(text);
	if (block.nextRow !== undefined) {
		const key = field ? `${field[1]}:${field[3]}` : text;
		if (key !== LOUDNESS_SUMMARY_ROWS[block.nextRow]) return false;
		block.nextRow++;
	}
	switch (text) {
		case "Integrated loudness:":
			block.section = "integrated";
			return true;
		case "Loudness range:":
			block.section = "range";
			return true;
		case "True peak:":
			block.section = "peak";
			return true;
	}
	if (!field) return false;

	const [, name, value] = field;
	const parsed = scaledNumber(value, 100);
	const details = block.details;
	if (block.section === "integrated") {
		if (name === "I") details.integratedCentiLufs = parsed;
		if (name === "Threshold") details.integratedThresholdCentiLufs = parsed;
	} else if (block.section === "range") {
		if (name === "LRA" && parsed !== null && parsed >= 0)
			details.rangeCentiLu = parsed;
		if (name === "Threshold") details.rangeThresholdCentiLufs = parsed;
		if (name === "LRA low") details.rangeLowCentiLufs = parsed;
		if (name === "LRA high") details.rangeHighCentiLufs = parsed;
	} else if (block.section === "peak" && name === "Peak") {
		details.truePeakCentiDbTp = parsed;
		details.truePeakIsNegativeInfinity = value === "-inf";
	}
	return true;
}

function byTimestamp<T extends { atMs: number }>(
	values: SampleBuckets<T>,
	withinCoverage: (sample: T) => boolean,
): T[] {
	return [...values.values()]
		.map((samples) => samples.find(withinCoverage))
		.filter((sample) => sample !== undefined)
		.sort((a, b) => a.atMs - b.atMs);
}

function trackTiming(
	stream: number,
	declared: Readonly<Record<number, number | null>> | undefined,
): TrackTiming {
	const declaredEndMs = declared?.[stream] ?? null;
	if (
		declaredEndMs !== null &&
		(!Number.isSafeInteger(declaredEndMs) || declaredEndMs < 0)
	)
		throw new RangeError("Invalid File QC stream end");
	return {
		declaredEndMs,
		observedEndMs: null,
		observedEndPts: null,
		pendingEnd: null,
		fallbackToContainer: declared === undefined,
	};
}

function observeTrackEnd(
	timing: TrackTiming,
	message: string,
	pointer: string,
	useDeclaredUpperBound = false,
): void {
	const heading = METADATA_FRAME.exec(message);
	if (heading) {
		if (timing.pendingEnd) timing.exactEndPts = null;
		const atMs = timestamp(heading[3]);
		timing.pendingEnd =
			atMs === null
				? null
				: {
						atMs,
						pts: parsePts(heading[2]),
						first: heading[1] === "0",
						pointer,
					};
	}
	if (message === `${FILE_QC_EOF_MARKER}=yes`) {
		const end = timing.pendingEnd;
		timing.exactEndPts =
			timing.exactEndPts === undefined && end?.first && end.pointer === pointer
				? end.pts
				: null;
		if (!end) return;
		const { atMs, pts } = end;
		timing.observedEndMs =
			useDeclaredUpperBound && timing.declaredEndMs !== null
				? Math.min(atMs, timing.declaredEndMs)
				: atMs;
		timing.observedEndPts = pts;
		timing.pendingEnd = null;
	}
}

function observeAudioClockStart(track: AudioState, message: string): void {
	if (!message.startsWith("n:")) return;
	const match = FIRST_AUDIO_FRAME.exec(message);
	const firstPts = Number(match?.[1]);
	const sampleRate = Number(match?.[2]);
	track.clockStart =
		track.clockStart === undefined &&
		Number.isSafeInteger(firstPts) &&
		sampleRate >= 1 &&
		sampleRate <= 768_000
			? { firstPts, sampleRate }
			: null;
}

function observedAudioClock(
	track: AudioState,
): AudioPresentationClock | undefined {
	const { clockStart, timing } = track;
	if (!clockStart || timing.exactEndPts == null || timing.pendingEnd) return;
	const endPts = Number(timing.exactEndPts);
	if (Number.isSafeInteger(endPts) && endPts > clockStart.firstPts)
		return { ...clockStart, endPts };
}

/** The projection uses the options and scalar fields recognized by the Lean oracle. */
export function leanFileQcSignals({
	audio,
	video,
	decodeErrors,
}: FileQcAnalysis) {
	return {
		audio: audio.map(
			({ track, silence, channels, overall, loudness, phaseSamples }) => ({
				track,
				silence,
				channels: channels.map(({ channel, stats }) => ({
					channel,
					stats: astatsWire(stats),
				})),
				overall: overall ? astatsWire(overall) : null,
				loudness: loudness ? loudnessWire(loudness) : null,
				phaseSamples,
				invertedPhase: [],
			}),
		),
		video: video.map(({ stream, idet, black, freeze }) => ({
			stream,
			idet,
			black,
			freeze,
		})),
		decodeErrors,
	};
}

type FinishOptions = {
	/** False when processing stopped before EOF. Open intervals then stay unmeasured. */
	completed?: boolean;
};

export function createFileQcParser(options: FileQcParserOptions) {
	const {
		filterInstanceSuffix,
		analyzedAudioStreams,
		loudnessStreams,
		requireExactVideoEnd = false,
		phaseStreams = [],
		onEvent,
		privatePaths = [],
	} = options;
	assertFileQcFilterInstanceSuffix(filterInstanceSuffix);
	const collectLoudnessWindows = options.loudnessTimeSeries === true;
	const minimumBlackMs = options.minimumBlackMs ?? DEFAULT_MINIMUM_BLACK_MS;
	const minimumFreezeMs = options.minimumFreezeMs ?? DEFAULT_MINIMUM_FREEZE_MS;
	if (!Number.isSafeInteger(minimumBlackMs) || minimumBlackMs <= 0)
		throw new RangeError("Invalid File QC black threshold");
	if (!Number.isSafeInteger(minimumFreezeMs) || minimumFreezeMs <= 0)
		throw new RangeError("Invalid File QC freeze threshold");
	let durationMs = options.durationMs;
	if (
		durationMs !== null &&
		(!Number.isSafeInteger(durationMs) || durationMs < 0)
	) {
		throw new RangeError(
			"File QC duration must be a nonnegative integer in milliseconds",
		);
	}
	const eligibleAudio = new Set(
		options.audioTracks
			.filter(({ isDolbyE }) => !isDolbyE)
			.map(({ stream }) => stream),
	);
	const analyzedAudio =
		analyzedAudioStreams === undefined
			? eligibleAudio
			: new Set(analyzedAudioStreams);
	if (
		!validInventory(options.audioTracks.map(({ stream }) => stream)) ||
		(analyzedAudioStreams !== undefined &&
			(!validInventory(analyzedAudioStreams) ||
				analyzedAudioStreams.some((stream) => !eligibleAudio.has(stream)))) ||
		!validInventory(phaseStreams.map(({ stream }) => stream)) ||
		phaseStreams.some(
			({ stream, samplesPerWindow }) =>
				!eligibleAudio.has(stream) ||
				!Number.isSafeInteger(samplesPerWindow) ||
				samplesPerWindow < 1,
		) ||
		!validInventory(options.videoTracks) ||
		(collectLoudnessWindows && loudnessStreams === undefined) ||
		(loudnessStreams !== undefined &&
			(!validInventory(loudnessStreams) ||
				loudnessStreams.some((stream) => !eligibleAudio.has(stream))))
	) {
		throw new RangeError("Invalid File QC stream inventory");
	}

	const lineLength = boundedLimit(
		options.limits?.lineLength,
		DEFAULT_LIMITS.lineLength,
	);
	const maxIntervals = boundedLimit(
		options.limits?.intervals,
		DEFAULT_LIMITS.intervals,
	);
	const maxSamples = boundedLimit(
		options.limits?.samples,
		DEFAULT_LIMITS.samples,
	);
	const truncated = {
		stderrLines: 0,
		progressLines: 0,
		phaseLines: 0,
		intervals: 0,
		intervalEdges: 0,
		samples: 0,
		filterInstances: 0,
	};
	const phaseByStream = new Map(
		phaseStreams.map(({ stream, samplesPerWindow }) => [
			stream,
			{ samplesPerWindow, windows: 0, pending: null, incomplete: false },
		]),
	);
	const audio: AudioState[] = options.audioTracks.map((track) => ({
		track: { ...track },
		soundMeter: options.captureScene ? createSoundMeter() : undefined,
		meter: channelMeter(),
		presentationUnavailable: false,
		timing: trackTiming(track.stream, options.audioTrackEndsMs),
		silence: { open: null, intervals: [], pending: [] },
		channels: new Map(),
		overall: null,
		astats: new Map(),
		loudness: null,
		loudnessSamples: new Map(),
		loudnessWindows: 0,
		loudnessWindowReceipt: null,
		phase: phaseByStream.get(track.stream) ?? null,
		phaseSamples: new Map(),
	}));
	const video: VideoState[] = options.videoTracks.map((stream) => ({
		stream,
		lumaMeter: options.captureScene ? createLumaMeter() : undefined,
		motionMeter: options.captureScene ? createLumaMeter("YDIF") : undefined,
		presentationUnavailable: false,
		timingUnavailable: false,
		timing: trackTiming(stream, options.videoTrackEndsMs),
		observedEndUs: null,
		decodedEnd: null,
		repeated: new Map(),
		idet: new Map(),
		black: [],
		freezeEdges: [],
		cropSamples: new Map(),
	}));
	// Filter instance names use type ordinals; evidence uses global ffprobe indices.
	// Excluded audio tracks occupy their original positions in the graph inventory.
	const audioByTag = new Map(
		audio
			.toSorted((a, b) => a.track.stream - b.track.stream)
			.map((track, ordinal) => [`a${ordinal}`, track]),
	);
	const videoByTag = new Map(
		video
			.toSorted((a, b) => a.stream - b.stream)
			.map((track, ordinal) => [`v${ordinal}`, track]),
	);
	const expectedLoudness =
		loudnessStreams === undefined ? null : new Set(loudnessStreams);
	const waves = new Map(
		(options.waveTaps ?? []).map((tap) => [tap.tag, channelWave(tap)]),
	);
	const pairTaps = new Map(
		(options.reviewPairs ?? []).map((pair) => [
			pair.tag,
			{
				...pair,
				samples: [] as PhaseSample[],
				incomplete: false,
				pending: null as number | null,
			},
		]),
	);
	const progress: FileQcAnalysis["progress"] = {
		outTimeUs: null,
		speed: null,
		ended: false,
	};
	const decodeErrors: Diagnostics = { count: 0, evidence: [] };
	const processErrors: Diagnostics = { count: 0, evidence: [] };
	let activeLoudness: LoudnessBlock | null = null;
	let analysis: FileQcAnalysis | undefined;
	let retainedSampleBuckets = 0;
	let progressBlockTimeUs: number | null = null;
	let terminalTimeUs: number | null = null;
	let graphReinitialized = false;
	let scopedMediaErrors = 0;
	let loudnessIncomplete = false;

	function emitAudio(track: AudioState, signal: AudioEvent): void {
		onEvent?.({ audio: { stream: track.track.stream, signal } });
	}

	function emitVideo(track: VideoState, signal: VideoEvent): void {
		onEvent?.({ video: { stream: track.stream, signal } });
	}

	function clipRange(
		start: number,
		end: number,
		bound = durationMs,
	): FileQcInterval | null {
		const startMs = bound === null ? start : Math.min(bound, start);
		const endMs = bound === null ? end : Math.min(bound, end);
		return startMs < endMs ? { startMs, endMs } : null;
	}

	function boundedTrackEnd(timing: TrackTiming): number | null {
		const endMs = timing.observedEndMs ?? timing.declaredEndMs;
		if (endMs === null) return timing.fallbackToContainer ? durationMs : null;
		return durationMs === null ? endMs : Math.min(durationMs, endMs);
	}

	function finishRanges(
		ranges: FileQcInterval[],
		endMs: number | null,
		minimumMs = 1,
	) {
		return ranges
			.map(({ startMs, endMs: end }) =>
				clipRange(startMs, end, endMs ?? durationMs),
			)
			.filter(
				(interval): interval is FileQcInterval =>
					interval !== null && interval.endMs - interval.startMs >= minimumMs,
			);
	}

	function appendRange(state: IntervalState, start: number, end: number): void {
		const interval = clipRange(start, end);
		if (!interval) return;
		if (state.intervals.length >= maxIntervals) {
			state.overflow = true;
			truncated.intervals++;
			return;
		}
		state.intervals.push(interval);
	}

	function appendVideoRange(
		ranges: VideoRange[],
		start: VideoTime,
		end: VideoTime,
		closedBy?: VideoRange["closedBy"],
	) {
		if (compareVideoTimes(start, end) >= 0n) return;
		if (ranges.length >= maxIntervals) {
			truncated.intervals++;
			return;
		}
		ranges.push({ start, end, closedBy });
	}

	function videoEndUs(track: VideoState): number | null {
		if (track.observedEndUs !== null || requireExactVideoEnd)
			return track.observedEndUs;
		const estimateMs = boundedTrackEnd(track.timing) ?? durationMs;
		if (estimateMs === null) return null;
		const estimateUs = estimateMs * 1_000;
		return Number.isSafeInteger(estimateUs) ? estimateUs : null;
	}

	function finishVideoRanges(
		ranges: readonly VideoRange[],
		end: VideoTime | null,
		minimumMs: number,
	): FileQcInterval[] {
		const measured: FileQcInterval[] = [];
		for (const range of ranges) {
			const boundedEnd =
				end && compareVideoTimes(end, range.end) < 0n ? end : range.end;
			if (!reachesVideoThreshold(range.start, boundedEnd, minimumMs)) continue;
			measured.push({
				startMs: reportVideoTimeMs(range.start),
				endMs: reportVideoTimeMs(boundedEnd),
			});
		}
		return measured;
	}

	function finishVideoFreeze(
		edges: readonly VideoEdge[],
		end: VideoTime | null,
		completed: boolean,
	) {
		let open: VideoTime | null = null;
		const ranges: VideoRange[] = [];
		for (const { starts, at } of edges) {
			if (starts) {
				if (!end || compareVideoTimes(at, end) < 0n) open ??= at;
			} else if (open && compareVideoTimes(at, open) >= 0n) {
				appendVideoRange(ranges, open, at);
				open = null;
			}
		}
		if (completed && end && open) {
			appendVideoRange(ranges, open, end);
			open = null;
		}
		return {
			freeze: finishVideoRanges(ranges, end, minimumFreezeMs),
			openFreezeAtMs: open ? reportVideoTimeMs(open) : null,
		};
	}

	function withinDuration(atMs: number): boolean {
		return durationMs === null || atMs < durationMs;
	}

	function applyIntervalEdge(
		state: IntervalState,
		starts: boolean,
		atMs: number,
	): void {
		if (starts) {
			if (state.open === null && withinDuration(atMs)) state.open = atMs;
			return;
		}
		// Equal ends consume an empty opening; reversed ends leave it open.
		if (state.open === null || atMs < state.open) return;
		appendRange(state, state.open, atMs);
		state.open = null;
	}

	function intervalEdge(
		state: IntervalState,
		starts: boolean,
		atMs: number,
	): void {
		if (durationMs !== null) {
			applyIntervalEdge(state, starts, atMs);
			return;
		}
		// A later successful progress endpoint can disqualify an earlier start.
		if (state.pending.length < 2 * maxIntervals + 2)
			state.pending.push({ starts, atMs });
		else {
			state.overflow = true;
			truncated.intervalEdges++;
		}
	}

	function finishInterval(
		state: IntervalState,
		completed: boolean,
		endMs: number | null,
		minimumMs?: number,
	): void {
		for (const { starts, atMs } of state.pending)
			applyIntervalEdge(state, starts, atMs);
		state.pending.length = 0;
		if (endMs !== null && state.open !== null && state.open >= endMs)
			state.open = null;
		if (completed && endMs !== null) applyIntervalEdge(state, false, endMs);
		state.intervals = finishRanges(state.intervals, endMs, minimumMs);
	}

	function addSample<T extends { atMs: number }>(
		series: SampleBuckets<T>,
		sample: T,
		admissionEndMs = durationMs,
	): void {
		if (admissionEndMs !== null && sample.atMs >= admissionEndMs) return;
		const bucket = Math.floor(sample.atMs / 1000);
		const retained = series.get(bucket);
		if (retained) {
			// Keep candidates in descending time order until the precise track
			// end or fallback EOF determines which observation can be reported.
			const position = retained.findIndex(({ atMs }) => atMs <= sample.atMs);
			if (position === -1) retained.push(sample);
			else retained.splice(position, 0, sample);
			if (retained.length > MAX_SAMPLES_PER_BUCKET) {
				retained.pop();
				truncated.samples++;
			}
			return;
		}
		if (
			series.size >= maxSamples ||
			retainedSampleBuckets >= MAX_RETAINED_SAMPLE_BUCKETS
		) {
			truncated.samples++;
			return;
		}
		retainedSampleBuckets++;
		series.set(bucket, [sample]);
	}

	function noteDiagnostic(
		context: string,
		level: string,
		message: string,
		namedFilter: boolean,
	): void {
		const decode = !namedFilter && inputDiagnostic(context, message);
		const holder = decode ? decodeErrors : processErrors;
		holder.count++;
		// Beyond the evidence cap the Lean reducer only needs to count the events.
		if (holder.evidence.length >= MAX_DIAGNOSTICS && (!decode || !onEvent))
			return;
		let safe = redactSecrets(message);
		for (const path of privatePaths) {
			if (path) safe = safe.replaceAll(path, "[LOCAL_MEDIA]");
		}
		const error: Diagnostic = {
			atMs:
				progress.outTimeUs === null
					? null
					: Math.round(progress.outTimeUs / 1000),
			level: level === "error" ? "ERROR" : "FATAL",
			message: Array.from(safe.replace(/[\p{Cc}\p{Cs}]/gu, " ").trim())
				.slice(0, MAX_DIAGNOSTIC_LENGTH)
				.join(""),
		};
		if (holder.evidence.length < MAX_DIAGNOSTICS) holder.evidence.push(error);
		if (decode) onEvent?.({ decodeError: { error } });
	}

	function noteScopedMediaDiagnostic(
		context: string,
		level: string,
		message: string,
	) {
		noteDiagnostic(context, level, message, true);
		scopedMediaErrors++;
	}

	function flushLoudness(): void {
		if (!activeLoudness) return;
		const { audio, details, nextRow, windows } = activeLoudness;
		activeLoudness = null;
		if (expectedLoudness) {
			if (
				!expectedLoudness.has(audio.track.stream) ||
				audio.loudness !== null ||
				nextRow !== LOUDNESS_SUMMARY_ROWS.length ||
				!completeLoudness(details)
			) {
				loudnessIncomplete = true;
				options.shadow?.badWindow(audio.track.stream);
				return;
			}
			audio.loudness = details;
			audio.loudnessWindowReceipt = windows ?? null;
			options.shadow?.receipt(audio.track.stream, audio.loudnessWindowReceipt);
			return;
		}
		audio.loudness = details;
		emitAudio(audio, { ebur128Summary: { metrics: loudnessWire(details) } });
	}

	function finishAstats(track: AudioState, block: AstatsBlock): void {
		const { channel, stats } = block;
		if (channel === null) {
			track.overall = stats;
			emitAudio(track, { astatsOverall: { stats: astatsWire(stats) } });
			return;
		}
		track.channels.delete(channel);
		track.channels.set(channel, stats);
		emitAudio(track, { astatsChannel: { channel, stats: astatsWire(stats) } });
	}

	function parseAstats(
		track: AudioState,
		pointer: string,
		message: string,
	): void {
		const match = ASTATS_CHANNEL.exec(message);
		const block = track.astats.get(pointer);
		if (match || message === "Overall") {
			if (block) {
				finishAstats(track, block);
				track.astats.delete(pointer);
			}
			const channel = nonnegativeInteger(match?.[1]);
			if (
				match &&
				(channel === null || channel < 1 || channel > MAX_CHANNELS)
			) {
				if (channel !== null && channel > MAX_CHANNELS)
					truncated.filterInstances++;
				return;
			}
			if (track.astats.size >= MAX_FILTER_INSTANCES) {
				truncated.filterInstances++;
				return;
			}
			track.astats.set(pointer, { channel, stats: astatsDetails() });
			return;
		}
		const field = ASTATS_VALUE.exec(message);
		if (block && field?.[1] && field[2])
			readAstatsField(block.stats, field[1], field[2]);
	}

	function parseEbur128(
		track: AudioState,
		pointer: string,
		message: string,
	): void {
		if (message === "Summary:") {
			activeLoudness = {
				audio: track,
				pointer,
				section: null,
				details: loudnessDetails(),
				nextRow: expectedLoudness ? 0 : undefined,
			};
			return;
		}
		if (
			expectedLoudness &&
			(!collectLoudnessWindows || !expectedLoudness.has(track.track.stream))
		)
			return;
		const atMs = timestamp(TIME.exec(message)?.[1]);
		const values = /\bM:\s*(\S+)\s+S:\s*(\S+)\s+I:\s*(\S+)/u.exec(message);
		if (atMs === null || !values) {
			if (message.trim() && /(?:^|\s)(?:t|M|S|I):/u.test(message))
				options.shadow?.badWindow(track.track.stream);
			return;
		}
		if (collectLoudnessWindows) {
			if (
				values
					.slice(1)
					.some(
						(value) => value !== "-inf" && scaledNumber(value, 100) === null,
					)
			) {
				options.shadow?.badWindow(track.track.stream);
				return;
			}
			track.loudnessWindows++;
			options.shadow?.window(
				track.track.stream,
				track.loudnessWindows,
				values[2],
			);
			track.soundMeter?.observe(atMs, scaledNumber(values[1], 100));
			if (options.channelCounts?.[track.track.stream])
				track.meter.observe(atMs, message);
		}
		addSample(track.loudnessSamples, {
			atMs,
			momentaryCentiLufs: scaledNumber(values[1], 100),
			shortTermCentiLufs: scaledNumber(values[2], 100),
			integratedCentiLufs: scaledNumber(values[3], 100),
		});
	}

	function parseIdet(
		track: VideoState,
		pointer: string,
		message: string,
	): void {
		const repeated = REPEATED_FIELDS.exec(message);
		if (repeated) {
			const repeatNeither = nonnegativeInteger(repeated[1]);
			const repeatTop = nonnegativeInteger(repeated[2]);
			const repeatBottom = nonnegativeInteger(repeated[3]);
			if (
				repeatNeither === null ||
				repeatTop === null ||
				repeatBottom === null
			) {
				track.repeated.delete(pointer);
				return;
			}
			if (
				!track.repeated.has(pointer) &&
				track.repeated.size >= MAX_FILTER_INSTANCES
			) {
				truncated.filterInstances++;
				return;
			}
			track.repeated.set(pointer, { repeatNeither, repeatTop, repeatBottom });
			return;
		}

		const multi = MULTI_FRAME_FIELDS.exec(message);
		if (!multi) return;
		const repetitions = track.repeated.get(pointer);
		track.repeated.delete(pointer);
		const tff = nonnegativeInteger(multi[1]);
		const bff = nonnegativeInteger(multi[2]);
		const progressive = nonnegativeInteger(multi[3]);
		const undetermined = nonnegativeInteger(multi[4]);
		if (
			!repetitions ||
			tff === null ||
			bff === null ||
			progressive === null ||
			undetermined === null
		)
			return;
		const summary = {
			pointer,
			counts: { tff, bff, progressive, undetermined, ...repetitions },
		};
		if (!track.idet.has(pointer) && track.idet.size >= MAX_FILTER_INSTANCES) {
			truncated.filterInstances++;
			return;
		}
		if (
			!track.idet.has(pointer) ||
			Object.values(summary.counts).some((count) => count > 0)
		) {
			track.idet.set(pointer, summary);
		}
		emitVideo(track, { idetSummary: summary });
	}

	function parseAudio(
		track: AudioState,
		filter: string,
		pointer: string,
		message: string,
	): void {
		if (track.track.isDolbyE) return;
		switch (filter) {
			case "silencedetect": {
				const edge = SILENCE_EDGE.exec(message);
				const atMs = timestamp(edge?.[2]);
				if (!edge || atMs === null) return;
				const starts = edge[1] === "start";
				intervalEdge(track.silence, starts, atMs);
				emitAudio(
					track,
					starts ? { silenceStart: { atMs } } : { silenceEnd: { atMs } },
				);
				break;
			}
			case "astats":
				parseAstats(track, pointer, message);
				break;
			case "ebur128":
				parseEbur128(track, pointer, message);
				break;
		}
	}

	function parseVideo(
		track: VideoState,
		filter: string,
		pointer: string,
		message: string,
	): void {
		switch (filter) {
			case "metadata":
				track.lumaMeter?.observe(pointer, message);
				break;
			case "idet":
				parseIdet(track, pointer, message);
				break;
			case "blackdetect": {
				const ticks = BLACK_TICKS.exec(message);
				if (ticks?.[1] && ticks[2] && ticks[3] && ticks[4])
					options.shadow?.videoRange(ticks[1], ticks[2], ticks[3], ticks[4]);
				const legacy = ticks ? null : BLACK_RANGE.exec(message);
				if (!ticks && !legacy) {
					if (requireExactVideoEnd && message.startsWith("black_start_pts:"))
						track.timingUnavailable = true;
					return;
				}
				const start = ticks
					? decodedVideoTime(ticks[1], ticks[3], ticks[4])
					: legacyVideoTime(legacy?.[1]);
				const end = ticks
					? decodedVideoTime(ticks[2], ticks[3], ticks[4])
					: legacyVideoTime(legacy?.[2]);
				if (requireExactVideoEnd && (!ticks || !start || !end)) {
					track.timingUnavailable = true;
					return;
				}
				if (
					!start ||
					!end ||
					!reachesVideoThreshold(start, end, minimumBlackMs)
				)
					return;
				const legacyDuration = numberOf(legacy?.[3]);
				if (legacyDuration !== null && legacyDuration < minimumBlackMs / 1000)
					return;
				if (track.black.length >= maxIntervals) options.shadow?.videoOverflow();
				const closedBy = ticks?.[5];
				appendVideoRange(
					track.black,
					start,
					end,
					closedBy === "frame" || closedBy === "padding" ? closedBy : undefined,
				);
				if (!requireExactVideoEnd) {
					emitVideo(track, {
						blackInterval: {
							interval: {
								startMs: reportVideoTimeMs(start),
								endMs: reportVideoTimeMs(end),
							},
						},
					});
				}
				break;
			}
			case "freezedetect": {
				const ticks = FREEZE_TICKS.exec(message);
				const edge = ticks ?? FREEZE_EDGE.exec(message);
				if (!edge) {
					if (
						requireExactVideoEnd &&
						/^lavfi\.freezedetect\.freeze_(?:start|end)_pts:/u.test(message)
					)
						track.timingUnavailable = true;
					return;
				}
				const at = ticks
					? decodedVideoTime(ticks[2], ticks[3], ticks[4])
					: legacyVideoTime(edge[2]);
				if (requireExactVideoEnd && (!ticks || !at)) {
					track.timingUnavailable = true;
					return;
				}
				if (!at) return;
				const starts = edge[1] === "start";
				if (track.freezeEdges.length < 2 * maxIntervals + 2)
					track.freezeEdges.push({ starts, at });
				else truncated.intervalEdges++;
				const atMs = reportVideoTimeMs(at);
				emitVideo(
					track,
					starts ? { freezeStart: { atMs } } : { freezeEnd: { atMs } },
				);
				break;
			}
			case "tpad": {
				const ticks = VIDEO_FRAME_END.exec(message);
				const end = decodedVideoTime(ticks?.[1], ticks?.[2], ticks?.[3]);
				if (end && end.numerator > 0n) {
					track.decodedEnd = end;
					options.shadow?.videoEnd(end);
					track.observedEndUs = Number(
						(end.numerator * 1_000_000n) / end.denominator,
					);
				}
				break;
			}
			case "activeareadetect":
			case "bitovp_active_area": {
				track.activeArea ??= {
					version: 1,
					observations: 0,
					unknown: { signal: 0, format: 0, clock: 0 },
				};
				const evidence = track.activeArea;
				evidence.observations++;
				const reason = /^active=unknown reason=(signal|format|clock)$/u.exec(
					message,
				)?.[1];
				if (reason === "signal" || reason === "format" || reason === "clock") {
					evidence.unknown[reason]++;
					break;
				}

				const match = ACTIVE_AREA.exec(message);
				const at = decodedVideoTime(match?.[1], match?.[2], match?.[3]);
				const pictureWidth = Number(match?.[4]);
				const pictureHeight = Number(match?.[5]);
				const width = Number(match?.[6]);
				const height = Number(match?.[7]);
				const x = Number(match?.[8]);
				const y = Number(match?.[9]);
				if (
					!at ||
					pictureWidth > 2_147_483_647 ||
					pictureHeight > 2_147_483_647 ||
					width % 2 !== 0 ||
					height % 2 !== 0 ||
					x + width > pictureWidth ||
					y + height > pictureHeight
				) {
					noteDiagnostic(
						"",
						"error",
						"Invalid active-picture observation",
						true,
					);
					break;
				}
				// Preserve the rational timestamp through the decoded-end check.
				addSample(
					track.cropSamples,
					{ at, atMs: reportVideoTimeMs(at), width, height, x, y },
					requireExactVideoEnd ? null : durationMs,
				);
				break;
			}
		}
	}

	function stderrLine(line: string, terminated: boolean): void {
		const entry = logEntry(line);
		if (entry && options.shadow?.route(entry, terminated)) return;
		if (!entry) {
			if (
				activeLoudness &&
				(line.trim() === "" || /^\s/u.test(line)) &&
				readLoudnessField(activeLoudness, line)
			)
				return;
			flushLoudness();
			return;
		}
		const named = NAMED_FILTER.exec(entry.context);
		if (named && named[3] !== filterInstanceSuffix) {
			flushLoudness();
			return;
		}
		const filter = named?.[1];
		const tag = named?.[2];
		const pointer = named?.[4];
		const audioTrack = tag ? audioByTag.get(tag) : undefined;
		if (
			activeLoudness &&
			entry.level === "info" &&
			filter === "ebur128" &&
			audioTrack === activeLoudness.audio &&
			pointer === activeLoudness.pointer &&
			readLoudnessField(activeLoudness, entry.message)
		) {
			return;
		}
		flushLoudness();
		if (
			entry.level === "warning" &&
			/^(?:in#0(?:\/mov,mp4,m4a,3gp,3g2,mj2)?|mov,mp4,m4a,3gp,3g2,mj2) @ 0x[0-9a-f]+$/iu.test(
				entry.context,
			)
		) {
			const scope =
				/^File QC (audio|video) presentation unverified: stream=(\d+)$/u.exec(
					entry.message,
				);
			if (scope) {
				const stream = Number(scope[2]);
				if (scope[1] === "audio" && !analyzedAudio.has(stream)) return;
				const track =
					scope[1] === "audio"
						? audio.find((entry) => entry.track.stream === stream)
						: video.find((entry) => entry.stream === stream);
				if (track && !track.presentationUnavailable) {
					track.presentationUnavailable = true;
					noteScopedMediaDiagnostic(entry.context, "error", entry.message);
				}
				return;
			}
		}
		if (
			entry.level === "info" &&
			/^fc#\d+ @ 0x[0-9a-f]+$/iu.test(entry.context) &&
			/^Reconfiguring filter graph(?: because .+)?$/u.test(entry.message)
		) {
			if (!graphReinitialized)
				noteDiagnostic(
					entry.context,
					"error",
					"FFmpeg reconfigured the File QC filter graph",
					true,
				);
			graphReinitialized = true;
			return;
		}
		if (
			entry.level === "warning" &&
			/^in#\d+\b/u.test(entry.context) &&
			/^corrupt input packet in stream \d+$/u.test(entry.message)
		) {
			noteDiagnostic(entry.context, "error", entry.message, false);
			return;
		}
		if (
			entry.level === "error" &&
			entry.message === "Decoded video frame end is unavailable" &&
			(filter === "tpad" ||
				/^Parsed_tpad_\d+ @ 0x[0-9a-f]+$/iu.test(entry.context))
		) {
			const selected = tag ? videoByTag.get(tag) : undefined;
			for (const track of selected ? [selected] : video)
				track.timingUnavailable = true;
			noteScopedMediaDiagnostic(entry.context, entry.level, entry.message);
			return;
		}
		if (
			entry.level === "fatal" ||
			entry.level === "error" ||
			entry.level === "panic"
		) {
			noteDiagnostic(entry.context, entry.level, entry.message, named !== null);
			return;
		}
		if (
			graphReinitialized ||
			entry.level !== "info" ||
			!filter ||
			!tag ||
			!pointer
		)
			return;
		if (filter === "ametadata" && tag.startsWith("p")) {
			const wave = waves.get(tag);
			if (wave) {
				const frame = METADATA_FRAME.exec(entry.message);
				if (frame) wave.frame(pointer, Number(frame[1]), Number(frame[2]));
				else if (entry.message) wave.observe(pointer, entry.message);
				return;
			}
			const pair = pairTaps.get(tag);
			if (pair) {
				if (pair.incomplete || !entry.message) return;
				const frame = METADATA_FRAME.exec(entry.message);
				if (frame) {
					const atMs = timestamp(frame[3]);
					if (
						pair.pending !== null ||
						nonnegativeInteger(frame[1]) !== pair.samples.length ||
						atMs === null ||
						parsePts(frame[2]) === null
					)
						pair.incomplete = true;
					else pair.pending = atMs;
				} else {
					const value = numberOf(
						/^lavfi\.aphasemeter\.phase=(\S+)$/u.exec(entry.message)?.[1],
					);
					if (
						pair.pending === null ||
						pair.samples.length >= maxSamples ||
						value === null ||
						Math.abs(value) > 1
					)
						pair.incomplete = true;
					else
						pair.samples.push({
							atMs: pair.pending,
							correlationMilli: Math.round(value * 1000),
						});
					pair.pending = null;
				}
				return;
			}
			const phaseTrack = audioByTag.get(`a${tag.slice(1)}`);
			if (
				phaseTrack?.phase &&
				!phaseTrack.presentationUnavailable &&
				entry.message !== ""
			)
				parsePhase(phaseTrack, phaseTrack.phase, entry.message);
			return;
		}
		// The secondary metadata tap measures differences on the same video.
		if (
			options.captureScene &&
			filter === "metadata" &&
			tag === "v1" &&
			video.length === 1
		) {
			video[0]?.motionMeter?.observe(pointer, entry.message);
			return;
		}
		const videoTrack = videoByTag.get(tag);
		if (audioTrack && !audioTrack.presentationUnavailable) {
			if (filter === "ametadata")
				observeTrackEnd(audioTrack.timing, entry.message, pointer);
			else if (filter === "ashowinfo" && options.captureAudioClock)
				observeAudioClockStart(audioTrack, entry.message);
			else parseAudio(audioTrack, filter, pointer, entry.message);
		}
		if (videoTrack && !videoTrack.presentationUnavailable) {
			if (filter === "metadata" && !requireExactVideoEnd)
				observeTrackEnd(videoTrack.timing, entry.message, pointer, true);
			else parseVideo(videoTrack, filter, pointer, entry.message);
		}
	}

	function progressLine(line: string): void {
		if (line.startsWith("out_time_us=")) {
			progressBlockTimeUs = nonnegativeInteger(line.slice(12).trim());
			progress.outTimeUs = progressBlockTimeUs;
		} else if (line.startsWith("speed=")) {
			const speed = numberOf(line.slice(6).trim().replace(/x$/u, ""));
			progress.speed = speed !== null && speed >= 0 ? speed : null;
		} else if (line === "progress=continue") {
			progressBlockTimeUs = null;
		} else if (line === "progress=end") {
			progress.ended = true;
			terminalTimeUs = progressBlockTimeUs;
			progressBlockTimeUs = null;
		}
	}

	const stderr = createLineReader(lineLength, stderrLine, (prefix) => {
		if (options.shadow?.dropped(prefix)) return;
		truncated.stderrLines++;
		flushLoudness();
		// A dropped heading may change the section. Reset per-instance headings
		// before subsequent rows can attach themselves to stale metrics.
		for (const track of audio) {
			for (const block of track.astats.values()) finishAstats(track, block);
			track.astats.clear();
		}
		for (const track of video) track.repeated.clear();
	});
	const progressPipe = createLineReader(lineLength, progressLine, () => {
		truncated.progressLines++;
		progressBlockTimeUs = null;
	});

	function parsePhase(track: AudioState, phase: PhaseState, message: string) {
		const frame = METADATA_FRAME.exec(message);
		if (frame) {
			if (
				phase.pending !== null ||
				nonnegativeInteger(frame[1]) !== phase.windows
			) {
				phase.incomplete = true;
			}
			const atMs = timestamp(frame[3]);
			const pts = parsePts(frame[2]);
			phase.pending = atMs === null || pts === null ? null : { atMs, pts };
			return;
		}

		const value = numberOf(
			/^lavfi\.aphasemeter\.phase=(\S+)$/u.exec(message)?.[1],
		);
		if (phase.pending === null || value === null || value < -1 || value > 1) {
			phase.incomplete = true;
			truncated.phaseLines++;
		} else {
			phase.windows++;
			addSample(
				track.phaseSamples,
				{
					...phase.pending,
					correlationMilli: Math.round(value * 1000) || 0,
				},
				null,
			);
		}
		phase.pending = null;
	}

	function ensureOpen(): void {
		if (analysis) throw new Error("File QC parser has finished");
	}

	return {
		writeStderr(chunk: Chunk): void {
			ensureOpen();
			stderr.write(chunk);
		},
		writeProgress(chunk: Chunk): void {
			ensureOpen();
			progressPipe.write(chunk);
		},
		finish({ completed = true }: FinishOptions = {}): FileQcAnalysis {
			if (analysis) return analysis;
			progressPipe.finish();
			stderr.finish();
			flushLoudness();
			let phaseIncomplete = false;
			for (const track of audio) {
				if (track.presentationUnavailable) continue;
				for (const block of track.astats.values()) finishAstats(track, block);
				track.astats.clear();
				const { phase } = track;
				if (!phase) continue;
				const samples = track.overall?.sampleCount ?? 0;
				// asetnsamples emits one frame per full window and the unpadded remainder.
				if (
					phase.incomplete ||
					phase.pending !== null ||
					track.timing.observedEndPts === null ||
					samples === 0 ||
					phase.windows !== Math.ceil(samples / phase.samplesPerWindow)
				) {
					track.phaseSamples.clear();
					phaseIncomplete = true;
				}
			}
			if (
				completed &&
				options.requireActiveArea &&
				video.some(
					(track) => !track.presentationUnavailable && !track.activeArea,
				)
			) {
				noteScopedMediaDiagnostic(
					"",
					"error",
					"FFmpeg did not emit active-picture observations",
				);
			}
			// The CLI can flush available frames and report progress=end after a
			// demux or decode failure. The prefix does not establish whole-file EOF.
			const nativeExitedCleanly = completed && decodeErrors.count === 0;
			const processHasOnlyScopedErrors = () =>
				nativeExitedCleanly && processErrors.count === scopedMediaErrors;
			let audioCompleted = processHasOnlyScopedErrors();
			completed = audioCompleted && scopedMediaErrors === 0;
			// Scope errors apply to their own tracks. If the scan is incomplete,
			// retain audio measurements only with this track's successful EOF receipt.
			const mayFinishAudio = (track: AudioState) =>
				audioCompleted &&
				!track.presentationUnavailable &&
				(completed || (progress.ended && track.timing.observedEndPts !== null));
			if (audioCompleted && phaseIncomplete) {
				noteDiagnostic(
					"",
					"error",
					"FFmpeg did not emit complete stereo phase evidence",
					true,
				);
				audioCompleted = false;
				completed = false;
			}
			if (completed && video.some((track) => track.timingUnavailable)) {
				noteScopedMediaDiagnostic(
					"",
					"error",
					"FFmpeg did not emit exact video interval boundaries",
				);
				completed = false;
			}
			if (
				completed &&
				requireExactVideoEnd &&
				video.some((track) => track.observedEndUs === null)
			) {
				noteScopedMediaDiagnostic(
					"",
					"error",
					"FFmpeg did not emit a decoded video frame end",
				);
				completed = false;
			}
			if (expectedLoudness) {
				// Validate the native window count before one-hertz thinning.
				const missingEvidence = audio.some(
					({
						track,
						presentationUnavailable,
						loudness,
						loudnessWindows,
						loudnessWindowReceipt,
					}) =>
						!presentationUnavailable &&
						expectedLoudness.has(track.stream) &&
						(loudness === null ||
							(collectLoudnessWindows &&
								loudnessWindows !== loudnessWindowReceipt)),
				);
				if (audioCompleted && (loudnessIncomplete || missingEvidence)) {
					noteDiagnostic(
						"",
						"error",
						"FFmpeg did not emit complete loudness evidence",
						true,
					);
					audioCompleted = false;
					completed = false;
				}
				for (const track of audio) {
					if (!mayFinishAudio(track)) {
						track.loudness = null;
						track.loudnessSamples.clear();
					} else if (track.loudness) {
						emitAudio(track, {
							ebur128Summary: { metrics: loudnessWire(track.loudness) },
						});
					}
				}
			}
			if (durationMs === null && completed && terminalTimeUs !== null) {
				durationMs = Math.max(
					Math.round(terminalTimeUs / 1000),
					...[...audio, ...video].map(
						({ timing }) => timing.observedEndMs ?? 0,
					),
					...video.map(({ observedEndUs }) =>
						Math.round((observedEndUs ?? 0) / 1_000),
					),
				);
			}
			for (const track of audio) {
				finishInterval(
					track.silence,
					mayFinishAudio(track),
					boundedTrackEnd(track.timing),
				);
				if (track.silence.overflow)
					options.shadow?.silenceOverflow(track.track.stream);
			}
			analysis = {
				durationMs,
				audio: audio.map((track) => {
					if (track.presentationUnavailable) {
						return {
							track: track.track,
							silence: [],
							openSilenceAtMs: null,
							channels: [],
							overall: null,
							loudness: null,
							loudnessSamples: [],
							phaseSamples: [],
						};
					}
					const endMs = boundedTrackEnd(track.timing) ?? durationMs;
					const endPts = track.timing.observedEndPts;
					const clock =
						completed && progress.ended && options.captureAudioClock
							? observedAudioClock(track)
							: undefined;
					const phaseSamples = byTimestamp(
						track.phaseSamples,
						({ pts }) => endPts !== null && pts !== null && pts < endPts,
					).map(({ atMs, correlationMilli }) => ({ atMs, correlationMilli }));
					for (const sample of phaseSamples)
						emitAudio(track, { phaseSample: { sample } });
					const waveTap = options.waveTaps?.find(
						(tap) => tap.stream === track.track.stream,
					);
					const signedWave =
						completed && progress.ended && !truncated.stderrLines && waveTap
							? waves
									.get(waveTap.tag)
									?.finish(
										track.overall?.sampleCount,
										track.timing.observedEndMs,
									)
							: undefined;
					const channelReview =
						completed &&
						progress.ended &&
						track.loudness &&
						!truncated.stderrLines
							? track.meter.finish({
									channels: options.channelCounts?.[track.track.stream],
									windows: track.loudnessWindowReceipt,
									endMs: track.timing.observedEndMs,
									truePeakCentiDbTp: track.loudness.truePeakCentiDbTp,
									negativeInfinity: track.loudness.truePeakIsNegativeInfinity,
									pairs: track.phase
										? [{ left: 0, right: 1, samples: phaseSamples }]
										: [...pairTaps.values()].filter(
												(pair) =>
													pair.stream === track.track.stream &&
													!pair.incomplete &&
													pair.pending === null &&
													pair.samples.length ===
														Math.ceil(
															(track.overall?.sampleCount ?? 0) /
																pair.sampleRate,
														),
											),
								})
							: undefined;
					return {
						track: track.track,
						...(channelReview ? { channelReview } : {}),
						...(signedWave ? { signedWave } : {}),
						...(track.timing.observedEndMs === null
							? {}
							: { observedEndMs: track.timing.observedEndMs }),
						...(clock ? { observedClock: clock } : {}),
						...(track.soundMeter
							? {
									soundMeter: track.soundMeter.finish(
										track.loudnessWindowReceipt,
									),
								}
							: {}),
						silence: track.silence.intervals,
						openSilenceAtMs: track.silence.open,
						channels: [...track.channels].map(([channel, stats]) => ({
							channel,
							stats,
						})),
						overall: track.overall,
						loudness: track.loudness,
						loudnessSamples: byTimestamp(
							track.loudnessSamples,
							({ atMs }) => endMs === null || atMs < endMs,
						),
						phaseSamples,
					};
				}),
				video: video.map((track) => {
					// An unsupported edit can put real decoded frames outside the presentation.
					if (track.presentationUnavailable) {
						return {
							stream: track.stream,
							idet: [],
							black: [],
							freeze: [],
							openFreezeAtMs: null,
							cropSamples: [],
						};
					}
					const videoCompleted =
						processHasOnlyScopedErrors() &&
						!track.timingUnavailable &&
						(completed ||
							(progress.ended &&
								requireExactVideoEnd &&
								track.decodedEnd !== null));
					const endUs = videoEndUs(track);
					const end =
						track.decodedEnd ??
						(endUs === null
							? null
							: { numerator: BigInt(endUs), denominator: 1_000_000n });
					const blackRanges = requireExactVideoEnd
						? track.black.filter((range) => {
								if (range.closedBy === "frame") return true;
								// A padding frame only attests the tail of a completed track.
								if (range.closedBy === "padding")
									return (
										videoCompleted &&
										end !== null &&
										compareVideoTimes(range.end, end) === 0n
									);
								return (
									videoCompleted ||
									(end !== null && compareVideoTimes(range.end, end) < 0n)
								);
							})
						: track.black;
					const black = finishVideoRanges(blackRanges, end, minimumBlackMs);
					if (requireExactVideoEnd) {
						for (const interval of black)
							emitVideo(track, { blackInterval: { interval } });
					}
					return {
						stream: track.stream,
						idet: [...track.idet.values()],
						...(track.lumaMeter
							? {
									lumaMeter: track.lumaMeter.finish(),
									motionMeter: track.motionMeter?.finish(),
								}
							: {}),
						black,
						...finishVideoFreeze(track.freezeEdges, end, videoCompleted),
						...(track.activeArea ? { activeArea: track.activeArea } : {}),
						cropSamples: byTimestamp(track.cropSamples, ({ atMs, at }) => {
							if (track.decodedEnd)
								return compareVideoTimes(at, track.decodedEnd) < 0n;
							const cutoff =
								endUs === null ? durationMs : Math.ceil(endUs / 1_000);
							return cutoff === null || atMs < cutoff;
						}).map(({ atMs, width, height, x, y }) => ({
							atMs,
							width,
							height,
							x,
							y,
						})),
					};
				}),
				decodeErrors,
				processErrors,
				progress,
				completed,
				truncated,
			};
			return analysis;
		},
	};
}

export type FileQcScanOrder = "TFF" | "BFF" | "PROGRESSIVE";

function requireNaturalNumber(value: number): void {
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new RangeError(
			"Field count and confidence must be safe nonnegative integers",
		);
	}
}

export function inferFileQcScanOrder(
	counts: FileQcIdetCounts,
	minConfidencePct: number,
): FileQcScanOrder | null {
	for (const value of [
		counts.tff,
		counts.bff,
		counts.progressive,
		minConfidencePct,
	]) {
		requireNaturalNumber(value);
	}
	const candidates = [
		{ order: "TFF", votes: BigInt(counts.tff) },
		{ order: "BFF", votes: BigInt(counts.bff) },
		{ order: "PROGRESSIVE", votes: BigInt(counts.progressive) },
	] as const;
	const total =
		BigInt(counts.tff) + BigInt(counts.bff) + BigInt(counts.progressive);
	const winner = candidates.find((candidate) =>
		candidates.every(
			(other) => other === candidate || candidate.votes > other.votes,
		),
	);
	return winner && winner.votes * 100n >= total * BigInt(minConfidencePct)
		? winner.order
		: null;
}

export function checkFileQcFieldOrderAgreement({
	containerDecl,
	streamDecl,
	idetCounts,
	minConfidencePct,
}: {
	containerDecl: FileQcScanOrder | null;
	streamDecl: FileQcScanOrder | null;
	idetCounts: FileQcIdetCounts;
	minConfidencePct: number;
}): {
	containerDecl: FileQcScanOrder | null;
	streamDecl: FileQcScanOrder | null;
	measured: FileQcScanOrder | null;
} | null {
	const measured = inferFileQcScanOrder(idetCounts, minConfidencePct);
	const known = [containerDecl, streamDecl, measured].filter(
		(order) => order !== null,
	);
	return new Set(known).size > 1
		? { containerDecl, streamDecl, measured }
		: null;
}

export function assessFileQcTelecine(
	counts: FileQcIdetCounts,
	softTelecineMinPermille: number,
) {
	for (const value of [
		counts.tff,
		counts.bff,
		counts.progressive,
		counts.repeatNeither,
		counts.repeatTop,
		counts.repeatBottom,
		softTelecineMinPermille,
	])
		requireNaturalNumber(value);

	const interlaced = BigInt(counts.tff) + BigInt(counts.bff);
	const progressive = BigInt(counts.progressive);
	const frames = interlaced + progressive;
	const repeated = BigInt(counts.repeatTop) + BigInt(counts.repeatBottom);
	const fields = repeated + BigInt(counts.repeatNeither);
	// These mixed-frame bands identify a candidate for review. The counts do
	// not identify the temporal pattern of individual frames.
	const hardCandidate =
		fields > 0n &&
		repeated === 0n &&
		frames > 0n &&
		progressive * 100n >= frames * 40n &&
		progressive * 100n <= frames * 75n &&
		interlaced * 100n >= frames * 25n &&
		interlaced * 100n <= frames * 60n;
	const soft =
		repeated > 0n &&
		repeated * 1000n >= fields * BigInt(softTelecineMinPermille);
	return {
		interlacedRatio: frames > 0n ? Number(interlaced) / Number(frames) : null,
		progressiveRatio: frames > 0n ? Number(progressive) / Number(frames) : null,
		tffShare: interlaced > 0n ? counts.tff / Number(interlaced) : null,
		repeatedRatio: fields > 0n ? Number(repeated) / Number(fields) : null,
		telecine: soft ? "SOFT" : hardCandidate ? "POSSIBLE_HARD" : null,
	};
}
