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
	run: { id: string; createdAt: string; endedAt?: string | null },
): string {
	const url = new URL(base);
	url.searchParams.set("var-channel", channelId);
	url.searchParams.set("var-run", run.id);
	if (run.endedAt) {
		const from = Date.parse(run.createdAt);
		const to = Date.parse(run.endedAt);
		if (Number.isFinite(from) && Number.isFinite(to) && from < to) {
			// Match the live window and keep long historical broadcasts queryable.
			url.searchParams.set("from", String(Math.max(from, to - 30 * 60_000)));
			url.searchParams.set("to", String(to));
		}
	}
	return url.href;
}
