import type { Profiler } from "node:inspector";
import { Session } from "node:inspector/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

type Interval = [start: number, end: number];
type Coverage = Map<string, Interval[]>;

const root = resolve(__dirname, "../../../..");
export const sourceCoverageFiles = new Map(
	[
		"apps/web/src/lib/wizard-draft.ts",
		"apps/web/src/app/vod/new/plan-import.ts",
		"apps/web/src/app/live/new/live-plan-import.ts",
		"packages/core/src/plan/compiler.ts",
		"packages/core/src/plan/validate.ts",
		"packages/core/src/live/compiler.ts",
		"packages/core/src/live/validate.ts",
	].map((file) => [pathToFileURL(resolve(root, file)).href, file]),
);

/** V8 omits a child range when its count equals its parent's. Treat a zero
 * range as a hole in the parent and overlay any nested positive ranges. */
export function coveredIntervals(ranges: Profiler.CoverageRange[]): Interval[] {
	const outer = ranges[0];
	if (!outer?.count) return [];
	const covered: Interval[] = [];
	const active = [outer];
	let cursor = outer.startOffset;
	function append(end: number, count: number) {
		if (count > 0 && end > cursor) covered.push([cursor, end]);
		cursor = end;
	}
	for (const range of ranges.slice(1)) {
		let parent = active.at(-1);
		while (parent && parent.endOffset <= range.startOffset) {
			append(parent.endOffset, parent.count);
			active.pop();
			parent = active.at(-1);
		}
		append(range.startOffset, parent?.count ?? 0);
		active.push(range);
	}
	for (const range of active.reverse()) append(range.endOffset, range.count);
	return covered;
}

function union(left: Interval[], right: Interval[]): Interval[] {
	const intervals = [...left, ...right].sort(([a], [b]) => a - b);
	const merged: Interval[] = [];
	for (const [start, end] of intervals) {
		const last = merged.at(-1);
		if (!last || start > last[1]) merged.push([start, end]);
		else last[1] = Math.max(last[1], end);
	}
	return merged;
}

function length(intervals: Interval[]): number {
	return intervals.reduce((sum, [start, end]) => sum + end - start, 0);
}

export class CoverageHistory {
	private readonly functions: Coverage = new Map();
	coveredOffsets = 0;

	observe(snapshot: Coverage): number {
		let added = 0;
		for (const [label, next] of snapshot) {
			const previous = this.functions.get(label) ?? [];
			const current = union(previous, next);
			added += length(current) - length(previous);
			this.functions.set(label, current);
		}
		this.coveredOffsets += added;
		return added;
	}
}

export async function captureCoverage(files: ReadonlyMap<string, string>) {
	const session = new Session();
	session.connect();
	try {
		await session.post("Profiler.enable");
		await session.post("Profiler.startPreciseCoverage", {
			callCount: true,
			detailed: true,
		});
	} catch (error) {
		session.disconnect();
		throw error;
	}
	return {
		async take(): Promise<Coverage> {
			const { result } = await session.post("Profiler.takePreciseCoverage");
			const snapshot: Coverage = new Map();
			for (const { url, functions } of result) {
				const file = files.get(url);
				if (!file) continue;
				for (const { ranges, isBlockCoverage } of functions) {
					const root = ranges[0];
					if (!isBlockCoverage || !root?.count) continue;
					const label = `${file}:${root.startOffset}:${root.endOffset}`;
					const covered = coveredIntervals(ranges);
					if (covered.length > 0) snapshot.set(label, covered);
				}
			}
			return snapshot;
		},
		close() {
			session.disconnect();
		},
	};
}
