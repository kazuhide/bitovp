import { createServer } from "node:http";

type Consumer = {
	isRunning(): boolean;
	isPaused(): boolean;
	waitUntilReady(): Promise<{ status: string }>;
	toKey(type: string): string;
	client: Promise<{
		status: string;
		hget(key: string, field: string): Promise<string | null>;
	}>;
};

// Observe the actual consumers. A second Node process pinging Redis alone
// cannot tell whether this worker has finished starting or begun draining.
export function workerHealthServer(options: {
	stopping(): boolean;
	consumers(): readonly (Consumer | undefined)[];
	database(): Promise<unknown>;
	ownsQc?: () => Promise<boolean>;
	timeoutMs?: number;
}) {
	let probing = false;
	async function probe() {
		const workers = options.consumers();
		if (!workers.length || workers.some((worker) => !worker)) return false;
		// Keep the slot occupied until every operation settles, even when a
		// sibling fails or the calling health check has already timed out.
		const ready = await Promise.allSettled([
			...workers.map(async (worker) => {
				if (!worker) return false;
				// BullMQ uses a separate blocking socket to receive jobs.
				const blocking = await worker.waitUntilReady();
				const client = await worker.client;
				if (client.status !== "ready") return false;
				// A missing version is valid for an idle queue. The round trip
				// proves responsiveness even while a socket still says "ready".
				await client.hget(worker.toKey("meta"), "version");
				return (
					blocking.status === "ready" &&
					client.status === "ready" &&
					worker.isRunning() &&
					!worker.isPaused()
				);
			}),
			Promise.resolve()
				.then(options.database)
				.then(() => true),
			options.ownsQc ? Promise.resolve().then(options.ownsQc) : true,
		]);
		return ready.every(
			(result) => result.status === "fulfilled" && result.value === true,
		);
	}

	return createServer(async (request, response) => {
		if (request.method !== "GET" || request.url !== "/health") {
			response.writeHead(404).end();
			return;
		}
		if (probing || options.stopping()) {
			response.writeHead(503, { connection: "close" }).end();
			return;
		}
		probing = true;
		const pending = probe()
			.catch(() => false)
			.finally(() => {
				probing = false;
			});
		let timer: NodeJS.Timeout | undefined;
		const ok = await Promise.race([
			pending,
			new Promise<false>((resolve) => {
				timer = setTimeout(() => resolve(false), options.timeoutMs ?? 3000);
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
