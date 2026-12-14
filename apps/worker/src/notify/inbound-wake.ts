import { AsyncLocalStorage } from "node:async_hooks";

type InboxWake = { organizationId: string; eventId: string };

const MAX_PENDING_HINTS = 1_000;
const DISPATCH_BATCH_SIZE = 16;
const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;

/** Drain committed hints, using the persisted inbox after a lost connection or
 * failed queue handoff. Backoff exists only while there's recovery work. */
export function createInboundWakePump(deps: {
	dispatch(wake: InboxWake): Promise<void>;
	recover(): Promise<void>;
	failed(): void;
}) {
	// The shared pump is constructed at worker startup, outside any tenant.
	// A full scan replaces all pending hints, so it must run in that same
	// context even when a scoped notification scheduled the retry timer.
	const recoverAll = AsyncLocalStorage.bind(deps.recover);
	const pending = new Map<string, InboxWake>();
	let needsRecovery = false;
	let stopped = false;
	let retryMs = FIRST_RETRY_MS;
	let retry: ReturnType<typeof setTimeout> | undefined;
	let running: Promise<void> | undefined;

	async function drain() {
		while (!stopped) {
			if (needsRecovery) {
				needsRecovery = false;
				pending.clear();
				await recoverAll();
				continue;
			}
			if (pending.size === 0) return;
			const batch = [...pending.entries()].slice(0, DISPATCH_BATCH_SIZE);
			for (const [key] of batch) pending.delete(key);
			const results = await Promise.allSettled(
				batch.map(([, wake]) => deps.dispatch(wake)),
			);
			if (results.some((result) => result.status === "rejected"))
				throw new Error("Webhook inbox handoff failed");
		}
	}

	function kick() {
		if (stopped || running || retry || (!needsRecovery && !pending.size))
			return;
		running = Promise.resolve()
			.then(drain)
			.then(
				() => {
					retryMs = FIRST_RETRY_MS;
				},
				() => {
					if (stopped) return;
					needsRecovery = true;
					pending.clear();
					deps.failed();
					retry = setTimeout(() => {
						retry = undefined;
						kick();
					}, retryMs);
					retry.unref();
					retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
				},
			)
			.finally(() => {
				running = undefined;
				kick();
			});
	}

	return {
		recover() {
			if (stopped) return;
			needsRecovery = true;
			kick();
		},
		message(wake: InboxWake) {
			if (stopped) return;
			pending.set(`${wake.organizationId}:${wake.eventId}`, wake);
			if (pending.size > MAX_PENDING_HINTS) {
				needsRecovery = true;
				pending.clear();
			}
			kick();
		},
		async close() {
			stopped = true;
			clearTimeout(retry);
			pending.clear();
			await running;
		},
	};
}
