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
	// A NetStorage CP code can translate repeated slashes to canonical paths.
	// The output has no CP-code policy, so reserve the possible shared path.
	if (output.kind === "AKAMAI_NETSTORAGE") return path.replace(/\/{2,}/g, "/");
	if (output.kind !== "SFTP") return path;
	// The resolved object path is relative to the storage root. Clamp any
	// remaining parent components there and retain trailing separators.
	const normalized = outputFilePath("", path).replace(/^(?:\.\.(?:\/|$))+/, "");
	return normalized && path.endsWith("/") ? `${normalized}/` : normalized;
}

/** Path comparison rules for each physical output and its delivery mirrors. */
function outputObjectPathNormalizers(
	plan: OutputPlan,
	outputKey: string,
): Map<string, (path: string) => string> {
	return new Map(
		outputStorageTargets(plan, outputKey).map((output) => [
			storageIdentity(output),
			(path: string) => storageObjectPath(output, path),
		]),
	);
}

/** Compare an already resolved object or directory on each storage target. */
export function outputObjectPaths(
	plan: OutputPlan,
	outputKey: string,
	path: string,
): Map<string, string> {
	return new Map(
		Array.from(
			outputObjectPathNormalizers(plan, outputKey),
			([storage, normalize]) => [storage, normalize(path)],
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
	const folder = destination.path;
	const separator = folder && !folder.endsWith("/") ? "/" : "";
	const literal = `${folder}${separator}${manifestFilename}`;
	// Validate the authored string even if normalization drops a component.
	encodeURIComponent(literal);
	const targets = Array.from(
		outputObjectPathNormalizers(plan, destination.outputKey),
		([storage, normalize]) => ({
			storage,
			normalize,
			master: storageObjectUrl(playlistStorageRoot, normalize(literal)),
		}),
	);
	return (uri) => {
		const paths = new Map<string, string>();
		for (const { storage, normalize, master } of targets) {
			const object = referencedObjectKey(uri, master, playlistStorageRoot);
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

/** Existing flat names beside this master, including writes through mirrors. */
export function outputFileNamesAtDestination(
	plan: OutputPlan,
	destination: Destination,
	files: OutputFile[],
): Set<string> {
	const target = addresses(plan, { destination, filename: "" });
	const names = new Set<string>();
	for (const file of files)
		for (const address of addresses(plan, file))
			for (const directory of target) {
				if (directory.storage !== address.storage) continue;
				const prefix = directory.path ? `${directory.path}/` : "";
				if (!address.path.startsWith(prefix)) continue;
				const name = address.path.slice(prefix.length);
				if (name && !name.includes("/")) names.add(name);
			}
	return names;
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
