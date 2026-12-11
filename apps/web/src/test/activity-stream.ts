import type { QueryClient } from "@tanstack/react-query";
import { vi } from "vitest";
import { observeActivity } from "@/lib/activity-query";

/** Serve the browser's SSE contract while data requests use each test's API fixture. */
export function testActivityStream(client: QueryClient) {
	const encoder = new TextEncoder();
	const receivers = new Set<ReadableStreamDefaultController<Uint8Array>>();
	const request = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(async (input, init) => {
			if (input !== "/api/activity")
				throw new Error("Unexpected activity request");
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					receivers.add(controller);
					controller.enqueue(encoder.encode("event: ready\ndata: {}\n\n"));
					init?.signal?.addEventListener(
						"abort",
						() => {
							if (!receivers.delete(controller)) return;
							controller.close();
						},
						{ once: true },
					);
				},
			});
			return new Response(body, {
				headers: { "Content-Type": "text/event-stream" },
			});
		});
	const stop = observeActivity(client);
	return {
		send(change: object) {
			const message = encoder.encode(
				`event: change\ndata: ${JSON.stringify(change)}\n\n`,
			);
			for (const receiver of receivers) receiver.enqueue(message);
		},
		connections: () => receivers.size,
		close() {
			stop();
			request.mockRestore();
		},
	};
}
