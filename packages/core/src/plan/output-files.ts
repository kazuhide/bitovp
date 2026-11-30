import {
	referencedObjectKey,
	storageObjectUrl,
} from "../verify/object-reference";
import { physicalMuxingKind } from "./muxing-streams";
import type {
	EncodingPlan,
	PlanDrm,
	PlanManifest,
	PlanMuxing,
	PlanOutput,
} from "./schema";

type OutputPlan = Pick<EncodingPlan, "outputs" | "deliveryMirrors">;
type Destination = { outputKey: string; path: string };
export type OutputFile = { destination: Destination; filename: string };
type PlannedOutputFile = OutputFile & { owner: string; path: string };

/** Output keys and names are aliases, not separate storage namespaces. */
function storageIdentity(output: PlanOutput): string {
	// These services have globally unique bucket names, independent of login.
	if (output.kind === "S3" || output.kind === "S3_ROLE_BASED")
		return JSON.stringify(["S3", output.bucket]);
	if (output.kind === "GCS" || output.kind === "GCS_SERVICE_ACCOUNT")
		return JSON.stringify(["GCS", output.bucket]);
	// Other account or host identities resolve from their vault reference.
	return JSON.stringify([
		output.kind,
		output.credentialId,
		"bucket" in output
			? output.bucket
			: "container" in output
				? output.container
				: "",
	]);
}

export function outputFilePath(base: string, filename: string): string {
	const parts: string[] = [];
	for (const part of `${base}/${filename}`.split("/")) {
		if (part === ".." && parts.length && parts.at(-1) !== "..") parts.pop();
		else if (part && part !== ".") parts.push(part);
	}
	return parts.join("/");
}

function outputStorageTargets(plan: OutputPlan, outputKey: string) {
	const keys = new Set([
		outputKey,
		...(plan.deliveryMirrors ?? []).map((mirror) => mirror.outputKey),
	]);
	return plan.outputs.filter((output) => keys.has(output.key));
}

/** Physical storage targets written by a primary destination and its mirrors. */
export function outputStorageKeys(
	plan: OutputPlan,
	outputKey: string,
	resolvedStorageKeys?: ReadonlyMap<string, string>,
): Set<string> {
	return new Set(
		outputStorageTargets(plan, outputKey).map(
			(output) =>
				resolvedStorageKeys?.get(output.key) ?? storageIdentity(output),
		),
	);
}

function storageObjectPath(output: PlanOutput, path: string): string {
	// NetStorage's TRANSLATE_TO_CANONICAL policy collapses repeated slashes.
	if (output.kind === "AKAMAI_NETSTORAGE") return path.replace(/\/{2,}/g, "/");
	if (output.kind !== "SFTP") return path;
	// The resolved object path is relative to the storage root. Clamp any
	// remaining parent components there and retain trailing separators.
	const normalized = outputFilePath("", path).replace(/^(?:\.\.(?:\/|$))+/, "");
	return normalized && path.endsWith("/") ? `${normalized}/` : normalized;
}

function outputObjectTargets(plan: OutputPlan, outputKey: string) {
	return outputStorageTargets(plan, outputKey).flatMap((output) => {
		const storage = storageIdentity(output);
		const normalize = (path: string) => storageObjectPath(output, path);
		if (output.kind !== "AKAMAI_NETSTORAGE") return [{ storage, normalize }];
		// The plan does not record the CP-code policy. Compare each possible
		// path under the same policy for all writers to this storage.
		return [
			{
				storage: JSON.stringify([storage, "TRANSLATE_TO_CANONICAL"]),
				normalize,
			},
			{
				storage: JSON.stringify([storage, "DO_NOT_CHECK_PATHS"]),
				normalize: (path: string) => path,
			},
		];
	});
}

function literalOutputPath(folder: string, filename: string): string {
	const separator = folder && !folder.endsWith("/") ? "/" : "";
	return `${folder}${separator}${filename}`;
}

/** Physical object names for output writers whose filenames are not child URIs. */
export function outputLiteralStoragePaths(
	plan: OutputPlan,
	destination: Destination,
	filename: string,
): Map<string, string> {
	const literal = literalOutputPath(destination.path, filename);
	return new Map(
		outputObjectTargets(plan, destination.outputKey).map(
			({ storage, normalize }) => [storage, normalize(literal)],
		),
	);
}

const playlistStorageRoot = new URL("https://objects.invalid/");

