import {
	focusManager,
	type Query,
	type QueryClient,
} from "@tanstack/react-query";

type ActivityArea = "live" | "vod" | "qc" | "library" | "webhooks";
type LiveChangeKind =
	| "channel"
	| "heartbeat"
	| "schedule"
	| "alerts"
	| "observation";

type ActivityTarget = {
	area: ActivityArea;
	channelId?: string;
	runId?: string;
	kinds?: readonly LiveChangeKind[];
	watch?: (data: unknown) => boolean;
};

type ActivityChange = {
	area: ActivityArea;
	channelId?: string;
	runId?: string;
	kind?: LiveChangeKind;
};

const CALLBACK_DELAY_MS = 250;
const HEARTBEAT_BATCH_MS = 5_000;
const MAX_FRAME_BYTES = 16_384;

export function activityQuery(
	area: ActivityArea,
	options: Omit<ActivityTarget, "area"> = {},
) {
	return {
		meta: { activity: { area, ...options } },
		refetchOnMount: "always" as const,
		refetchOnWindowFocus: ({ state }: { state: { data: unknown } }) =>
			state.data === undefined || options.watch?.(state.data) !== false,
	};
}

function target(query: Query): ActivityTarget | undefined {
	if (!query.isActive()) return;
	const activity = query.meta?.activity as ActivityTarget | undefined;
	return activity?.watch?.(query.state.data) === false ? undefined : activity;
}

function matches(
	subscription: ActivityTarget,
	change: ActivityChange,
): boolean {
	return (
		change.area === subscription.area &&
		(!change.channelId ||
			!subscription.channelId ||
			change.channelId === subscription.channelId) &&
		(!change.runId ||
			!subscription.runId ||
			change.runId === subscription.runId) &&
		(!change.kind ||
			!subscription.kinds ||
			subscription.kinds.includes(change.kind))
	);
}

function parseChange(data: string): ActivityChange | undefined {
	try {
		const value: unknown = JSON.parse(data);
		if (!value || typeof value !== "object") return;
		const { area, channelId, runId, kind } = value as Record<string, unknown>;
		if (
			area !== "live" &&
			area !== "vod" &&
			area !== "qc" &&
			area !== "library" &&
			area !== "webhooks"
		)
			return;
		if (channelId !== undefined && typeof channelId !== "string") return;
		if (runId !== undefined && typeof runId !== "string") return;
		if (
			kind !== undefined &&
			kind !== "channel" &&
			kind !== "heartbeat" &&
			kind !== "schedule" &&
			kind !== "alerts" &&
			kind !== "observation"
		)
			return;
		return { area, channelId, runId, kind };
	} catch {
		return;
	}
}

