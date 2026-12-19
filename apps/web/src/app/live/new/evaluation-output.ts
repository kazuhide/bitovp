import { type LiveChannelPlan, rebaseLivePlanForRun } from "@bitovp/core";
import {
	BROWSABLE_STORAGE_PROVIDERS,
	liveOutputKindForProvider,
} from "@/app/vod/new/stream-model";
import {
	joinOutputName,
	liveOutputName,
	splitLiveOutputFolder,
} from "@/lib/output-path";
import type { LiveWizardState } from "./build-live-plan";
import { liveOutputEntries, syncArchivePath } from "./live-output-model";

type Credential = { id: string; provider: string };
const storageProviders: ReadonlySet<string> = new Set([
	...BROWSABLE_STORAGE_PROVIDERS,
	"AZURE_BLOB",
]);

export function evaluationStorageKind(provider: string | undefined) {
	return provider && storageProviders.has(provider)
		? liveOutputKindForProvider(provider)
		: null;
}

export function validEvaluationStorage(
	state: LiveWizardState,
	credentials: readonly Credential[],
) {
	return liveOutputEntries(state).every(
		({ output }) =>
			!!output.credentialId &&
			!!output.bucket.trim() &&
			evaluationStorageKind(
				credentials.find((c) => c.id === output.credentialId)?.provider,
			) === output.kind,
	);
}

export function withEvaluationFolder(state: LiveWizardState, parent: string) {
	return syncArchivePath({
		...state,
		output: {
			...state.output,
			basePath: joinOutputName(parent, liveOutputName(state.name)),
		},
	});
}

/** Primary output, mirrors and independent archives all require a new
 * bucket when credentials change, even between accounts of one provider. */
export function selectedStorageOutput(
	previous: LiveWizardState["output"],
	credentials: readonly Credential[],
	id: string,
	picked?: { bucket: string },
) {
	const provider = credentials.find((c) => c.id === id)?.provider;
	const kind = evaluationStorageKind(provider);
	if ((id || picked) && !kind) return;
	if (
		picked &&
		(!picked.bucket.trim() ||
			!BROWSABLE_STORAGE_PROVIDERS.some((p) => p === provider))
	)
		return;
	return {
		...previous,
		credentialId: id,
		kind: kind ?? previous.kind,
		bucket:
			picked?.bucket ??
			(id && previous.credentialId === id && previous.kind === kind
				? previous.bucket
				: ""),
	};
}

/** An empty prefix from the browser means “keep the chosen parent”.
 * Only typing an empty folder puts the channel directly under the bucket. */
export function withEvaluationStorage(
	state: LiveWizardState,
	credentials: readonly Credential[],
	id: string,
	picked?: { bucket: string; path: string },
): LiveWizardState {
	const output = selectedStorageOutput(state.output, credentials, id, picked);
	if (!output) return state;
	const next = { ...state, output };
	return picked?.path.replace(/\/+$/, "")
		? withEvaluationFolder(next, picked.path)
		: syncArchivePath(next);
}

export function generatedParent(state: LiveWizardState) {
	const parent = splitLiveOutputFolder(state.output.basePath, state.name);
	return parent &&
		/^live\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(parent)
		? parent
		: undefined;
}

// Only first-party generated UUIDs go in the cache. A server-rendered page can
// return via Back with its original parent even after a successful creation.
const inMemory = new Set<string>();
export function parentAlreadyUsed(parent: string) {
	if (inMemory.has(parent)) return true;
	try {
		return sessionStorage.getItem(`bitovp.live.parent:${parent}`) !== null;
	} catch {
		return false;
	}
}
export function markParentUsed(parent: string) {
	inMemory.add(parent);
	try {
		sessionStorage.setItem(`bitovp.live.parent:${parent}`, "1");
	} catch {
		/* Fall back to the current tab in memory. */
	}
}

export function outsideArchivePaths(
	state: LiveWizardState,
	plan: LiveChannelPlan,
) {
	const archive = state.archive;
	if (
		!archive ||
		archive.output ||
		archive.pathMode === "auto" ||
		archive.muxing.destination.outputKey !== "origin"
	)
		return;
	const base = state.output.basePath.replace(/\/+$/, "");
	const { path } = archive.muxing.destination;
	if (!base || path === base || path.startsWith(`${base}/`)) return;
	const again = rebaseLivePlanForRun(plan, {
		seq: 2,
		runId: "21abcd12-1234-4567-8000-123456789012",
	}).plan;
	const updated = again.muxings.find(
		(m) => m.key === archive.muxing.key,
	)?.destination;
	if (!updated) return;
	return {
		first: joinOutputName(path, archive.muxing.filename),
		next: joinOutputName(updated.path, archive.muxing.filename),
	};
}
