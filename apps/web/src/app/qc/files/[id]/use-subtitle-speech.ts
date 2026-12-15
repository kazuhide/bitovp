import { useEffect, useMemo, useRef, useState } from "react";
import {
	type Alignment,
	type AlignmentMode,
	alignTranscript,
} from "./subtitle-alignment";
import { timingSummary } from "./subtitle-diagnostics";
import { inspectSpeechAudio, type LocalAudio } from "./subtitle-media";
import { SUBTITLE_MAX_BYTES, subtitleFingerprint } from "./subtitle-parser";
import type { SyncLimits } from "./subtitle-timing";
import type { SubtitleTrack } from "./subtitle-track";
import {
	bindTimedTranslations,
	bindTranslations,
	parseTranscript,
	type Transcript,
	type Utterance,
} from "./subtitle-transcript";
import { compareVoice, type VoiceRow } from "./subtitle-voice";

type Status = "none" | "pending" | "failed" | "ready";
type InputState<T> = {
	source: object;
	name: string;
	status: Status;
	progress: number;
	data?: T;
};

type Load<T> = (
	file: File,
	signal: AbortSignal,
	update: (n: number) => void,
) => Promise<T>;

function useEvidence<T>(source: object | null, parse: Load<T>) {
	const request = useRef<AbortController | null>(null);
	const [state, set] = useState<InputState<T>>();
	const value = state?.source === source ? state : undefined;
	useEffect(() => {
		set((prev) => (prev?.source === source ? prev : undefined));
		return () => {
			request.current?.abort();
			request.current = null;
		};
	}, [source]);
	function choose(file: File | null) {
		request.current?.abort();
		if (!file || !source) {
			set(undefined);
			return;
		}
		const controller = new AbortController();
		request.current = controller;
		const update = (status: Status, progress: number, data?: T) => {
			if (!controller.signal.aborted)
				set({ source, name: file.name, status, progress, data });
		};
		update("pending", 0);
		void parse(file, controller.signal, (n) => update("pending", n)).then(
			(data) => update("ready", 100, data),
			() => update("failed", 0),
		);
	}
	return {
		choose,
		name: value?.name,
		data: value?.data,
		status: value?.status ?? "none",
		progress: value?.progress ?? 0,
	};
}

type Reference = Transcript & { digest: string | null };

const readTranscript: Load<Reference> = async (file, signal) => {
	if (!file.size || file.size > SUBTITLE_MAX_BYTES)
		throw new Error("Invalid size");
	const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
		const reader = new FileReader();
		const abort = () => reader.abort();
		signal.addEventListener("abort", abort, { once: true });
		reader.onloadend = () => {
			signal.removeEventListener("abort", abort);
			if (
				reader.result instanceof ArrayBuffer &&
				reader.result.byteLength === file.size
			)
				resolve(reader.result);
			else reject(new Error("Unreadable transcript"));
		};
		reader.readAsArrayBuffer(file);
	});
	signal.throwIfAborted();
	const parsed = parseTranscript(new Uint8Array(buffer));
	if ("error" in parsed) throw new Error(parsed.error);
	return { ...parsed, digest: await subtitleFingerprint(buffer) };
};

export type SpeechReport = {
	mode: AlignmentMode;
	limits: SyncLimits;
	status: { speech: Status; audio: Status; reference: Status | "mismatch" };
	alignment: Alignment[];
	activity: VoiceRow[];
	timing: ReturnType<typeof timingSummary>;
	acousticTiming: ReturnType<typeof timingSummary>;
	transcriptDigest?: string | null;
	referenceDigest?: string | null;
	audio?: LocalAudio;
	model?: string;
	language?: string;
};
type ModelTranslation = {
	translations: { number: number; translation: string }[];
	model: string;
};
type ModelState = {
	source: Reference;
	language: string;
	translated: Utterance[] | null;
	model: string;
};

function timing(rows: readonly (Alignment | VoiceRow)[]) {
	return timingSummary(
		rows.flatMap((row) => {
			const first = "speech" in row ? row.speech[0] : row.voice[0];
			return first && row.delta && row.relation !== "model"
				? [{ at: first.from, delta: row.delta }]
				: [];
		}),
	);
}

export function useSubtitleSpeech(track: SubtitleTrack | null, jobId?: string) {
	const [limits, setLimits] = useState<SyncLimits>({
		startMs: 300,
		endMs: 500,
	});
	const speech = useEvidence(track, readTranscript);
	const audio = useEvidence(track, inspectSpeechAudio);
	const source = speech.data;
	const [choice, setChoice] = useState<{
		source: Reference;
		mode: "same" | "translation";
	}>();
	const selected =
		source && choice?.source === source
			? choice.mode
			: source?.cues.some((cue) => !!cue.translation)
				? "translation"
				: "same";
	const reference = useEvidence(
		selected === "translation" && source ? source : null,
		readTranscript,
	);
	const [language, setLanguage] = useState("ja");
	const [model, setModel] = useState<ModelState>();
	useEffect(() => {
		setChoice((old) => (old?.source === source ? old : undefined));
		setModel((old) =>
			old?.source === source &&
			old?.language === language &&
			selected === "translation" &&
			reference.status === "none"
				? old
				: undefined,
		);
	}, [source, language, selected, reference.status]);
	const active =
		source &&
		model?.source === source &&
		model.language === language &&
		selected === "translation" &&
		reference.status === "none"
			? model
			: undefined;
	const translated = useMemo(() => {
		if (!source) return undefined;
		if (active) return active.translated;
		if (reference.data)
			return bindTimedTranslations(source.cues, reference.data.cues);
		if (reference.status !== "none") return undefined;
		return source.cues;
	}, [source, reference.data, reference.status, active]);
	const mode = active ? "model" : selected;
	const status = translated === null ? "mismatch" : reference.status;
	const alignment = useMemo(
		() =>
			track && translated
				? alignTranscript(
						track.cues,
						translated,
						mode,
						limits,
						source?.wordTiming,
					)
				: [],
		[track, translated, mode, limits, source?.wordTiming],
	);
	const activity = useMemo(
		() =>
			track && audio.data ? compareVoice(track.cues, audio.data, limits) : [],
		[track, audio.data, limits],
	);
	const report = useMemo((): SpeechReport | undefined => {
		if (!track || (speech.status === "none" && audio.status === "none")) return;
		return {
			mode,
			limits,
			alignment,
			activity,
			timing: timing(alignment),
			acousticTiming: timing(activity),
			status: { speech: speech.status, audio: audio.status, reference: status },
			audio: audio.data,
			transcriptDigest: source?.digest,
			referenceDigest: reference.data?.digest,
			model: active?.model,
			language: active?.language,
		};
	}, [
		track,
		mode,
		limits,
		alignment,
		activity,
		speech.status,
		audio.status,
		audio.data,
		status,
		source?.digest,
		reference.data?.digest,
		active,
	]);
	return {
		jobId,
		speech,
		audio,
		reference,
		report,
		selected,
		limits,
		setLimits,
		language,
		setLanguage,
		chooseMode: (mode: "same" | "translation") =>
			source && setChoice({ source, mode }),
		setModelResult: (result: ModelTranslation | null) =>
			setModel(
				source && result
					? {
							source,
							language,
							model: result.model,
							translated: bindTranslations(source.cues, result.translations),
						}
					: undefined,
			),
	};
}

export type SpeechFile = ReturnType<typeof useSubtitleSpeech>;
