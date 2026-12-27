import { outputKindHasAcl } from "@bitovp/core";
import type { LiveWizardState } from "./build-live-plan";

export function liveBasePath(state: LiveWizardState) {
	const raw = state.output.basePath;
	return raw.endsWith("/") ? raw.slice(0, -1) : raw;
}

export function automaticArchivePath(state: LiveWizardState) {
	const base = liveBasePath(state);
	return base ? `${base}/archive` : "archive";
}

// Only a wizard-generated archive follows the primary prefix. Imports and
// manually selected destinations are always preserved, even at the same path.
export function syncArchivePath<T extends LiveWizardState>(state: T): T {
	const archive = state.archive;
	if (
		archive?.pathMode !== "auto" ||
		archive.output ||
		archive.muxing.destination.outputKey !== "origin"
	)
		return state;
	const path = automaticArchivePath(state);
	const { muxing } = archive;
	if (muxing.destination.path === path) return state;
	return {
		...state,
		archive: {
			...archive,
			muxing: { ...muxing, destination: { ...muxing.destination, path } },
		},
	};
}

export function liveMirrorEntries(state: LiveWizardState) {
	return [
		...(state.mirror
			? [{ key: state.mirrorKey ?? "mirror-1", output: state.mirror }]
			: []),
		...(state.additionalMirrors ?? []),
	];
}

export function liveOutputEntries(state: LiveWizardState) {
	return [
		{ key: "origin", output: state.output },
		...liveMirrorEntries(state),
		...(state.archive?.output
			? [
					{
						key: state.archive.muxing.destination.outputKey,
						output: state.archive.output,
					},
				]
			: []),
	];
}

/** A recording can target the origin, a mirror, or independent storage.
 * Only resolve the preset default on its own destination. */
export function liveArchiveDestination(
	state: LiveWizardState,
	archive: NonNullable<LiveWizardState["archive"]>,
) {
	const { destination } = archive.muxing;
	return archive.privateOnS3
		? privateS3Destination(state, destination)
		: destination;
}

export function privateS3Destination(
	state: LiveWizardState,
	destination: NonNullable<LiveWizardState["manifests"]["hls"]["destination"]>,
) {
	if (destination.acl) return destination;
	const output = liveOutputEntries(state).find(
		(entry) => entry.key === destination.outputKey,
	)?.output;
	return output?.kind === "S3" && output.credentialId
		? { ...destination, acl: "PRIVATE" as const }
		: destination;
}

export function liveOutputHasAcl(
	outputs: ReturnType<typeof liveOutputEntries>,
	key: string,
): boolean {
	const output = outputs.find((entry) => entry.key === key)?.output;
	return output !== undefined && outputKindHasAcl(output.kind);
}

export function clearUnsupportedLiveDrmAcls<T extends LiveWizardState>(
	state: T,
): T {
	if (!state.drm?.length) return state;
	const outputs = liveOutputEntries(state);
	let changed = false;
	const drm = state.drm.map((row) => {
		if (
			row.destination.acl === undefined ||
			liveOutputHasAcl(outputs, row.destination.outputKey)
		)
			return row;
		changed = true;
		const { acl: _acl, ...destination } = row.destination;
		return { ...row, destination };
	});
	return changed ? { ...state, drm } : state;
}

export function liveOutputOptionLabel(
	entry: ReturnType<typeof liveOutputEntries>[number],
	fallback: string,
) {
	return entry.output.name ? `${entry.output.name} (${entry.key})` : fallback;
}

export function liveOutputReferenced(state: LiveWizardState, key: string) {
	return (
		state.archive?.muxing.destination.outputKey === key ||
		state.drm?.some((row) => row.destination.outputKey === key) ||
		state.dvbSubtitles?.some((track) => track.destination?.outputKey === key) ||
		[
			state.manifests.hls,
			state.manifests.dash,
			...(state.manifests.additionalHls ?? []),
			...(state.manifests.additionalDash ?? []),
		].some((manifest) => manifest.destination?.outputKey === key)
	);
}

export function inResourceOrder<T extends { key: string }>(
	items: T[],
	order?: string[],
): T[] {
	if (!order) return items;
	const byKey = new Map(items.map((item) => [item.key, item]));
	const keys = new Set(order);
	return [...keys]
		.flatMap((key) => {
			const item = byKey.get(key);
			return item ? [item] : [];
		})
		.concat(items.filter((item) => !keys.has(item.key)));
}
