/** Inbox receipts and acknowledgements change one row. Heartbeats already
 * have a dedicated Live activity stream and are hidden in the event list. */
export function shouldRefreshWebhooks(
	signatureValid: boolean,
	eventType: string | null,
	affectedRows: number,
): boolean {
	if (signatureValid !== true || affectedRows !== 1) return false;
	const name = eventType?.trim() ?? "";
	return name !== "" && name !== "LIVE_ENCODING_HEARTBEAT";
}
