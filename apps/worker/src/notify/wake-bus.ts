/**
 * Wake bus : webhook-driven "poll now" signals. The
 * inbound dispatcher publishes an encoding id; polling loops sleep through
 * `sleep(ms, interested)` and wake EARLY when a signal for an id they care
 * about arrives. The poll loop remains the ONLY state writer — a wake only
 * shortens one sleep, so with no ingress (or Redis down) behaviour is
 * exactly the fixed-interval poll (#16's framing: an optimization, never a
 * correctness dependency).
 */

export const VOD_TERMINAL_WAKE_PREFIX = "vod-terminal:";

export type WakeWatch = {
	/** Consume signals already covered by an imminent provider read. */
	takePending(): boolean;
	/** One waiter at a time. Coalesces signals received between waits. */
	wait(ms: number, cancel?: AbortSignal): Promise<boolean>;
	close(): void;
};

type Waiter = {
	interested(encodingId: string): boolean;
	wake(): void;
};

export type WakeBus = {
	/** Called by the pub/sub wiring; safe to call for unknown ids. */
	signal(encodingId: string): void;
	/** Resolves after ms, or EARLY on a matching signal. */
	sleep(ms: number, interested: (encodingId: string) => boolean): Promise<void>;
	/** Subscribe before the first provider read, so a signal during that read is retained. */
	watch(identity: string): WakeWatch;
	/** Waiters currently parked (for tests/ops). */
	size(): number;
};

export function createWakeBus(): WakeBus {
	const waiters = new Set<Waiter>();
	const watches = new Map<string, Set<() => void>>();
	return {
		signal(encodingId) {
			for (const wake of watches.get(encodingId) ?? []) wake();
			for (const waiter of [...waiters]) {
				// A throwing predicate must not skip the remaining waiters nor
				// escape into the pub/sub handler — the optimization can never
				// become a correctness dependency, STRUCTURALLY (review-186 N1;
				// unreachable today, [...].includes cannot throw).
				try {
					if (waiter.interested(encodingId)) {
						waiters.delete(waiter);
						waiter.wake();
					}
				} catch (err) {
					console.error(
						"[wake-bus] interest predicate threw (waiter left parked):",
						err instanceof Error ? err.message : err,
					);
				}
			}
		},
		sleep(ms, interested) {
			return new Promise<void>((resolve) => {
				const timer = setTimeout(() => {
					waiters.delete(waiter);
					resolve();
				}, ms);
				const waiter: Waiter = {
					interested,
					wake() {
						clearTimeout(timer);
						resolve();
					},
				};
				waiters.add(waiter);
			});
		},
		watch(identity) {
			let pending = false;
			let closed = false;
			const takePending = () => {
				if (closed || !pending) return false;
				pending = false;
				return true;
			};
			let finishWait: ((signaled: boolean) => void) | undefined;
			const onSignal = () => {
				if (finishWait) finishWait(true);
				else pending = true;
			};
			const group = watches.get(identity) ?? new Set();
			group.add(onSignal);
			watches.set(identity, group);

			return {
				takePending,
				async wait(ms, cancel) {
					if (closed || cancel?.aborted) return false;
					if (takePending()) return true;
					if (finishWait) throw new Error("Encoding wake already waiting");
					return new Promise<boolean>((resolve) => {
						const stop = () => finishWait?.(false);
						const timer = setTimeout(stop, ms);
						cancel?.addEventListener("abort", stop, { once: true });
						finishWait = (signaled) => {
							clearTimeout(timer);
							cancel?.removeEventListener("abort", stop);
							finishWait = undefined;
							resolve(signaled);
						};
					});
				},
				close() {
					if (closed) return;
					closed = true;
					group.delete(onSignal);
					if (group.size === 0) watches.delete(identity);
					finishWait?.(false);
				},
			};
		},
		size() {
			return waiters.size;
		},
	};
}
