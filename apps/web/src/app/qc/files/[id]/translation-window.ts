import { ApiError } from "@/lib/api";

// The route uses a fixed 60-second budget. A refusal occurs before inference.
// Retain the verified prefix and retry only the refused batch.
function nextWindow(signal: AbortSignal) {
	signal.throwIfAborted();
	return new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", stop);
			resolve();
		}, 61_000);
		function stop() {
			clearTimeout(timer);
			reject(signal.reason);
		}
		signal.addEventListener("abort", stop, { once: true });
	});
}
export async function requestTranslationWindow<T>(
	request: () => Promise<T>,
	signal: AbortSignal,
	waiting: (value: boolean) => void,
) {
	for (let retries = 0; ; retries++) {
		signal.throwIfAborted();
		try {
			return await request();
		} catch (error) {
			if (!(error instanceof ApiError) || error.status !== 429 || retries >= 2)
				throw error;
			waiting(true);
			try {
				await nextWindow(signal);
			} finally {
				if (!signal.aborted) waiting(false);
			}
		}
	}
}
