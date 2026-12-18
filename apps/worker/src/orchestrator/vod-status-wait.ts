import type { WakeWatch } from "../notify/wake-bus";

export type VodStatusWait = {
	waitAfter(status: string, deadline: number): Promise<void>;
	close(): void;
};

export function createVodStatusWait(deps: {
	watch: WakeWatch;
	intervalMs: number;
	/** Null when terminal coverage cannot be established. */
	readIntervalMs(): Promise<number | null>;
	pollSleep(ms: number): Promise<void>;
	renewLease(): Promise<void>;
	shouldCancel(): Promise<boolean>;
}): VodStatusWait {
	let readbackGraceUntil = 0;
	return {
		async waitAfter(status, deadline) {
			const start = Date.now();
			const interval =
				status === "RUNNING" && start >= readbackGraceUntil
					? await deps.readIntervalMs().catch(() => null)
					: null;
			if (interval === null) {
				await deps.pollSleep(
					Math.max(0, Math.min(start + deps.intervalMs, deadline) - Date.now()),
				);
				return;
			}

			let nextRead = Math.min(deadline, start + interval);
			// A slow lookup may itself consume a full tick.
			if (Date.now() >= nextRead) return deps.renewLease();
			while (Date.now() < nextRead) {
				const signaled = await deps.watch.wait(
					Math.min(deps.intervalMs, nextRead - Date.now()),
				);
				await deps.renewLease();
				if (signaled) {
					// The delivery can precede the status API's terminal readback.
					readbackGraceUntil = Date.now() + 2 * deps.intervalMs;
					return;
				}
				// Return to the normal status/cancel path so a verified terminal
				// state still wins over a user cancel arriving while we sleep.
				if (Date.now() >= nextRead || (await deps.shouldCancel())) return;

				// A rotation, a burst or stalled delivery can only bring the
				// next read forward. Continual updates cannot postpone it.
				const checkpoint = Date.now();
				if (checkpoint >= nextRead) return;
				const revised = await deps.readIntervalMs().catch(() => null);
				if (Date.now() - checkpoint >= deps.intervalMs)
					return deps.renewLease();
				if (revised === null || revised <= deps.intervalMs) return;
				nextRead = Math.min(nextRead, checkpoint + revised);
			}
		},
		close: () => deps.watch.close(),
	};
}
