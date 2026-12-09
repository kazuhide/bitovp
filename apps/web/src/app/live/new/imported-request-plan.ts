import { type LiveChannelPlan, liveChannelPlanSchema } from "@bitovp/core";
import { plansDeepEqual } from "@bitovp/core/wizard";

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function keyedRows(rows: unknown[]) {
	const result = new Map<string, Record<string, unknown>>();
	for (const row of rows) {
		if (!isRecord(row) || typeof row.key !== "string" || result.has(row.key))
			return undefined;
		result.set(row.key, row);
	}
	return result;
}

// Apply the form's edits to the imported JSON. The writer may omit a default
// that the operator's JSON spelled out, even on an entirely untouched track.
function applyFormEdits(
	raw: unknown,
	before: unknown,
	after: unknown,
): unknown {
	if (plansDeepEqual(before, after)) return raw;
	if (Array.isArray(raw) && Array.isArray(before) && Array.isArray(after)) {
		const source = keyedRows(raw);
		const baseline = keyedRows(before);
		const edited = keyedRows(after);
		// For unkeyed or ambiguous rows use the form's entire changed array.
		if (!source || !baseline || !edited) return after;
		return [...edited].map(([key, row]) =>
			source.has(key) && baseline.has(key)
				? applyFormEdits(source.get(key), baseline.get(key), row)
				: row,
		);
	}
	if (!isRecord(raw) || !isRecord(before) || !isRecord(after)) return after;
	// Fields from one resource variant do not belong on its replacement.
	if (["kind", "codec", "type"].some((key) => before[key] !== after[key]))
		return after;
	const fields = new Set([...Object.keys(raw), ...Object.keys(after)]);
	return Object.fromEntries(
		[...fields]
			.map((key) => [key, applyFormEdits(raw[key], before[key], after[key])])
			.filter(([, value]) => value !== undefined),
	);
}

export function importedRequestPlan(
	raw: Record<string, unknown>,
	before: unknown,
	after: unknown,
	effective: LiveChannelPlan,
): Record<string, unknown> | undefined {
	const candidate = applyFormEdits(raw, before, after);
	if (!isRecord(candidate)) return undefined;
	const parsed = liveChannelPlanSchema.safeParse(candidate);
	return parsed.success && plansDeepEqual(parsed.data, effective)
		? candidate
		: undefined;
}
