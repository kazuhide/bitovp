import type { Messages } from "@/lib/i18n";
import { type ReadingPolicy, readingFlags } from "./review-measures";
import type { SubtitleCue } from "./subtitle-parser";
import type { CheckedCue, SubtitleTrack } from "./subtitle-track";

export const readingExample: ReadingPolicy = {
	minMs: 1000,
	maxCps: 12,
	maxLine: 20,
	maxLines: 2,
};
export const checks = ["short", "fast", "wide", "tall"] as const;
export type ReadingCheck = (typeof checks)[number];
export const readingLimits = {
	short: {
		field: "minMs",
		values: [250, 500, 750, 1000, 1250, 1500, 2000, 2500, 3000],
	},
	fast: {
		field: "maxCps",
		values: [4, 5, 6, 7, 8, 10, 12, 15, 17, 20, 22, 25, 30],
	},
	wide: {
		field: "maxLine",
		values: [10, 12, 13, 14, 15, 16, 18, 20, 24, 28, 32, 37, 40, 42, 45, 50],
	},
	tall: { field: "maxLines", values: [1, 2, 3, 4] },
} as const;
export function readingIssue(
	copy: Messages["fileQc"]["reading"],
	m: CueReading,
	check: ReadingCheck,
	policy: ReadingPolicy,
) {
	const unit = {
		short: "ms",
		fast: copy.rate,
		wide: copy.chars,
		tall: copy.lines,
	}[check];
	return `${copy[check]} · ${readingValue(m, check, policy)} ${unit}`;
}
export type ReadingSummary = {
	policy: ReadingPolicy;
	counts: Record<ReadingCheck, number>;
	flagged: number;
};
type Measurements = {
	durationMs: number;
	characters: number;
	lines: number;
	longestLine: number;
};
export type CueReading = Measurements & {
	flags: Record<ReadingCheck, boolean>;
	issues: ReadingCheck[];
};

// Match the literal text in the local viewer, including punctuation and markup.
// Never silently substitute code points when grapheme segmentation is unavailable.
export function measureReading(
	cue: SubtitleCue,
	segmenter: Intl.Segmenter,
): Measurements {
	let characters = 0,
		longestLine = 0,
		width = 0,
		lines = 1;
	for (const { segment } of segmenter.segment(cue.text)) {
		if (segment === "\n") {
			width = 0;
			lines++;
		} else if (!/^\s+$/u.test(segment)) {
			characters++;
			longestLine = Math.max(longestLine, ++width);
		}
	}
	return { durationMs: cue.to - cue.from, characters, longestLine, lines };
}

// Yield between batches so replacement and cancellation remain usable even at
// the file limit. No browser asset, filename or text enters the report.
export async function measureTrack(
	cues: readonly SubtitleCue[],
	signal: AbortSignal,
) {
	const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
	const results: Measurements[] = [];
	let budget = 0;
	for (const cue of cues) {
		if (signal.aborted) return null;
		results.push(measureReading(cue, segmenter));
		budget += cue.text.length + 32;
		if (budget >= 24_000 && results.length < cues.length) {
			budget = 0;
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
		}
	}
	return results;
}

export function applyReading(
	track: SubtitleTrack,
	measures: readonly Measurements[],
	policy: ReadingPolicy,
): SubtitleTrack | null {
	if (measures.length !== track.cues.length) return null;
	const counts = { short: 0, fast: 0, wide: 0, tall: 0 };
	const cues: CheckedCue[] = [],
		flagged: CheckedCue[] = [];
	let total = 0;
	for (const cue of track.cues) {
		const m = measures[cues.length];
		if (!m || m.durationMs !== cue.to - cue.from) return null;
		const flags = readingFlags(m, policy);
		if (!flags) return null;
		const issues = checks.filter((key) => flags[key]);
		for (const issue of issues) counts[issue]++;
		if (issues.length) total++;
		const checked = { ...cue, reading: { ...m, flags, issues } };
		cues.push(checked);
		if (cue.overlap || cue.overrun || issues.length) flagged.push(checked);
	}
	return {
		...track,
		cues,
		flagged,
		reading: { policy, counts, flagged: total },
	};
}

// A marginal excess must not look equal to the limit after display rounding.
export function readingValue(
	m: CueReading,
	check: ReadingCheck,
	policy: ReadingPolicy,
) {
	if (check === "short") return String(m.durationMs);
	if (check === "wide") return String(m.longestLine);
	if (check === "tall") return String(m.lines);
	const rate = ((m.characters * 1000) / m.durationMs).toFixed(1);
	if (m.flags.fast && Number(rate) === policy.maxCps)
		return `>${policy.maxCps}`;
	if (m.characters > 0 && Number(rate) === 0) return "<0.1";
	return rate;
}
