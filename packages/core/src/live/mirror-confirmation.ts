import {
	canonicalJson,
	synchronousSha256,
} from "../creation-submission-digest";
import { liveMirrorAccess } from "./mirror-access";
import type { LiveChannelPlan } from "./schema";

export type LiveMirrorAction =
	| { action: "create"; presetId?: string; presetRevision?: number }
	| { action: "save" }
	| { action: "replace"; presetId: string; expectedUpdatedAt: string };

/** An explicit acknowledgement of this exact normalized plan and effective
 * writes. Authentication and organization scoping always come from the server. */
export function liveMirrorConfirmation(
	plan: LiveChannelPlan,
	actor: readonly [string, string],
	source: LiveMirrorAction,
	writes = liveMirrorAccess(plan).writes,
) {
	const binding = canonicalJson([
		"live-mirror-v4",
		actor,
		source,
		plan,
		writes,
	]);
	return synchronousSha256(binding);
}

/** Keep the original request/receipt digest. A pre-v4 server sees neither a
 * top-level plan nor an editable preset, so it cannot accidentally dispatch. */
export function confirmedLiveRequest(request: unknown, confirmation?: string) {
	return confirmation
		? { mode: "confirmPublicLiveMirrors", confirmation, request }
		: request;
}
