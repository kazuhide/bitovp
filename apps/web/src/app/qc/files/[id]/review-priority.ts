import { type QcProfileRules, qcProfileRulesSchema } from "@bitovp/core";
import { z } from "zod";
import type { FileQcFindingItem as Finding } from "../file-qc-shared";
import { intervalOf } from "./review-clock";

export const reportRules = z.object({ rules: qcProfileRulesSchema });
const sceneRules = new Set(["VIDEO_BLACK", "VIDEO_FREEZE", "AUDIO_SILENCE"]);
export const pending = (f: Finding) =>
	!f.ignoredByRegion && f.severity !== "INFO" && f.reviewStatus === "OPEN";
export const blocking = (f: Finding) =>
	f.severity === "FATAL" || (f.severity === "ERROR" && !f.ignoredByRegion);

type Span = { from: number; to: number; rows: Finding[] };
/** Half-open intervals. An overlap changes navigation only, never the number
 * or identity of the findings that must be reviewed. */
export function priorityGroups(findings: Finding[]) {
	const rows = findings
		.flatMap((item) => {
			const range = intervalOf(item, Number.MAX_SAFE_INTEGER);
			return range &&
				!item.ignoredByRegion &&
				sceneRules.has(item.ruleId) &&
				item.category !== "ARTIFACT_SPEC"
				? [{ ...range, item }]
				: [];
		})
		.sort((a, b) => a.from - b.from || a.to - b.to);
	const spans: Span[] = [];
	for (const row of rows) {
		const last = spans.at(-1);
		if (last && last.to > row.from) {
			last.to = Math.max(last.to, row.to);
			last.rows.push(row.item);
		} else spans.push({ from: row.from, to: row.to, rows: [row.item] });
	}
	const groups = new Map<Finding, Span>();
	for (const span of spans) for (const row of span.rows) groups.set(row, span);
	return { spans, groups };
}

export function reviewQueue(findings: Finding[]) {
	const { groups, spans } = priorityGroups(findings);
	const multi = new Set(
		spans.filter(
			(s) =>
				s.rows.some(pending) && new Set(s.rows.map((r) => r.ruleId)).size > 1,
		),
	);
	function rank(item: Finding) {
		if (item.severity === "FATAL") return 0;
		if (item.ignoredByRegion || item.severity === "INFO") return 8;
		if (!pending(item)) return blocking(item) ? 5 : 7;
		if (item.ruleId === "AUDIO_TRUE_PEAK" && item.category === "AUDIO_LOUDNESS")
			return 2;
		const span = groups.get(item);
		if (span && multi.has(span)) return 1;
		return blocking(item) ? 3 : 4;
	}
	// Keep each scene together even when its component severities differ.
	const scores = new Map<Span, number>();
	for (const span of new Set(groups.values()))
		scores.set(span, Math.min(...span.rows.map(rank)));
	const score = (item: Finding) => {
		const span = groups.get(item);
		return span ? (scores.get(span) ?? rank(item)) : rank(item);
	};
	const order = new Map(findings.map((f, i) => [f, i]));
	const start = (f: Finding) => order.get(groups.get(f)?.rows[0] ?? f) ?? 0;
	const picture = (f: Finding) => Number(f.ruleId !== "VIDEO_BLACK");
	return findings
		.slice()
		.sort(
			(a, b) =>
				score(a) - score(b) ||
				start(a) - start(b) ||
				rank(a) - rank(b) ||
				picture(a) - picture(b),
		);
}

function threshold(
	profile: QcProfileRules,
	rule: string,
	key: string,
	fallback: number,
) {
	const raw = profile.rules.find((r) => r.id === rule)?.thresholds[key];
	const n = typeof raw === "number" ? raw : raw ? raw.num / raw.den : fallback;
	return Number.isFinite(n) ? n : fallback;
}
const meter = z.object({
	truePeakCentiDbTp: z.int().optional(),
	integratedCentiLufs: z.int().optional(),
	effectiveDurationMs: z.int().nonnegative().optional(),
});
export function deviation(item: Finding, profileSnapshot: unknown) {
	const config = reportRules.safeParse(profileSnapshot).data?.rules;
	if (!config || item.category === "ARTIFACT_SPEC") return null;
	const measured = meter.safeParse(item.measured).data;
	const limit = (key: string, fallback: number) =>
		threshold(config, item.ruleId, key, fallback);
	if (
		item.ruleId === "AUDIO_TRUE_PEAK" &&
		measured?.truePeakCentiDbTp != null
	) {
		const max = limit("maximumCentiDbTp", -200);
		return {
			actual: measured.truePeakCentiDbTp / 100,
			unit: "dBTP",
			bound: `≤ ${String(max / 100)}`,
			delta: (measured.truePeakCentiDbTp - max) / 100,
			deltaUnit: "dB",
		};
	}
	if (
		item.ruleId === "AUDIO_LOUDNESS_TARGET" &&
		measured?.integratedCentiLufs != null
	) {
		const target = limit("targetCentiLufs", -2400);
		return {
			actual: measured.integratedCentiLufs / 100,
			unit: "LUFS",
			bound:
				String(target / 100) +
				" ± " +
				String(Math.max(0, limit("toleranceCentiLu", 200)) / 100),
			delta: (measured.integratedCentiLufs - target) / 100,
			deltaUnit: "LU",
		};
	}
	const interval = intervalOf(item, Number.MAX_SAFE_INTEGER);
	if (!interval || !sceneRules.has(item.ruleId) || item.ignoredByRegion)
		return null;
	const fallback = item.ruleId === "VIDEO_BLACK" ? 500 : 2000;
	const raw = Math.round(limit("minimumMs", fallback));
	const minimum = raw > 0 && raw <= 2147483647 ? raw : fallback;
	const duration = measured?.effectiveDurationMs ?? interval.to - interval.from;
	return {
		actual: duration / 1000,
		unit: "s",
		bound: `≥ ${String(minimum / 1000)}`,
		delta: (duration - minimum) / 1000,
		deltaUnit: "s",
	};
}
