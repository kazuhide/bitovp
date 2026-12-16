import { isAbsolute, normalize } from "node:path";
import { type ReviewPhasePair, surroundPairs } from "./channel-meter";
import type { WaveTap } from "./channel-wave";

type VideoStream = { index: number; attachedPicture?: boolean };
type AudioStream = {
	index: number;
	channels?: number;
	channelLayout?: string;
	sampleRate?: number;
	codec?: string;
	isDolbyE: boolean;
	/** Structural evidence withheld PCM analysis for this stream. */
	excludeFromAnalysis?: boolean;
	/** Older fileqc17 builds need worker-side exclusion for disputed channels. */
	channelConflict?: "native" | "worker";
};

export type FileQcProbe = {
	videoStreams: readonly VideoStream[];
	audioStreams: readonly AudioStream[];
};

export function supportsFileQcShadow(version?: string) {
	const build = /^n[0-9.]+-\d+-g[0-9a-f]+-fileqc(\d+)-lgpl1$/u.exec(
		version ?? "",
	);
	return build !== null && Number(build[1]) >= 17;
}

export type FileQcGraphRules = {
	/** Selected by the worker only for eligible, non-remediation FULL scans. */
	shadow?: boolean;
	signalScan?: "STRUCTURE_ONLY" | "TARGETED" | "FULL";
	loudness?: boolean;
	loudnessTimeSeries?: boolean;
	stereoPhase?: boolean;
	/** Observe exact audio clocks for reviewed-reference comparisons. */
	captureAudioClock?: boolean;
	captureScene?: boolean;
	minimumBlackMs?: number;
	minimumFreezeMs?: number;
	minimumSilenceMs?: number;
};

type AudioTag = `a${number}`;
type AudioTrack = { index: number; tag: AudioTag; isDolbyE: boolean };
export type FileQcPhaseStream = { stream: number; samplesPerWindow: number };

const MAX_AUDIO_TRACKS = 16;
const MAX_AV_INT = 2_147_483_647;
export const DEFAULT_MINIMUM_BLACK_MS = 500;
export const DEFAULT_MINIMUM_FREEZE_MS = 2_000;
export const FILE_QC_EOF_MARKER = "bitovp.qc.eof";
export const FILE_QC_SINGLE_FILE_DEMUXERS =
	"mov,matroska,webm,mpegts,mpeg,mxf,avi,wav,aiff,flac,mp3,aac,ogg,nut";

export function assertFileQcFilterInstanceSuffix(
	suffix: string | undefined,
): void {
	if (
		suffix !== undefined &&
		(typeof suffix !== "string" || !/^[0-9a-f]{32}$/u.test(suffix))
	) {
		throw new Error(
			"File QC filter instance suffix requires 32 hexadecimal digits",
		);
	}
}

export function requireAbsoluteFileQcPath(path: string) {
	const invalidCharacter = [...path].some((character) => {
		const code = character.codePointAt(0) ?? 0;
		return code < 0x20 || code === 0x7f || (code >= 0xd800 && code <= 0xdfff);
	});
	if (!isAbsolute(path) || invalidCharacter) {
		throw new Error("File QC requires an absolute local path");
	}
	return normalize(path);
}

