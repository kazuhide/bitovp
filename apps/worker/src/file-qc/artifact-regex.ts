import { Worker } from "node:worker_threads";
import {
	type ArtifactConstraint,
	type ArtifactRegexEvidence,
	resolveArtifactFact,
} from "@bitovp/core";

const MAX_PATTERN_LENGTH = 200;
const MAX_INPUT_LENGTH = 16_384;
const MATCH_TIMEOUT_MS = 500;

// The worker runs fixed code. Strings reach it only as structured data.
const MATCH_WORKER = new URL(
	`data:text/javascript,${encodeURIComponent(`
		import { parentPort, workerData } from "node:worker_threads";
		const { pattern, input } = workerData;
		try {
			parentPort.postMessage(new RegExp(pattern).test(input));
		} catch {
			parentPort.postMessage(null);
		}
	`)}`,
);

/** A missing result preserves the evaluator’s unmeasured outcome. */
export async function matchFileQcArtifactRegex(
	constraint: ArtifactConstraint,
	facts: unknown,
	signal: AbortSignal,
): Promise<ArtifactRegexEvidence | undefined> {
	signal.throwIfAborted();
	const pattern = constraint.expect.regex;
	if (!pattern || pattern.length > MAX_PATTERN_LENGTH) return undefined;
	const input = resolveArtifactFact(facts, constraint.path);
	if (typeof input !== "string" || input.length > MAX_INPUT_LENGTH) {
		return undefined;
	}

	let worker: Worker;
	try {
		worker = new Worker(MATCH_WORKER, {
			workerData: { pattern, input },
			execArgv: [],
			env: {},
			resourceLimits: {
				maxYoungGenerationSizeMb: 4,
				maxOldGenerationSizeMb: 16,
				stackSizeMb: 2,
			},
		});
	} catch {
		return undefined;
	}

	const matched = await new Promise<boolean | undefined>((resolve) => {
		const unavailable = () => finish(undefined);
		const timeout = setTimeout(unavailable, MATCH_TIMEOUT_MS);
		function finish(result: boolean | undefined) {
			clearTimeout(timeout);
			signal.removeEventListener("abort", unavailable);
			resolve(result);
		}
		signal.addEventListener("abort", unavailable, { once: true });
		worker.once("message", (result: unknown) => {
			finish(typeof result === "boolean" ? result : undefined);
		});
		worker.once("error", unavailable);
		worker.once("exit", unavailable);
	});
	await worker.terminate();
	signal.throwIfAborted();

	return matched === undefined ? undefined : { pattern, input, matched };
}
