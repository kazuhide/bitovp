import { loadEnv } from "@bitovp/core";
import {
	type ActivityHint,
	listenForDatabaseNotifications,
	parseActivityNotification,
} from "@bitovp/db/notifications";

type ActivitySignal = "ready" | "unavailable" | "change" | "reauthorize";
type Subscriber = (event: ActivitySignal, hint?: ActivityHint) => void;

export function createActivityHub(
	connect: (callbacks: {
		ready(): void;
		unavailable(): void;
		message(payload: string): void;
	}) => () => Promise<void>,
) {
	const subscriptions = new Map<string, Set<Subscriber>>();
	let ready = false;
	let close: (() => Promise<void>) | undefined;
	let connection = 0;

	function broadcast(signal: ActivitySignal) {
		for (const group of subscriptions.values()) {
			for (const subscriber of group) subscriber(signal);
		}
	}

	return {
		subscribe(organizationId: string, subscriber: Subscriber) {
			const org = subscriptions.get(organizationId) ?? new Set<Subscriber>();
			org.add(subscriber);
			subscriptions.set(organizationId, org);
			if (ready) subscriber("ready");
			if (!close) {
				const generation = ++connection;
				close = connect({
					ready() {
						if (generation !== connection) return;
						ready = true;
						broadcast("ready");
					},
					unavailable() {
						if (generation !== connection) return;
						ready = false;
						broadcast("unavailable");
					},
					message(payload) {
						if (!ready || generation !== connection) return;
						if (payload === "reauthorize") {
							broadcast("reauthorize");
							return;
						}
						const activity = parseActivityNotification(payload);
						if (!activity) return;
						const { organizationId: owner, ...hint } = activity;
						for (const send of subscriptions.get(owner) ?? []) {
							send("change", hint);
						}
					},
				});
			}
			return () => {
				org.delete(subscriber);
				if (org.size === 0) subscriptions.delete(organizationId);
				if (subscriptions.size === 0 && close) {
					const stop = close;
					close = undefined;
					ready = false;
					++connection;
					void stop().catch(() => {});
				}
			};
		},
	};
}

const activityGlobal = globalThis as typeof globalThis & {
	bitovpActivityHub?: ReturnType<typeof createActivityHub>;
};

export function subscribeToActivity(
	organizationId: string,
	subscriber: Subscriber,
) {
	activityGlobal.bitovpActivityHub ??= createActivityHub((callbacks) =>
		listenForDatabaseNotifications({
			databaseUrl: loadEnv().DATABASE_URL,
			channel: "bitovp_activity",
			...callbacks,
		}),
	);
	return activityGlobal.bitovpActivityHub.subscribe(organizationId, subscriber);
}

const MAX_BUFFERED_MESSAGES = 32;
const KEEPALIVE_MS = 25_000;

export function createActivityResponse(deps: {
	signal: AbortSignal;
	expiresAt?: number;
	authorize?(): Promise<boolean>;
	subscribe(subscriber: Subscriber): () => void;
}) {
	const encoder = new TextEncoder();
	let unsubscribe: (() => void) | undefined;
	let keepalive: ReturnType<typeof setInterval> | undefined;
	let expiration: ReturnType<typeof setTimeout> | undefined;
	let stopped = false;

	function cleanup() {
		if (stopped) return;
		stopped = true;
		deps.signal.removeEventListener("abort", abort);
		clearInterval(keepalive);
		clearTimeout(expiration);
		unsubscribe?.();
	}

	let abort: () => void;
	const stream = new ReadableStream<Uint8Array>(
		{
			start(controller) {
				abort = () => {
					if (stopped) return;
					cleanup();
					controller.close();
				};
				if (deps.signal.aborted) {
					abort();
					return;
				}
				deps.signal.addEventListener("abort", abort, { once: true });
				const write = (frame: string) => {
					if (stopped) return;
					if (deps.expiresAt !== undefined && deps.expiresAt <= Date.now()) {
						abort();
						return;
					}
					// A slow reader reconnects and reloads instead of accumulating hints.
					if ((controller.desiredSize ?? 0) <= 0) {
						abort();
						return;
					}
					controller.enqueue(encoder.encode(frame));
				};
				write(": connected\n\n");
				let ready = false;
				let authorization = 0;
				const send = (event: ActivitySignal, hint?: ActivityHint) =>
					write(
						"event: " +
							event +
							"\ndata: " +
							JSON.stringify(hint ?? {}) +
							"\n\n",
					);
				try {
					unsubscribe = deps.subscribe((event, hint) => {
						if (event === "reauthorize") {
							abort();
							return;
						}
						if (event === "unavailable") {
							++authorization;
							ready = false;
							send(event);
							return;
						}
						if (event === "ready") {
							ready = false;
							const generation = ++authorization;
							if (!deps.authorize) {
								ready = true;
								send(event);
								return;
							}
							// Recheck after LISTEN, including when access may have changed
							// while the database notification connection was offline.
							void deps.authorize().then(
								(allowed) => {
									if (stopped || generation !== authorization) return;
									if (!allowed) {
										abort();
										return;
									}
									ready = true;
									send(event);
								},
								() => {
									if (generation === authorization) abort();
								},
							);
							return;
						}
						if (ready) send(event, hint);
					});
				} catch (error) {
					cleanup();
					throw error;
				}
				if (stopped) {
					unsubscribe();
					return;
				}
				// Transport keepalive only. It never reads the database or provider.
				keepalive = setInterval(() => write(": keepalive\n\n"), KEEPALIVE_MS);
				keepalive.unref();
				if (deps.expiresAt !== undefined) {
					expiration = setTimeout(
						abort,
						Math.max(0, Math.min(2_147_483_647, deps.expiresAt - Date.now())),
					);
					expiration.unref();
				}
			},
			cancel: cleanup,
		},
		{ highWaterMark: MAX_BUFFERED_MESSAGES },
	);
	return new Response(stream, {
		headers: {
			"Content-Type": "text/event-stream; charset=utf-8",
			"Cache-Control": "private, no-cache, no-store, no-transform",
			"X-Accel-Buffering": "no",
		},
	});
}