function boundedInt(value: number, minimum: number, maximum: number) {
	return Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

function durationMs(value: number | undefined, fallback: number) {
	const duration = value ?? fallback;
	if (!boundedInt(duration, 1, MAX_AV_INT)) {
		throw new Error(
			"File QC filter durations require positive integer milliseconds",
		);
	}
	return duration;
}

/** Measure the first decoded frame and padding sentinel on a single sample clock. */
function audioClockTap(
	instance: string,
	ordinal: number,
	qcLog: string,
	captureAudioClock: boolean,
): string {
	const sampleClock = "asettb=expr=1/sr";
	const terminal = [
		`ametadata=mode=add:key=${FILE_QC_EOF_MARKER}:value=no`,
		"apad=pad_len=1",
		`ametadata=mode=add:key=${FILE_QC_EOF_MARKER}:value=yes`,
		`ametadata=mode=select:key=${FILE_QC_EOF_MARKER}:value=yes`,
		`ametadata@${instance}=mode=print:key=${FILE_QC_EOF_MARKER}${qcLog}`,
		"anullsink",
	].join(",");
	if (!captureAudioClock) return `${sampleClock},${terminal}`;
	const first = `[aclockfirst${ordinal}]`;
	const end = `[aclockend${ordinal}]`;
	return [
		`${sampleClock},asplit=2${first}${end}`,
		`${first}aselect='not(n)',ashowinfo@${instance},anullsink`,
		`${end}${terminal}`,
	].join(";");
}

// Only these two installed builds predate the portable option names.
// The earlier one also predates the active-area filter rename.
export function fileQcFilterNames(ffmpegVersion?: string) {
	const legacyArea = ffmpegVersion === "n8.1.3-34-ga35157abb9-fileqc14-lgpl1";
	const legacyLogging =
		legacyArea || ffmpegVersion === "n9.1-0-g74e4393595-fileqc15-lgpl1";
	return {
		activeArea: legacyArea ? "bitovp_active_area" : "activeareadetect",
		logMeasurements: legacyLogging ? "framelog_qc" : "log_measurements",
		logInstance: legacyLogging ? "log_qc" : "log_instance",
	} as const;
}

/** Analyze the selected input streams exactly once. */
export function buildFileQcFilterGraph(
	probe: FileQcProbe,
	rules: FileQcGraphRules,
	scratchDir: string,
	filterInstanceSuffix?: string,
	ffmpegVersion?: string,
) {
	const cwd = requireAbsoluteFileQcPath(scratchDir);
	assertFileQcFilterInstanceSuffix(filterInstanceSuffix);
	const instanceSuffix =
		filterInstanceSuffix === undefined ? "" : `_${filterInstanceSuffix}`;
	const { activeArea, logMeasurements, logInstance } =
		fileQcFilterNames(ffmpegVersion);
	const qcMetadataLog =
		filterInstanceSuffix === undefined ? "" : `:${logInstance}=1`;
	const signalScan = rules.signalScan ?? "FULL";
	if (signalScan !== "FULL" && signalScan !== "TARGETED") {
		throw new Error(
			"File QC filter graph requires a full or targeted signal scan",
		);
	}
	const fullScan = signalScan === "FULL";
	const shadow =
		fullScan &&
		rules.shadow === true &&
		!!filterInstanceSuffix &&
		supportsFileQcShadow(ffmpegVersion);
	const shadowTracks: import("./shadow/wire").TrackSpec[] = [];
	const captureAudioClock = fullScan && rules.captureAudioClock === true;
	const loudness = rules.loudness ?? true;
	const loudnessTimeSeries = rules.loudnessTimeSeries ?? false;
	const stereoPhase = rules.stereoPhase ?? false;
	if (
		![loudness, loudnessTimeSeries, stereoPhase].every(
			(value) => typeof value === "boolean",
		) ||
		(loudnessTimeSeries && !loudness) ||
		(stereoPhase && !fullScan)
	) {
		throw new Error("Incompatible File QC signal scan options");
	}

	const indices = new Set<number>();
	for (const { index } of [...probe.videoStreams, ...probe.audioStreams]) {
		if (!boundedInt(index, 0, MAX_AV_INT) || indices.has(index)) {
			throw new Error("File QC requires unique global input stream indices");
		}
		indices.add(index);
	}
	if (
		probe.videoStreams.some(
			(stream) =>
				stream.attachedPicture !== undefined &&
				typeof stream.attachedPicture !== "boolean",
		)
	) {
		throw new Error("File QC requires a valid attached picture disposition");
	}
	const videoStreams = probe.videoStreams.filter(
		(stream) => !stream.attachedPicture,
	);
	if (videoStreams.length > 1) {
		throw new Error("File QC supports at most one video stream");
	}
	const audioStreams = [...probe.audioStreams].sort(
		(a, b) => a.index - b.index,
	);
	const analyzesAudio = fullScan || loudness;
	if (audioStreams.some((stream) => typeof stream.isDolbyE !== "boolean")) {
		throw new Error(
			"File QC requires a Dolby E assessment for each audio stream",
		);
	}
	if (
		audioStreams.some(
			(stream) =>
				stream.excludeFromAnalysis !== undefined &&
				typeof stream.excludeFromAnalysis !== "boolean",
		)
	) {
		throw new Error("File QC requires a valid audio analysis exclusion");
	}
	if (
		analyzesAudio &&
		audioStreams.filter(
			(stream) => !stream.isDolbyE && !stream.excludeFromAnalysis,
		).length > MAX_AUDIO_TRACKS
	) {
		throw new Error("File QC supports at most 16 decodable audio streams");
	}

	const video = videoStreams[0]
		? { index: videoStreams[0].index, tag: "v0" as const }
		: null;
	const audioTracks: AudioTrack[] = [];
	const analyzedAudioStreams: number[] = [];
	const phaseStreams: FileQcPhaseStream[] = [];
	const reviewPairs: ReviewPhasePair[] = [];
	const waveTaps: WaveTap[] = [];
	const loudnessStreams: number[] = [];
	// FFmpeg can abort while draining unrelated input streams in the same
	// graph. Give each decoded stream its own graph and keep a single input.
	const filterGraphs: string[] = [];
	const outputs: string[] = [];

	if (video) {
		const instance = `${video.tag}${instanceSuffix}`;
		const source = `[0:${video.index}]`;
		const idet = `idet@${instance}`;
		// Tap the decoder before idet can negotiate an RGB-to-YUV conversion.
		// Keep the field-order, black and freeze measurements on the same branch.
		const captureScene = fullScan && rules.captureScene === true;
		const branches = fullScan
			? [
					shadow
						? `${source}split=3[vtap][vscan][vshadow]`
						: `${source}split=2[vtap][vscan]`,
					captureScene
						? `[vscan]${idet},split=4[vfull][vblack][vfreeze][vscene]`
						: `[vscan]${idet},split=3[vfull][vblack][vfreeze]`,
				]
			: [`${source}${idet}[vfull]`];
		outputs.push("[vfull]");
		if (fullScan) {
			durationMs(rules.minimumBlackMs, DEFAULT_MINIMUM_BLACK_MS);
			const minimumFreezeMs = durationMs(
				rules.minimumFreezeMs,
				DEFAULT_MINIMUM_FREEZE_MS,
			);
			branches.push(`[vtap]${activeArea}@${instance}[vcrop]`);
			// An independent 8-bit tap keeps the original black threshold,
			// decoded pixels and clock intact. Log mean luma and changes between successive frames.
			if (captureScene)
				branches.push(
					`[vscene]scale=32:18:flags=area:out_range=tv,format=yuv420p,signalstats,metadata@${instance}=mode=print:key=lavfi.signalstats.YAVG${qcMetadataLog},metadata@v1${instanceSuffix}=mode=print:key=lavfi.signalstats.YDIF${qcMetadataLog},nullsink`,
				);
			// blackdetect otherwise reports an EOF tail through the last frame's
			// start PTS and rounds its duration threshold to whole input ticks.
			branches.push(
				`[vblack]tpad@${instance}=stop=1:stop_mode=add:color=white:stop_from_frame_duration=1,blackdetect@${instance}=d=0:pix_th=0.10:pic_th=0.98:log_pts=1,nullsink`,
			);
			// Evaluate a frozen tail through the final decoded frame's end.
			branches.push(
				`[vfreeze]tpad=stop=1:stop_mode=clone:stop_from_frame_duration=1,freezedetect@${instance}=n=-60dB:d=${minimumFreezeMs}ms:log_pts=1,nullsink`,
			);
			if (shadow) {
				shadowTracks.push({
					tag: "v9",
					streamIndex: video.index,
					detector: "VIDEOQC",
				});
				branches.push(
					`[vshadow]tpad@v9${instanceSuffix}=stop=1:stop_mode=clone:stop_from_frame_duration=1:quiet_missing_end=1,videoqc@v9${instanceSuffix}=stream=${video.index}:max_events=3200,nullsink`,
				);
			}
			outputs.push("[vcrop]");
		}
		filterGraphs.push(branches.join(";"));
	}

	for (const [ordinal, stream] of audioStreams.entries()) {
		const tag: AudioTag = `a${ordinal}`;
		const { index, isDolbyE, channels, channelLayout, sampleRate } = stream;
		audioTracks.push({ index, tag, isDolbyE });
		if (!analyzesAudio || isDolbyE || stream.excludeFromAnalysis) continue;
		analyzedAudioStreams.push(index);
		if (channels === undefined || !boundedInt(channels, 1, MAX_AV_INT)) {
			throw new Error("File QC requires a channel count for analyzed audio");
		}

		const decoded = `[ain${ordinal}]`;
		const eof = `[aeof${ordinal}]`;
		const instance = `${tag}${instanceSuffix}`;
		const astats = `astats@${instance}=metadata=0:reset=0${qcMetadataLog}`;
		// silencedetect cannot accept s64/s64p. Keep the native PCM samples
		// on a separate stats tap before converting the silence/loudness branch.
		const widePcm =
			fullScan && /^pcm_s64(?:be|le)(?:_planar)?$/u.test(stream.codec ?? "");
		const statsTap = widePcm ? `[astats_in${ordinal}]` : "";
		// Keep phase and astats on the same decoded sample inventory before loudness.
		const measuresPhase =
			stereoPhase && channels === 2 && channelLayout === "stereo";
		const phaseTap = measuresPhase ? `[aphase_in${ordinal}]` : "";
		// Isolate two original channels at a time. aphasemeter on a whole
		// surround input would silently negotiate a stereo downmix.
		const pairs =
			stereoPhase &&
			loudnessTimeSeries &&
			sampleRate &&
			boundedInt(sampleRate, 1, 768000)
				? surroundPairs(channelLayout, channels)
				: [];
		const pairLabels = pairs.map((_, p) => `[apair${ordinal}_${p}]`);
		const wave =
			fullScan &&
			rules.captureScene &&
			loudnessTimeSeries &&
			channels <= 8 &&
			sampleRate &&
			boundedInt(sampleRate, 1, 192000)
				? `[wave${ordinal}]`
				: "";
		const nativeShadow = shadow && stream.channelConflict !== "worker";
		const taps =
			2 +
			Number(widePcm) +
			Number(measuresPhase) +
			pairs.length +
			Number(!!wave) +
			Number(nativeShadow);
		const shadowTap = nativeShadow ? `[ashadow${ordinal}]` : "";
		const branches = [
			`[0:${index}]asplit=${taps}${decoded}${eof}${statsTap}${phaseTap}${pairLabels.join("")}${wave}${shadowTap}`,
			`${eof}${audioClockTap(instance, ordinal, qcMetadataLog, captureAudioClock)}`,
		];
		if (widePcm)
			branches.push(`${statsTap}${astats},aresample=osf=dbl,anullsink`);
		if (wave && sampleRate) {
			// Delete inherited metadata so only these measured samples are logged.
			const waveTag = `p${3000 + ordinal}`;
			branches.push(
				`${wave}aformat=sample_fmts=dbl,asettb=expr=1/sr,asetnsamples=n=${sampleRate}:p=0,ametadata=mode=delete,astats=metadata=1:reset=1:measure_perchannel=Min_level+Max_level:measure_overall=none,ametadata@${waveTag}${instanceSuffix}=mode=print${qcMetadataLog},anullsink`,
			);
			waveTaps.push({ stream: index, tag: waveTag, channels, sampleRate });
		}

		const filters: string[] = [];
		if (fullScan) {
			if (widePcm) filters.push("aresample=osf=dbl");
			filters.push(
				`silencedetect@${instance}=n=-50dB:d=${durationMs(rules.minimumSilenceMs, 2_000)}ms`,
			);
			// Isolate native stats from ebur128 and the null muxer's PCM encoder.
			if (!widePcm) filters.push(astats, "aresample=osf=dbl");
		}
		if (loudness) {
			loudnessStreams.push(index);
			const frameLog = loudnessTimeSeries ? "info" : "quiet";
			const qcLog =
				loudnessTimeSeries || filterInstanceSuffix !== undefined
					? `:${logMeasurements}=1`
					: "";
			filters.push(
				`ebur128@${instance}=peak=true:framelog=${frameLog}${qcLog}`,
			);
		}

		const output = `[aout${ordinal}]`;
		outputs.push(output);
		branches.push(`${decoded}${filters.join(",")}${output}`);
		// aphasemeter negotiates L/R stereo. Other two-channel layouts would
		// be remixed before the measurement.
		if (measuresPhase) {
			if (sampleRate === undefined || !boundedInt(sampleRate, 1, 768_000)) {
				throw new Error(
					"Stereo phase measurement requires the audio sample rate",
				);
			}
			const phaseOutput = `[aphase_out${ordinal}]`;
			branches.push(
				`${phaseTap}asettb=expr=1/sr,asetnsamples=n=${sampleRate}:p=0,aphasemeter@${instance}=video=0:rate=1,ametadata@p${ordinal}${instanceSuffix}=mode=print:key=lavfi.aphasemeter.phase${qcMetadataLog}${phaseOutput}`,
			);
			outputs.push(phaseOutput);
			phaseStreams.push({ stream: index, samplesPerWindow: sampleRate });
		}
		for (const [p, [left, right]] of pairs.entries()) {
			if (!sampleRate) continue;
			const pairTag = `p${1000 + ordinal * 10 + p}`;
			branches.push(
				`${pairLabels[p]}pan=stereo|c0=c${left}|c1=c${right},asettb=expr=1/sr,asetnsamples=n=${sampleRate}:p=0,aphasemeter=video=0:rate=1,ametadata@${pairTag}${instanceSuffix}=mode=print:key=lavfi.aphasemeter.phase${qcMetadataLog},anullsink`,
			);
			reviewPairs.push({
				stream: index,
				tag: pairTag,
				left,
				right,
				sampleRate,
			});
		}
		if (shadow) {
			const shadowTag = `a${9000 + ordinal}`;
			shadowTracks.push({
				tag: shadowTag,
				streamIndex: index,
				detector: "AUDIOQC",
				channels,
				sr: sampleRate,
				layout: channelLayout,
				channelConflict: !!stream.channelConflict,
			});
			if (nativeShadow)
				branches.push(
					`${shadowTap}asettb=expr=1/sr,aformat=sample_fmts=dbl,audioqc@${shadowTag}${instanceSuffix}=stream=${index}:max_events=3200:low_min_ms=2000${stream.channelConflict === "native" ? ":channel_conflict=1" : ""},anullsink`,
				);
		}
		filterGraphs.push(branches.join(";"));
	}

	if (outputs.length === 0) {
		throw new Error("File QC scan has no applicable input stream");
	}
	return {
		cwd,
		filterGraphs,
		shadowTracks,
		video,
		audioTracks,
		analyzedAudioStreams,
		phaseStreams,
		reviewPairs,
		waveTaps,
		loudnessStreams,
		outputs,
	};
}

export function buildFileQcCommand(options: {
	inputPath: string;
	scratchDir: string;
	probe: FileQcProbe;
	threads?: number;
	rules?: FileQcGraphRules;
	filterInstanceSuffix?: string;
	ffmpegVersion?: string;
}) {
	const inputPath = requireAbsoluteFileQcPath(options.inputPath);
	const threads = options.threads ?? 1;
	if (!boundedInt(threads, 1, 256)) {
		throw new Error("File QC decoder threads must be an integer from 1 to 256");
	}
	const graph = buildFileQcFilterGraph(
		options.probe,
		options.rules ?? {},
		options.scratchDir,
		options.filterInstanceSuffix,
		options.ffmpegVersion,
	);
	return {
		...graph,
		args: [
			"-hide_banner",
			"-nostdin",
			"-nostats",
			"-loglevel",
			"repeat+level+info",
			"-progress",
			"pipe:1",
			"-threads",
			String(threads),
			"-filter_complex_threads",
			"1",
			"-protocol_whitelist",
			"file",
			"-format_whitelist",
			FILE_QC_SINGLE_FILE_DEMUXERS,
			"-err_detect",
			"explode",
			// Measure the decoded raster, before any display-matrix transform.
			...(graph.video ? ["-noautorotate"] : []),
			"-i",
			inputPath,
			...graph.filterGraphs.flatMap((filters) => ["-filter_complex", filters]),
			...graph.outputs.flatMap((label) => ["-map", label]),
			...(graph.video ? ["-fps_mode", "passthrough"] : []),
			"-f",
			"null",
			"-",
		],
	};
}
