import { createServer } from "node:http";

type Consumer = {
	isRunning(): boolean;
	isPaused(): boolean;
	client: Promise<{ status: string }>;
};

// Observe the actual consumers. A second Node process pinging Redis alone
// cannot tell whether this worker has finished starting or begun draining.
export function workerHealthServer(options: {
	stopping(): boolean;
	consumers(): readonly (Consumer | undefined)[];
	database(): Promise<unknown>;
}) {
	let pending: Promise<boolean> | undefined;
	async function probe() {
		const workers = options.consumers();
		if (!workers.length || workers.some((worker) => !worker)) return false;
		const ready = await Promise.all(
			workers.map(
				async (worker) =>
					worker &&
					(await worker.client).status === "ready" &&
					worker.isRunning() &&
					!worker.isPaused(),
			),
		);
		if (!ready.every(Boolean)) return false;
		await options.database();
		return true;
	}

	return createServer(async (request, response) => {
		if (request.method !== "GET" || request.url !== "/health") {
			response.writeHead(404).end();
			return;
		}
		// Bound concurrent DB work even when a dependency is unavailable.
		pending ??= probe()
			.catch(() => false)
			.finally(() => {
				pending = undefined;
			});
		let timer: NodeJS.Timeout | undefined;
		const ok = await Promise.race([
			pending,
			new Promise<false>((resolve) => {
				timer = setTimeout(() => resolve(false), 3000);
			}),
		]);
		clearTimeout(timer);
		response
			.writeHead(ok && !options.stopping() ? 200 : 503, {
				"cache-control": "no-store",
				connection: "close",
			})
			.end();
	});
}
