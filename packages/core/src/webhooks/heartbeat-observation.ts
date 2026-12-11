function object(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

/** Observed ES 2.281 / EMS 0.48 envelope. This parser does not verify its signature. */
export function parseHeartbeatEnvelope(body: unknown) {
	const raw = object(body);
	const encoding = object(raw?.encoding);
	const value = object(raw?.value);
	if (
		raw?.eventType !== "LIVE_ENCODING_HEARTBEAT" ||
		typeof raw.webhookId !== "string" ||
		!UUID.test(raw.webhookId) ||
		typeof encoding?.id !== "string" ||
		!UUID.test(encoding.id) ||
		!value
	) {
		return null;
	}
	return { webhookId: raw.webhookId, encodingId: encoding.id, value };
}
