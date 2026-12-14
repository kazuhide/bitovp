/** The DONE create steps are the sole plan-output → provider-id binding.
 * Repeated evidence must agree in both directions. Keep ambiguous entries out
 * of both scoring and verification, regardless of the order of the step log. */
export function providerOutputIdsFromStepLog(
	stepLog: unknown,
): Map<string, string> {
	const ids = new Map<string, string | null>();
	const keys = new Map<string, string | null>();
	if (!Array.isArray(stepLog)) return new Map();
	for (const entry of stepLog) {
		if (!entry || typeof entry !== "object") continue;
		const { step, status, resourceId } = entry;
		if (
			status !== "DONE" ||
			typeof step !== "string" ||
			!step.startsWith("output:") ||
			typeof resourceId !== "string" ||
			!resourceId
		)
			continue;
		const key = step.slice("output:".length);
		ids.set(
			key,
			ids.has(key) && ids.get(key) !== resourceId ? null : resourceId,
		);
		keys.set(
			resourceId,
			keys.has(resourceId) && keys.get(resourceId) !== key ? null : key,
		);
	}
	const bound = new Map<string, string>();
	for (const [key, id] of ids)
		if (id && keys.get(id) === key) bound.set(key, id);
	return bound;
}
