/** Resolve the customer-facing URL on the server before passing it to the browser. */
export function grafanaDashboardBase(
	configured: string | undefined,
): string | undefined {
	if (!configured?.trim()) return undefined;
	try {
		const url = new URL(configured);
		if (
			!["http:", "https:"].includes(url.protocol) ||
			url.username ||
			url.password ||
			url.search ||
			url.hash
		)
			return undefined;
		url.pathname = `${url.pathname.replace(/\/+$/, "")}/d/bitovp-live/bitovp-live`;
		return url.href;
	} catch {
		return undefined;
	}
}

export function grafanaRunLink(
	base: string,
	channelId: string,
	run: {
		id: string;
		createdAt: string;
		endedAt?: string | null;
		lastHeartbeatAt?: string | null;
		lastReceiptAt?: string | null;
	},
	window: "recent" | "full" = "recent",
): string {
	const url = new URL(base);
	url.searchParams.set("var-channel", channelId);
	url.searchParams.set("var-run", run.id);
	if (run.endedAt) {
		const from = Date.parse(run.createdAt);
		const ended = Date.parse(run.endedAt);
		const clock = window === "full" ? run.lastReceiptAt : run.lastHeartbeatAt;
		const last = clock ? Date.parse(clock) : Number.NaN;
		const to = Number.isFinite(last) ? Math.max(ended, last) : ended;
		if (Number.isFinite(from) && Number.isFinite(to) && from < to) {
			// The header's quick link stays within the analytics window. The
			// history link intentionally opens every retained heartbeat.
			url.searchParams.set(
				"from",
				String(window === "full" ? from : Math.max(from, to - 30 * 60_000)),
			);
			url.searchParams.set("to", String(to));
		}
	}
	return url.href;
}
