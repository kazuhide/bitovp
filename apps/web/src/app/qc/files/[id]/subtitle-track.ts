import { useEffect, useMemo, useRef, useState } from "react";
import {
	type TextIssue,
	type TextLimits,
	textChecks,
} from "./subtitle-diagnostics";
import {
	parseSubtitles,
	SUBTITLE_MAX_BYTES,
	type SubtitleCue,
	subtitleFingerprint,
} from "./subtitle-parser";
import type { CueReading, ReadingSummary } from "./subtitle-reading";
import { subtitleTiming } from "./subtitle-timing";
import { useSubtitleReading } from "./use-subtitle-reading";
import { type SpeechReport, useSubtitleSpeech } from "./use-subtitle-speech";

type Parsed = Extract<ReturnType<typeof parseSubtitles>, { cues: unknown }>;
type Failure = Extract<ReturnType<typeof parseSubtitles>, { error: unknown }>;
type Loaded = Parsed & { name: string; digest: string | null };
type ReadState =
	| Loaded
	| Failure
	| { error: "read"; line?: number }
	| "loading"
	| null;

export type CheckedCue = SubtitleCue & {
	overlap: boolean;
	overrun: boolean | null;
	reading?: CueReading;
	textIssues?: TextIssue[];
};
export type SubtitleTrack = Omit<Loaded, "cues"> & {
	cues: CheckedCue[];
	flagged: CheckedCue[];
	reading?: ReadingSummary;
	textLimits?: TextLimits;
	speech?: SpeechReport;
	durationMs: number | null;
};

export function useSubtitleTrack(
	scope: string | null,
	durationMs: number | null,
	jobId?: string,
) {
	const reader = useRef<FileReader | null>(null);
	const [result, setResult] = useState<{ scope: string; state: ReadState }>();
	useEffect(() => {
		setResult((current) => (current?.scope === scope ? current : undefined));
		return () => {
			reader.current?.abort();
			reader.current = null;
		};
	}, [scope]);
	function load(file: File | null) {
		reader.current?.abort();
		reader.current = null;
		if (!file || !scope) {
			setResult(undefined);
			return;
		}
		if (!file.size || file.size > SUBTITLE_MAX_BYTES) {
			setResult({ scope, state: { error: "size" } });
			return;
		}
		const request = new FileReader();
		reader.current = request;
		setResult({ scope, state: "loading" });
		const finish = (state: ReadState) => {
			if (request !== reader.current) return;
			reader.current = null;
			setResult({ scope, state });
		};
		request.onerror = () => finish({ error: "read" });
		request.onload = async () => {
			try {
				const bytes = request.result;
				if (!(bytes instanceof ArrayBuffer) || bytes.byteLength !== file.size) {
					finish({ error: "read" });
					return;
				}
				const parsed = parseSubtitles(new Uint8Array(bytes));
				if ("error" in parsed) return finish(parsed);
				finish({
					...parsed,
					name: file.name,
					digest: await subtitleFingerprint(bytes),
				});
			} catch {
				finish({ error: "read" });
			}
		};
		try {
			request.readAsArrayBuffer(file);
		} catch {
			finish({ error: "read" });
		}
	}
	const state = result?.scope === scope ? result.state : null;
	const track = useMemo((): SubtitleTrack | null => {
		if (!state || state === "loading" || "error" in state) return null;
		const flags = subtitleTiming(state.cues, durationMs);
		if (!flags) return null;
		const cues: CheckedCue[] = [];
		for (const cue of state.cues) {
			const flag = flags[cues.length];
			if (!flag) return null;
			cues.push({ ...cue, ...flag });
		}
		return {
			...state,
			cues,
			durationMs,
			flagged: cues.filter((cue) => cue.overrun || cue.overlap),
		};
	}, [state, durationMs]);
	const reading = useSubtitleReading(track, scope);
	const speech = useSubtitleSpeech(track, jobId);
	const [textPolicy, setPolicy] = useState<{
		scope: string;
		limits: TextLimits;
	}>();
	useEffect(() => {
		setPolicy((current) => (current?.scope === scope ? current : undefined));
	}, [scope]);
	const limits = textPolicy?.scope === scope ? textPolicy?.limits : undefined;
	const resultTrack = useMemo(() => {
		const current = reading.track;
		if (!current) return null;
		if (!limits)
			return speech.report ? { ...current, speech: speech.report } : current;
		const issues = textChecks(current.cues, limits);
		const cues = current.cues.map((cue, i) => ({
			...cue,
			textIssues: issues[i],
		}));
		return {
			...current,
			cues,
			textLimits: limits,
			speech: speech.report,
			flagged: cues.filter(
				(cue) =>
					cue.overrun ||
					cue.overlap ||
					cue.reading?.issues.length ||
					cue.textIssues?.length,
			),
		};
	}, [reading.track, limits, speech.report]);
	const loading = state === "loading";
	return {
		load,
		...reading,
		track: resultTrack,
		speech,
		setTextLimits: (limits: TextLimits | null) =>
			setPolicy(scope && limits ? { scope, limits } : undefined),
		loading,
		failure:
			state && !loading && !track
				? "error" in state
					? state
					: { error: "syntax" as const, line: undefined }
				: null,
	};
}

export type SubtitleFile = ReturnType<typeof useSubtitleTrack>;
