import type { QcProfileRules } from "./profiles";

/** Millisecond intervals include the start and exclude the end. */
export type FileQcInterval = { startMs: number; endMs: number };

export type FileQcIgnoreSpec = {
	headMs: number;
	tailMs: number;
	explicit: readonly (FileQcInterval & {
		reason: string;
		ruleIds: readonly string[] | null;
	})[];
};

export type FileQcIntervalFindingInput = {
	target: FileQcInterval;
	minTriggerMs: number;
	durationMs: number | null;
	spec: FileQcIgnoreSpec;
	ruleId: string;
};

function naturalMs(value: number): boolean {
	return Number.isSafeInteger(value) && value >= 0;
}

export function isPositiveFileQcInterval(interval: FileQcInterval): boolean {
	return (
		naturalMs(interval.startMs) &&
		naturalMs(interval.endMs) &&
		interval.startMs < interval.endMs
	);
}

export function normalizeFileQcIgnoreRegions(
	regions: QcProfileRules["ignoreRegions"],
): FileQcIgnoreSpec {
	return {
		headMs: Math.round(regions.headSec * 1000),
		tailMs: Math.round(regions.tailSec * 1000),
		explicit: regions.explicitRanges.map((rule) => ({
			startMs: Math.round(rule.startSec * 1000),
			endMs: Math.round(rule.endSec * 1000),
			reason: rule.reason,
			ruleIds: rule.ruleIds ?? null,
		})),
	};
}

/** Merge overlaps and touching cuts into a canonical union. */
export function unionFileQcIntervals(
	intervals: readonly FileQcInterval[],
): FileQcInterval[] {
	const sorted = intervals
		.filter(isPositiveFileQcInterval)
		.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
	const merged: FileQcInterval[] = [];
	for (const { startMs, endMs } of sorted) {
		const last = merged.at(-1);
		if (last && startMs <= last.endMs) {
			last.endMs = Math.max(last.endMs, endMs);
		} else {
			merged.push({ startMs, endMs });
		}
	}
	return merged;
}

function subtractCuts(
	target: FileQcInterval,
	cuts: readonly FileQcInterval[],
): FileQcInterval[] {
	if (!isPositiveFileQcInterval(target)) return [];

	const remaining: FileQcInterval[] = [];
	let startMs = target.startMs;
	for (const cut of unionFileQcIntervals(cuts)) {
		if (cut.endMs <= startMs) continue;
		if (cut.startMs >= target.endMs) break;

		if (startMs < cut.startMs) {
			remaining.push({ startMs, endMs: cut.startMs });
		}
		startMs = cut.endMs;
		if (startMs >= target.endMs) break;
	}
	if (startMs < target.endMs) remaining.push({ startMs, endMs: target.endMs });
	return remaining;
}

/** Keep all residual evidence. Trigger on a continuous interval meeting the rule minimum. */
export function classifyFileQcIntervalFinding({
	target,
	minTriggerMs,
	durationMs,
	spec,
	ruleId,
}: FileQcIntervalFindingInput) {
	if (
		[
			naturalMs(target.startMs),
			naturalMs(target.endMs),
			naturalMs(minTriggerMs),
			naturalMs(spec.headMs),
			naturalMs(spec.tailMs),
			durationMs === null || naturalMs(durationMs),
		].some((valid) => !valid)
	) {
		throw new RangeError(
			"Expected nonnegative safe integer milliseconds for File QC intervals",
		);
	}

	const clip = (time: number) =>
		durationMs === null ? time : Math.min(time, durationMs);
	const cuts = [{ startMs: 0, endMs: clip(spec.headMs) }];
	if (durationMs !== null) {
		cuts.push({
			startMs: Math.max(0, durationMs - spec.tailMs),
			endMs: durationMs,
		});
	}
	for (const range of spec.explicit) {
		if (
			range.reason.trim() &&
			isPositiveFileQcInterval(range) &&
			(range.ruleIds === null || range.ruleIds.includes(ruleId))
		) {
			cuts.push({ startMs: clip(range.startMs), endMs: clip(range.endMs) });
		}
	}

	const remainingIntervals = subtractCuts(target, cuts);
	let totalRemainingMs = 0;
	let effectiveDurationMs = 0;
	for (const { startMs, endMs } of remainingIntervals) {
		const length = endMs - startMs;
		totalRemainingMs += length;
		effectiveDurationMs = Math.max(effectiveDurationMs, length);
	}
	return {
		remainingIntervals,
		totalRemainingMs,
		effectiveDurationMs,
		ignoredByRegion:
			target.startMs < target.endMs && remainingIntervals.length === 0,
		triggers: effectiveDurationMs > 0 && effectiveDurationMs >= minTriggerMs,
		tailRegionUnavailable: durationMs === null && spec.tailMs > 0,
	};
}