async function readEvents(
	body: ReadableStream<Uint8Array>,
	onEvent: (name: string, data: string) => void,
) {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let pending = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return;
			pending += decoder.decode(value, { stream: true });
			let separator = /\r?\n\r?\n/.exec(pending);
			while (separator) {
				if (separator.index > MAX_FRAME_BYTES)
					throw new Error("Activity frame too large");
				const frame = pending.slice(0, separator.index).split(/\r?\n/);
				pending = pending.slice(separator.index + separator[0].length);
				const event = frame
					.find((line) => line.startsWith("event:"))
					?.slice(6)
					.trim();
				const data = frame
					.filter((line) => line.startsWith("data:"))
					.map((line) => line.slice(5).trimStart())
					.join("\n");
				if (event) onEvent(event, data);
				separator = /\r?\n\r?\n/.exec(pending);
			}
			if (pending.length > MAX_FRAME_BYTES)
				throw new Error("Activity frame too large");
		}
	} finally {
		void reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

/**
 * One stream per QueryClient. The committed activity payload is a hint to
 * re-read the authorized snapshot; it is never applied as application data.
 */
export function observeActivity(client: QueryClient) {
	const cache = client.getQueryCache();
	const changed = new Set<Query>();
	const heartbeatChanged = new Set<Query>();
	const waitForSnapshot = new Set<Query>();
	let stream: AbortController | undefined;
	let retry: ReturnType<typeof setTimeout> | undefined;
	let batch: ReturnType<typeof setTimeout> | undefined;
	let heartbeatBatch: ReturnType<typeof setTimeout> | undefined;
	let reconnectDelay = 1_000;
	let stopped = false;
	let denied = false;

	function flush(pending: Set<Query>) {
		if (!focusManager.isFocused()) {
			pending.clear();
			return;
		}
		const ready = new Set<Query>();
		for (const query of pending) {
			if (!target(query)) continue;
			if (query.state.fetchStatus === "fetching") {
				// An older request may already hold a pre-event snapshot.
				waitForSnapshot.add(query);
			} else {
				ready.add(query);
			}
		}
		pending.clear();
		if (ready.size > 0) {
			void client.invalidateQueries(
				{ type: "active", predicate: (query) => ready.has(query) },
				{ cancelRefetch: false },
			);
		}
	}

	function scheduleBatch() {
		if (!changed.size || batch !== undefined) return;
		batch = setTimeout(() => {
			batch = undefined;
			flush(changed);
		}, CALLBACK_DELAY_MS);
	}

	function scheduleRefresh(change?: ActivityChange) {
		const pending = change?.kind === "heartbeat" ? heartbeatChanged : changed;
		for (const query of cache.getAll()) {
			const activity = target(query);
			if (activity && (!change || matches(activity, change)))
				pending.add(query);
		}
		if (pending === changed) {
			scheduleBatch();
		} else if (pending.size && heartbeatBatch === undefined) {
			heartbeatBatch = setTimeout(() => {
				heartbeatBatch = undefined;
				flush(heartbeatChanged);
			}, HEARTBEAT_BATCH_MS);
		}
	}

	function disconnect() {
		stream?.abort();
		stream = undefined;
		clearTimeout(retry);
		retry = undefined;
		clearTimeout(batch);
		batch = undefined;
		clearTimeout(heartbeatBatch);
		heartbeatBatch = undefined;
		changed.clear();
		heartbeatChanged.clear();
		waitForSnapshot.clear();
	}

	function reconcile() {
		if (stopped || denied) return;
		if (
			!focusManager.isFocused() ||
			!cache.getAll().some((query) => target(query))
		) {
			disconnect();
			return;
		}
		if (stream || retry !== undefined) return;
		const controller = new AbortController();
		stream = controller;
		void listen(controller);
	}

	async function listen(controller: AbortController) {
		let ready = false;
		try {
			const response = await fetch("/api/activity", {
				credentials: "same-origin",
				redirect: "manual",
				cache: "no-store",
				headers: { Accept: "text/event-stream" },
				signal: controller.signal,
			});
			if (controller.signal.aborted) return;
			const isEventStream = response.headers
				.get("Content-Type")
				?.startsWith("text/event-stream");
			if (
				response.type === "opaqueredirect" ||
				(response.status >= 300 && response.status < 400) ||
				(response.ok && !isEventStream) ||
				(response.status >= 400 &&
					response.status < 500 &&
					response.status !== 408 &&
					response.status !== 429)
			) {
				// An unauthorized or unsupported endpoint cannot heal by retrying
				// on the same document. Normal snapshots and focus still work.
				denied = true;
				void response.body?.cancel().catch(() => {});
				return;
			}
			if (!response.ok || !isEventStream || !response.body) {
				void response.body?.cancel().catch(() => {});
				return;
			}
			await readEvents(response.body, (name, data) => {
				if (controller.signal.aborted) return;
				if (name === "ready" && !ready) {
					ready = true;
					reconnectDelay = 1_000;
					scheduleRefresh();
				}
				if (name === "unavailable") ready = false;
				if (name === "change" && ready) {
					const change = parseChange(data);
					if (change) scheduleRefresh(change);
				}
			});
		} catch {
			// A new ready event after reconnect invalidates the missed snapshots.
		} finally {
			if (stream === controller) {
				stream = undefined;
				if (!denied && !stopped) {
					retry = setTimeout(() => {
						retry = undefined;
						reconcile();
					}, reconnectDelay);
					reconnectDelay = Math.min(30_000, reconnectDelay * 2);
				}
			}
		}
	}

	let scheduled = false;
	function scheduleReconcile() {
		if (scheduled) return;
		scheduled = true;
		queueMicrotask(() => {
			scheduled = false;
			reconcile();
		});
	}

	const unsubscribe = cache.subscribe(({ query, type }) => {
		if (
			type === "updated" &&
			query.state.fetchStatus === "idle" &&
			waitForSnapshot.delete(query) &&
			target(query)
		) {
			changed.add(query);
			scheduleBatch();
		}
		if (type === "removed") {
			changed.delete(query);
			heartbeatChanged.delete(query);
			waitForSnapshot.delete(query);
		}
		if (
			type === "observerRemoved" ||
			type === "observerOptionsUpdated" ||
			(query.meta?.activity && (type === "updated" || type === "observerAdded"))
		)
			scheduleReconcile();
	});
	const unsubscribeFocus = focusManager.subscribe(scheduleReconcile);
	scheduleReconcile();

	return () => {
		stopped = true;
		unsubscribe();
		unsubscribeFocus();
		disconnect();
	};
}
