import type { ObjectStorageBrowser } from "@bitovp/storage";

type ListingBrowser = Pick<ObjectStorageBrowser, "listObjects" | "dispose">;

// A page includes opening the credential, authorization and the full response.
// Keep the deadline local to one read. A working multi-page scan and the
// guarded database writes that follow it may span multiple lease renewals.
export const WATCH_PAGE_TIMEOUT_MS = 15_000;

export async function listWatchPage(
	open: () => Promise<ListingBrowser>,
	rule: { bucket: string; prefix: string },
	cursor: string | undefined,
) {
	const timeout = new Error("Watch folder listing timed out");
	const expiresAt = performance.now() + WATCH_PAGE_TIMEOUT_MS;
	const controller = new AbortController();
	let browser: ListingBrowser | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;

	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			reject(timeout);
			controller.abort(timeout);
		}, WATCH_PAGE_TIMEOUT_MS);
		timer.unref();
	});

	async function list() {
		const opened = await open();
		// Credential resolution may complete after the caller has moved on.
		if (controller.signal.aborted) {
			opened.dispose?.();
			throw timeout;
		}
		browser = opened;
		if (performance.now() >= expiresAt) throw timeout;
		const page = await opened.listObjects({
			bucket: rule.bucket,
			prefix: rule.prefix,
			cursor,
			recursive: true,
			signal: controller.signal,
		});
		if (performance.now() >= expiresAt) throw timeout;
		return { objects: page.objects, nextCursor: page.nextCursor };
	}

	try {
		// Some SDKs (notably GCS getFiles) do not support AbortSignal.
		// Late results never reach the scan, even when a provider ignores abort.
		return await Promise.race([list(), deadline]);
	} finally {
		clearTimeout(timer);
		browser?.dispose?.();
	}
}
