function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Order-insensitive for object keys, order-sensitive for arrays. */
export function jsonValuesEqual(a: unknown, b: unknown): boolean {
	if (a === b) {
		return true;
	}
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
			return false;
		}
		return a.every((item, index) => jsonValuesEqual(item, b[index]));
	}
	if (isRecord(a) && isRecord(b)) {
		// Treat undefined-valued keys as absent — buildPlan leaves a few
		// (e.g. bitmovin.accountId: undefined) that zod keeps but JSON drops;
		// matches vitest toEqual / how plans persist as JSON.
		const aKeys = Object.keys(a).filter((key) => a[key] !== undefined);
		const bKeys = Object.keys(b).filter((key) => b[key] !== undefined);
		if (aKeys.length !== bKeys.length) {
			return false;
		}
		return aKeys.every(
			(key) => Object.hasOwn(b, key) && jsonValuesEqual(a[key], b[key]),
		);
	}
	return false;
}
