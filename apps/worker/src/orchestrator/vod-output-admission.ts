import {
	type EncodingPlan,
	retainedVodOutputConflict,
	type StepLogEntry,
} from "@bitovp/core";
import { vodAzureAccountCheck } from "./azure-encoder-admission";
import type { ExecutorContext } from "./executor";

/** Always inspect the original bindings, including jobs queued before the
 * current validation rules. Delay rejection until a new side effect would
 * be authorized so monitoring and cancellation can still reconcile. */
export function vodOutputCheck(
	plan: EncodingPlan,
	entries: readonly StepLogEntry[],
	resolveCredential: ExecutorContext["resolveCredential"],
) {
	const conflict = retainedVodOutputConflict(plan, entries);
	if (conflict) {
		// File names and customer paths must not leak to job or queue errors.
		return async (): Promise<never> => {
			throw new Error(
				`VOD output conflict (${conflict.code}). Review storage destinations and re-run as a new job.`,
			);
		};
	}
	return vodAzureAccountCheck(plan, entries, resolveCredential);
}

/** A START retained after a crash can be an already-running encode. Defer
 * those checks to the executor, which first reconciles the provider status. */
export function needsVodOutputSetupCheck(
	entries: readonly StepLogEntry[],
): boolean {
	const next = entries.find((entry) => entry.status !== "DONE");
	if (
		!next ||
		next.kind.startsWith("AWAIT_") ||
		next.kind === "CAPTURE_PER_TITLE_RESULTS"
	)
		return false;
	return (
		!next.kind.startsWith("START_") ||
		(next.status === "PENDING" && next.startedAt === undefined)
	);
}
