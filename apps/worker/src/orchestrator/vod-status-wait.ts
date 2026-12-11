import type { WakeWatch } from "../notify/wake-bus";

/** Bound recovery for one RUNNING encoding when a terminal notification is lost. */
const RECONCILE_VOD_STATUS_MS = 60_000;

export type VodStatusWait = {
	waitAfter(status: string, deadline: number): Promise<void>;
	close(): void;
};

export function createVodStatusWait(deps: {
	watch: WakeWatch;
	intervalMs: number;
	hasTerminalRegistrations(): Promise<boolean>;
	pollSleep(ms: number): Promise<void>;
	renewLease(): Promise<void>;
	shouldCancel(): Promise<boolean>;
}): VodStatusWait {
	let readbackGraceUntil = 0;
	return {
		async waitAfter(status, deadline) {
			if (
				status !== "RUNNING" ||
				Date.now() < readbackGraceUntil ||
				!(await deps.hasTerminalRegistrations().catch(() => false))
			) {
				await deps.pollSleep(
					Math.max(0, Math.min(deps.intervalMs, deadline - Date.now())),
				);
				return;
			}

			const nextRead = Math.min(deadline, Date.now() + RECONCILE_VOD_STATUS_MS);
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
			}
		},
		close: () => deps.watch.close(),
	};
}
