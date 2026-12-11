import { isAbsolute, join, normalize } from "node:path";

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
};

export type FileQcProbe = {
	videoStreams: readonly VideoStream[];
	audioStreams: readonly AudioStream[];
};

export type FileQcGraphRules = {
	signalScan?: "STRUCTURE_ONLY" | "TARGETED" | "FULL";
	loudness?: boolean;
	loudnessTimeSeries?: boolean;
	stereoPhase?: boolean;
	minimumBlackMs?: number;
	minimumFreezeMs?: number;
	minimumSilenceMs?: number;
};

type AudioTag = `a${number}`;
type AudioTrack = { index: number; tag: AudioTag; isDolbyE: boolean };
type PhaseFile = { index: number; tag: AudioTag; path: string };

const MAX_AUDIO_TRACKS = 16;
const MAX_AV_INT = 2_147_483_647;
export const DEFAULT_MINIMUM_BLACK_MS = 500;
export const FILE_QC_EOF_MARKER = "bitovp.qc.eof";
export const FILE_QC_SINGLE_FILE_DEMUXERS =
	"mov,matroska,webm,mpegts,mpeg,mxf,avi,wav,aiff,flac,mp3,aac,ogg,nut";
const CROP_TAP =
	"select='isnan(prev_selected_t)+gte(t-prev_selected_t,1)'," +
	"cropdetect@v0=limit=0.09411765:round=2:reset=1:skip=0";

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

/** The added frame marks the exact end of the original track. Consume it in
 * an unmapped sink so padding never reaches other filters or stdout progress. */
function endOfTrackTap(
	tag: "v0" | AudioTag,
	padding: readonly string[],
): string {
	const audio = tag.startsWith("a");
	const metadata = audio ? "ametadata" : "metadata";
	const sink = audio ? "anullsink" : "nullsink";
	return [
		`${metadata}=mode=add:key=${FILE_QC_EOF_MARKER}:value=no`,
		...padding,
		`${metadata}=mode=add:key=${FILE_QC_EOF_MARKER}:value=yes`,
		`${metadata}=mode=select:key=${FILE_QC_EOF_MARKER}:value=yes`,
		`${metadata}@${tag}=mode=print:key=${FILE_QC_EOF_MARKER}`,
		sink,
	].join(",");
}

/** Analyze the selected input streams exactly once. Sidecars use fixed relative
 * names, so the resulting graph must execute in its returned cwd. */
