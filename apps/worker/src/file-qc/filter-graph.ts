import { isAbsolute, join, normalize } from "node:path";

type VideoStream = { index: number; attachedPicture?: boolean };
type AudioStream = {
	index: number;
	channels?: number;
	sampleRate?: number;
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
	const branches: string[] = [];
	const outputs: string[] = [];

	if (video) {
		let filters = "idet@v0";
		if (fullScan) {
			const minimumBlackSeconds = durationMs(rules.minimumBlackMs, 500) / 1_000;
			const minimumFreezeMs = durationMs(rules.minimumFreezeMs, 2_000);
			filters += `,blackdetect@v0=d=${minimumBlackSeconds}:pix_th=0.10:pic_th=0.98,freezedetect@v0=n=-60dB:d=${minimumFreezeMs}ms,split=2`;
		}
		branches.push(
			`[0:${video.index}]${filters}[vfull]${fullScan ? "[vtap]" : ""}`,
		);
		outputs.push("[vfull]");
		if (fullScan) {
			branches.push(`[vtap]${CROP_TAP}[vcrop]`);
			outputs.push("[vcrop]");
		}
	}

	for (const [ordinal, stream] of audioStreams.entries()) {
		const tag: AudioTag = `a${ordinal}`;
		const { index, isDolbyE, channels, sampleRate } = stream;
		audioTracks.push({ index, tag, isDolbyE });
		if (!analyzesAudio || isDolbyE || stream.excludeFromAnalysis) continue;
		if (channels === undefined || !boundedInt(channels, 1, MAX_AV_INT)) {
			throw new Error("File QC requires a channel count for analyzed audio");
		}

		const filters: string[] = [];
		if (fullScan) {
			filters.push(
				`silencedetect@${tag}=n=-50dB:d=${durationMs(rules.minimumSilenceMs, 2_000)}ms`,
				`astats@${tag}=metadata=0:reset=0`,
				// Isolate the source sample format upstream from downstream
				// consumers, including ebur128 and the null muxer's PCM encoder.
				"aresample=osf=dbl",
			);
		}
		if (loudness) {
			filters.push(
				`ebur128@${tag}=peak=true:framelog=${loudnessTimeSeries ? "info" : "quiet"}`,
			);
		}

		const output = `[aout${ordinal}]`;
		outputs.push(output);
		if (stereoPhase && channels === 2) {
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
				`[0:${index}]${filters.join(",")}${output}${tap}`,
				`${tap}asetnsamples=n=${sampleRate}:p=0,aphasemeter@${tag}=video=0:rate=1,ametadata=mode=print:key=lavfi.aphasemeter.phase:file=${phaseFilename}${phaseOutput}`,
			);
			outputs.push(phaseOutput);
			phaseFiles.push({ index, tag, path: join(cwd, phaseFilename) });
		} else {
			branches.push(`[0:${index}]${filters.join(",")}${output}`);
		}
	}

	if (outputs.length === 0) {
		throw new Error("File QC scan has no applicable input stream");
	}
	return {
		cwd,
		filterGraph: branches.join(";"),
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
			"-filter_complex",
			graph.filterGraph,
			...graph.outputs.flatMap((label) => ["-map", label]),
			...(graph.video ? ["-fps_mode", "passthrough"] : []),
			"-f",
			"null",
			"-",
		],
	};
}