/** Normalize each literal master before resolving child URIs for its target. */
export function hlsPlaylistStorageResolver(
	plan: OutputPlan,
	destination: Destination,
	manifestFilename: string,
): (uri: string) => Map<string, string> {
	const literal = literalOutputPath(destination.path, manifestFilename);
	// Validate the authored string even if normalization drops a component.
	encodeURIComponent(literal);
	const targets = outputObjectTargets(plan, destination.outputKey).map(
		({ storage, normalize }) => ({
			storage,
			normalize,
			master: storageObjectUrl(playlistStorageRoot, normalize(literal)),
		}),
	);
	return (uri) => {
		const paths = new Map<string, string>();
		// Compare literal writer addresses when a child contains malformed URL
		// escapes. Runtime manifest verification still requires a decodable URI.
		// Keep search and fragment delimiters for URL parsing. Removing them
		// here would turn an interior space in the pathname into trimmed input.
		const literalUri = uri.includes("%")
			? uri.replaceAll("%", "%25")
			: undefined;
		for (const { storage, normalize, master } of targets) {
			const object =
				referencedObjectKey(uri, master, playlistStorageRoot) ??
				(literalUri === undefined
					? undefined
					: referencedObjectKey(literalUri, master, playlistStorageRoot));
			if (object !== undefined) paths.set(storage, normalize(object));
		}
		return paths;
	};
}

function addresses(
	plan: OutputPlan,
	file: OutputFile,
	resolvedStorageKeys?: ReadonlyMap<string, string>,
) {
	return [
		...outputStorageKeys(plan, file.destination.outputKey, resolvedStorageKeys),
	].map((storage) => ({
		storage,
		path: outputFilePath(file.destination.path, file.filename),
	}));
}

/** One writer may reach a physical file through several output aliases. */
export function outputFileKeys(
	plan: OutputPlan,
	file: OutputFile,
	resolvedStorageKeys?: ReadonlyMap<string, string>,
): Set<string> {
	return new Set(
		addresses(plan, file, resolvedStorageKeys).map((address) =>
			JSON.stringify(address),
		),
	);
}

/** Select the naming policy sent for a muxing that writes segments. */
export function muxingSegmentNaming(muxing: PlanMuxing): string | undefined {
	if (physicalMuxingKind(muxing) === "PROGRESSIVE_WEBM") return undefined;
	if ("segmentNamingTemplate" in muxing && muxing.segmentNamingTemplate)
		return muxing.segmentNamingTemplate;
	return "segmentNaming" in muxing ? muxing.segmentNaming : undefined;
}

/** Dynamic segment names are provider-resolved; reserve only known files. */
function staticNames(muxing: PlanMuxing): string[] {
	const names: string[] = [];
	if (muxing.kind === "WEBM" && muxing.progressive)
		return [muxing.filename ?? "output.webm"];
	if ("filename" in muxing && muxing.filename) names.push(muxing.filename);
	const literal = (value: string) => {
		if (!/[%{}]/.test(value)) names.push(value);
	};
	if ("initSegmentName" in muxing)
		literal(
			"initSegmentNameTemplate" in muxing && muxing.initSegmentNameTemplate
				? muxing.initSegmentNameTemplate
				: muxing.initSegmentName,
		);
	const segmentNaming = muxingSegmentNaming(muxing);
	if (segmentNaming !== undefined) literal(segmentNaming);
	return [...new Set(names)];
}

export function staticManifestOutputFiles(plan: {
	manifests: PlanManifest[];
}): PlannedOutputFile[] {
	return plan.manifests.flatMap((manifest, index) => {
		const names =
			manifest.kind === "SMOOTH"
				? [manifest.serverManifestName, manifest.clientManifestName]
				: [manifest.manifestName];
		return names.map((filename) => ({
			destination: manifest.destination,
			filename,
			owner: `master:${manifest.key}:${filename}`,
			path: `manifests[${index}]`,
		}));
	});
}

export function staticMuxingOutputFiles(plan: {
	muxings: PlanMuxing[];
	drm?: PlanDrm[];
	qc?: { only?: boolean };
}): PlannedOutputFile[] {
	if (plan.qc?.only) return [];
	return plan.muxings.flatMap((muxing, index) => {
		const destinations = [
			...(muxing.destination
				? [
						{
							destination: muxing.destination,
							owner: `muxing:${muxing.key}`,
							path: `muxings[${index}].destination`,
						},
					]
				: []),
			...(plan.drm ?? []).flatMap((drm, drmIndex) =>
				drm.muxingKey === muxing.key
					? [
							{
								destination: drm.destination,
								owner: `drm:${drm.key}`,
								path: `drm[${drmIndex}].destination`,
							},
						]
					: [],
			),
		];
		return destinations.flatMap((destination) =>
			staticNames(muxing).map((filename) => ({ ...destination, filename })),
		);
	});
}
