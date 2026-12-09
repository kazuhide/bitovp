import type { CredentialSummaryWire } from "@bitovp/core";
import { liveOutputKindForProvider } from "@/app/vod/new/stream-model";
import type { LiveWizardState } from "./build-live-plan";
import { liveMirrorEntries } from "./live-output-model";

export const liveStorageKind = (kind: string | null) =>
	kind !== null &&
	["S3", "GENERIC_S3", "GCS", "GCS_SERVICE_ACCOUNT", "AZURE"].includes(kind);

type MirrorProblemKey =
	| "liveMirror.unsupported"
	| "liveMirror.sameDestination"
	| "liveMirror.unavailable";

/** Static form restrictions can be checked on import. Preview also checks the current credentials. */
export function findLiveMirrorProblem(
	state: LiveWizardState,
	credentials?: Pick<CredentialSummaryWire, "id" | "provider">[],
): { messageKey: MirrorProblemKey; fields: string[] } | null {
	const seen = [state.output];
	for (const [index, { output: mirror }] of liveMirrorEntries(
		state,
	).entries()) {
		const fields = [`deliveryMirrors[${index}].outputKey`];
		if (!liveStorageKind(mirror.kind))
			return { messageKey: "liveMirror.unsupported", fields };
		if (
			credentials &&
			!credentials.some(
				(c) =>
					c.id === mirror.credentialId &&
					liveOutputKindForProvider(c.provider) === mirror.kind,
			)
		)
			return { messageKey: "liveMirror.unavailable", fields };
		// Both empty buckets are still equal; never interpret missing values as
		// proof of independent storage. Schema validation also refuses empties.
		const normalized = (value: unknown) =>
			typeof value === "string" ? value.trim() : "";
		if (
			seen.some(
				(output) =>
					mirror.kind === output.kind &&
					normalized(mirror.credentialId) === normalized(output.credentialId) &&
					normalized(mirror.bucket) === normalized(output.bucket),
			)
		)
			return { messageKey: "liveMirror.sameDestination", fields };
		seen.push(mirror);
	}
	return null;
}

export function liveMirrorProblem(
	state: LiveWizardState,
	credentials?: Pick<CredentialSummaryWire, "id" | "provider">[],
): MirrorProblemKey | null {
	return findLiveMirrorProblem(state, credentials)?.messageKey ?? null;
}
