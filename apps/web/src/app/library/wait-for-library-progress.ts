import {
	type QueryClient,
	type QueryKey,
	QueryObserver,
} from "@tanstack/react-query";
import { activityQuery } from "@/lib/activity-query";

const PROGRESS_DEADLINE_MS = 15 * 60_000;
const INITIAL_RECOVERY_DELAY_MS = 15_000;
const MAX_RECOVERY_DELAY_MS = 120_000;

export class LibraryProgressDeadlineError extends Error {}

/** An observer scoped to a single accepted operation. A deadline recovers
 * missed hints and releases the observer when the user leaves the operation. */
export function waitForLibraryProgress<T>(
	client: QueryClient,
	options: {
		queryKey: QueryKey;
		signal: AbortSignal;
		read(signal: AbortSignal): Promise<T>;
		isTerminal(value: T): boolean;
		retry?(failures: number, error: Error): boolean;
		retryDelay?: number;
	},
): Promise<T> {
	const observer = new QueryObserver(client, {
		queryKey: options.queryKey,
		...activityQuery("library"),
		gcTime: 0,
		retry: options.retry ?? false,
		retryDelay: options.retryDelay,
		queryFn: ({ signal }) =>
			options.read(AbortSignal.any([signal, options.signal])),
	});
	return new Promise((resolve, reject) => {
		const { signal } = options;
		let unsubscribe: (() => void) | undefined;
		let recovery: ReturnType<typeof setTimeout> | undefined;
		let recoveryDelay = INITIAL_RECOVERY_DELAY_MS;
		let completed = false;
		function finish(settle: () => void) {
			if (completed) return;
			completed = true;
			clearTimeout(deadline);
			clearTimeout(recovery);
			signal.removeEventListener("abort", onAbort);
			unsubscribe?.();
			settle();
		}
		const onAbort = () => finish(() => reject(signal.reason));
		const deadline = setTimeout(
			() => finish(() => reject(new LibraryProgressDeadlineError())),
			PROGRESS_DEADLINE_MS,
		);
		if (signal.aborted) {
			onAbort();
			return;
		}
		signal.addEventListener("abort", onAbort, { once: true });
		unsubscribe = observer.subscribe((result) => {
			if (completed || result.fetchStatus !== "idle") return;
			try {
				if (result.isError) throw result.error;
				if (!result.isSuccess) return;
				if (options.isTerminal(result.data)) {
					finish(() => resolve(result.data));
					return;
				}
				// Only this reservation is read, with increasing delays while
				// it awaits a notification and a hard deadline for the whole wait.
				clearTimeout(recovery);
				recovery = setTimeout(() => {
					recoveryDelay = Math.min(MAX_RECOVERY_DELAY_MS, recoveryDelay * 2);
					void observer.refetch({ cancelRefetch: false });
				}, recoveryDelay);
			} catch (error) {
				finish(() => reject(error));
			}
		});
		if (completed) unsubscribe();
	});
}
