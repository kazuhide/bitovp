import type { WakeWatch } from "../notify/wake-bus";

export type VodStatusWait = {
	beforeRead(): void;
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
	function allowReadback() {
		// The delivery can precede the status API's terminal readback.
		readbackGraceUntil = Date.now() + 2 * deps.intervalMs;
	}

	// The metadata query itself is not cancellable. Allow only one in flight
	// and never attach another waiter to a query that outlived its tick.
	let checking = false;
	async function checkInterval() {
		checking = true;
		try {
			return await deps.readIntervalMs();
		} catch {
			return null;
		} finally {
			checking = false;
		}
	}

	return {
		beforeRead() {
			// A terminal event also wakes the ordinary poll or retry sleep.
			// Consume its latched copy before the GET, never after it starts.
			if (deps.watch.takePending()) allowReadback();
		},
		async waitAfter(status, deadline) {
			if (status !== "RUNNING" || Date.now() < readbackGraceUntil) {
				await deps.pollSleep(
					Math.max(0, Math.min(deps.intervalMs, deadline - Date.now())),
				);
				return;
			}

			let nextRead = deadline;
			let initial = true;
			for (;;) {
				const start = Date.now();
				const end = Math.min(nextRead, start + deps.intervalMs);
				if (start >= end) return deps.renewLease();

				// Arm the terminal wake before the lookup. Share one timer across
				// the lookup and the rest of the lease tick.
				const timer = new AbortController();
				const wake = deps.watch.wait(end - start, timer.signal);
				const result = checking
					? await wake
					: await Promise.race([wake, checkInterval()]);
				const timedOut = Date.now() >= end;
				if (
					timedOut ||
					result === null ||
					(!initial && typeof result === "number" && result <= deps.intervalMs)
				) {
					timer.abort();
					// A signal can race even a failed lookup. Do not consume it
					// without requesting the corresponding provider read.
					if (!(await wake) && !timedOut) {
						// The ordinary poll sleep renews the lease itself. A
						// recheck can outlive the job, so fence an early read too.
						if (initial) return deps.pollSleep(Math.max(0, end - Date.now()));
						return deps.renewLease();
					}
				}

				const signaled = await wake;
				await deps.renewLease();
				if (signaled) {
					allowReadback();
					return;
				}
				if (timedOut || typeof result !== "number") return;
				// Changes can bring a read forward but cannot postpone it.
				nextRead = Math.min(nextRead, start + result);
				if (Date.now() >= nextRead) return;
				// A reset can make the cancel probe report a missing job. Only
				// the current owner may read provider status to settle a cancel.
				if (await deps.shouldCancel()) return deps.renewLease();
				initial = false;
			}
		},
		close: () => deps.watch.close(),
	};
}
