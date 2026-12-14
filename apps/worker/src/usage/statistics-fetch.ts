import {
	createRetryingFetch,
	type SdkFetch,
} from "../orchestrator/retrying-fetch";

export const USAGE_READ_TIMEOUT_MS = 20_000;
const MAX_USAGE_RESPONSE_BYTES = 8 * 1024 * 1024;

/** The SDK reads text only after fetch resolves. A single deadline covers
 * connection retries, headers and the entire decompressed statistics page. */
export function createUsageStatisticsFetch(): SdkFetch {
	const send = createRetryingFetch({ withholdProviderDetails: true });
	return async (url, init) => {
		const request = init as RequestInit | undefined;
		const controller = new AbortController();
		const signal = request?.signal
			? AbortSignal.any([request.signal, controller.signal])
			: controller.signal;
		const timer = setTimeout(
			() => controller.abort(new Error("Usage statistics request timed out")),
			USAGE_READ_TIMEOUT_MS,
		);
		const read = async () => {
			const response = await send(url, { ...request, signal });
			if (!response.ok) {
				// Preserve the status (especially 429) without waiting for an error
				// body or passing provider details into worker logs.
				void response.body?.cancel().catch(() => {});
				return new Response(null, { status: response.status });
			}
			if (!response.body) return response;
			let bytes = 0;
			const stream = response.body.pipeThrough(
				new TransformStream<Uint8Array, Uint8Array>({
					transform(chunk, sink) {
						bytes += chunk.byteLength;
						if (bytes > MAX_USAGE_RESPONSE_BYTES)
							throw new Error("Usage statistics response too large");
						sink.enqueue(chunk);
					},
				}),
				{ signal },
			);
			const body = await new Response(stream).arrayBuffer();
			return new Response(body, response);
		};
		try {
			return await Promise.race([
				read(),
				new Promise<never>((_, reject) => {
					signal.addEventListener("abort", () => reject(signal.reason), {
						once: true,
					});
					if (signal.aborted) reject(signal.reason);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	};
}