export function buildFileQcFilterGraph(
	probe: FileQcProbe,
	rules: FileQcGraphRules,
	scratchDir: string,
) {
	const cwd = requireAbsoluteFileQcPath(scratchDir);
	const signalScan = rules.signalScan ?? "FULL";
	if (signalScan !== "FULL" && signalScan !== "TARGETED") {
		throw new Error(
			"File QC filter graph requires a full or targeted signal scan",
		);
	}
	const fullScan = signalScan === "FULL";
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
	const phaseFiles: PhaseFile[] = [];
	// FFmpeg can abort while draining unrelated input streams in the same
	// graph. Give each decoded stream its own graph and keep a single input.
	const filterGraphs: string[] = [];
	const outputs: string[] = [];

	if (video) {
		const idet = `[0:${video.index}]idet@v0`;
		const branches = [
			fullScan
				? `${idet},split=4[vfull][vtap][vblack][vfreeze]`
				: `${idet}[vfull]`,
		];
		outputs.push("[vfull]");
		if (fullScan) {
			durationMs(rules.minimumBlackMs, DEFAULT_MINIMUM_BLACK_MS);
			const minimumFreezeMs = durationMs(rules.minimumFreezeMs, 2_000);
			branches.push(`[vtap]${CROP_TAP}[vcrop]`);
			// blackdetect otherwise reports an EOF tail through the last frame's
			// start PTS and rounds its duration threshold to whole input ticks.
			branches.push(
				`[vblack]${endOfTrackTap("v0", [
					"tpad=stop=1:stop_mode=add:color=white",
					"blackdetect@v0=d=0:pix_th=0.10:pic_th=0.98",
				])}`,
			);
			// Measure the final frame through its actual EOF on an unmapped tap.
			branches.push(
				`[vfreeze]tpad=stop=1:stop_mode=clone,freezedetect@v0=n=-60dB:d=${minimumFreezeMs}ms,nullsink`,
			);
			outputs.push("[vcrop]");
		}
		filterGraphs.push(branches.join(";"));
	}

	for (const [ordinal, stream] of audioStreams.entries()) {
		const tag: AudioTag = `a${ordinal}`;
		const { index, isDolbyE, channels, channelLayout, sampleRate } = stream;
		audioTracks.push({ index, tag, isDolbyE });
		if (!analyzesAudio || isDolbyE || stream.excludeFromAnalysis) continue;
		if (channels === undefined || !boundedInt(channels, 1, MAX_AV_INT)) {
			throw new Error("File QC requires a channel count for analyzed audio");
		}

		const decoded = `[ain${ordinal}]`;
		const eof = `[aeof${ordinal}]`;
		const astats = `astats@${tag}=metadata=0:reset=0`;
		// silencedetect cannot accept s64/s64p. Keep the native PCM samples
		// on a separate stats tap before converting the silence/loudness branch.
		const widePcm =
			fullScan && /^pcm_s64(?:be|le)(?:_planar)?$/u.test(stream.codec ?? "");
		const statsTap = widePcm ? `[astats_in${ordinal}]` : "";
		const branches = [
			`[0:${index}]asplit=${widePcm ? 3 : 2}${decoded}${eof}${statsTap}`,
			`${eof}${endOfTrackTap(tag, ["apad=pad_len=1"])}`,
		];
		if (widePcm)
			branches.push(`${statsTap}${astats},aresample=osf=dbl,anullsink`);

		const filters: string[] = [];
		if (fullScan) {
			if (widePcm) filters.push("aresample=osf=dbl");
			filters.push(
				`silencedetect@${tag}=n=-50dB:d=${durationMs(rules.minimumSilenceMs, 2_000)}ms`,
			);
			// Isolate native stats from ebur128 and the null muxer's PCM encoder.
			if (!widePcm) filters.push(astats, "aresample=osf=dbl");
		}
		if (loudness) {
			filters.push(
				`ebur128@${tag}=peak=true:framelog=${loudnessTimeSeries ? "info" : "quiet"}`,
			);
		}

		const output = `[aout${ordinal}]`;
		outputs.push(output);
		// aphasemeter negotiates L/R stereo. Other two-channel layouts would
		// be remixed before the measurement.
		if (stereoPhase && channels === 2 && channelLayout === "stereo") {
			if (sampleRate === undefined || !boundedInt(sampleRate, 1, 768_000)) {
				throw new Error(
					"Stereo phase measurement requires the audio sample rate",
				);
			}
			const tap = `[aphase_in${ordinal}]`;
			const phaseOutput = `[aphase_out${ordinal}]`;
			const phaseFilename = `phase-${tag}.txt`;
			filters.push("asplit=2");
			branches.push(
				`${decoded}${filters.join(",")}${output}${tap}`,
				`${tap}asetnsamples=n=${sampleRate}:p=0,aphasemeter@${tag}=video=0:rate=1,ametadata=mode=print:key=lavfi.aphasemeter.phase:file=${phaseFilename}${phaseOutput}`,
			);
			outputs.push(phaseOutput);
			phaseFiles.push({ index, tag, path: join(cwd, phaseFilename) });
		} else {
			branches.push(`${decoded}${filters.join(",")}${output}`);
		}
		filterGraphs.push(branches.join(";"));
	}

	if (outputs.length === 0) {
		throw new Error("File QC scan has no applicable input stream");
	}
	return {
		cwd,
		filterGraphs,
		video,
		audioTracks,
		phaseFiles,
		outputs,
	};
}

export function buildFileQcCommand(options: {
	inputPath: string;
	scratchDir: string;
	probe: FileQcProbe;
	threads?: number;
	rules?: FileQcGraphRules;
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
	);
	if (graph.phaseFiles.some((file) => file.path === inputPath)) {
		throw new Error("File QC input conflicts with a phase sidecar");
	}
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
