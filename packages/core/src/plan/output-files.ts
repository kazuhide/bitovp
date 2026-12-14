import {
	type FilenameTokens,
	filenamePartsLanguage,
	type OutputFilenamePattern,
} from "../live/filename-language";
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
export function storageIdentity(
	output: PlanOutput,
	outputs?: readonly PlanOutput[],
): string {
	// These services have globally unique bucket names, independent of login.
	if (output.kind === "S3" || output.kind === "S3_ROLE_BASED")
		return JSON.stringify(["S3", output.bucket]);
	if (output.kind === "GCS" || output.kind === "GCS_SERVICE_ACCOUNT")
		return JSON.stringify(["GCS", output.bucket]);
	if (output.kind === "AZURE") {
		// The account owns the container. Two credentials for that account
		// address the same objects, and a partial pin still binds every use
		// of the same credential in a legacy plan.
		const pinned = outputs?.find(
			(candidate) =>
				candidate.kind === "AZURE" &&
				candidate.credentialId === output.credentialId &&
				candidate.container === output.container &&
				candidate.expectedAccountName,
		);
		const account =
			pinned?.kind === "AZURE"
				? pinned.expectedAccountName
				: output.expectedAccountName;
		return JSON.stringify([
			"AZURE",
			account ?? output.credentialId,
			output.container,
		]);
	}
	// Other account or host identities resolve from their vault reference.
	return JSON.stringify([
		output.kind,
		output.credentialId,
		"bucket" in output ? output.bucket : "",
	]);
}

/** Use physical names where two different credentials may reach one object.
 * A watch rule has resolved accounts before they are pinned on the plan. */
export function outputsMayShareStorage(
	left: PlanOutput,
	right: PlanOutput,
	azureAccounts?: ReadonlyMap<string, string>,
): boolean {
	if (left.kind === "AZURE" && right.kind === "AZURE") {
		const a = left.expectedAccountName ?? azureAccounts?.get(left.credentialId);
		const b =
			right.expectedAccountName ?? azureAccounts?.get(right.credentialId);
		return (
			left.container === right.container &&
			(left.credentialId === right.credentialId || !a || !b || a === b)
		);
	}
	// A generic endpoint can alias a native bucket. Its host is held in the vault.
	if (
		(left.kind === "GENERIC_S3" || right.kind === "GENERIC_S3") &&
		"bucket" in left &&
		"bucket" in right
	)
		return left.bucket === right.bucket;
	return storageIdentity(left) === storageIdentity(right);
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
				resolvedStorageKeys?.get(output.key) ??
				storageIdentity(output, plan.outputs),
		),
	);
}

type StoragePathPolicy = "LITERAL" | "SFTP" | "TRANSLATE_TO_CANONICAL";

function storagePathParts<T extends { value: string }>(
	parts: readonly T[],
	policy: StoragePathPolicy,
): readonly T[] {
	if (policy === "LITERAL") return parts;
	// The NetStorage policy collapses repeated slashes, leaving one at each edge.
	if (policy === "TRANSLATE_TO_CANONICAL")
		return parts.filter(
			(part, index) =>
				part.value !== "" || index === 0 || index === parts.length - 1,
		);
	// SFTP uses a rooted path. Parent components cannot go above the root.
	const normalized: T[] = [];
	for (const part of parts) {
		if (part.value === "..") normalized.pop();
		else if (part.value && part.value !== ".") normalized.push(part);
	}
	const last = parts.at(-1);
	if (normalized.length && last?.value === "") normalized.push(last);
	return normalized;
}

function storageObjectPath(path: string, policy: StoragePathPolicy): string {
	if (policy === "LITERAL") return path;
	const parts = path.split("/").map((value) => ({ value }));
	return storagePathParts(parts, policy)
		.map(({ value }) => value)
		.join("/");
}

type OutputObjectTarget = { storage: string; policy: StoragePathPolicy };

function outputObjectTargets(plan: OutputPlan, outputKey: string) {
	return outputStorageTargets(plan, outputKey).flatMap<OutputObjectTarget>(
		(output) => {
			const storage = storageIdentity(output, plan.outputs);
			if (output.kind !== "AKAMAI_NETSTORAGE")
				return [
					{ storage, policy: output.kind === "SFTP" ? "SFTP" : "LITERAL" },
				];
			// The plan does not record the CP-code policy. Compare each possible
			// path under the same policy for all writers to this storage.
			return [
				{
					storage: JSON.stringify([storage, "TRANSLATE_TO_CANONICAL"]),
					policy: "TRANSLATE_TO_CANONICAL",
				},
				{
					storage: JSON.stringify([storage, "DO_NOT_CHECK_PATHS"]),
					policy: "LITERAL",
				},
			];
		},
	);
}

// Azure accepts a leading root separator on output directories. Keep all
// other empty components. Use the same spelling for fixed keys and templates.
function azureBlobDirectory(folder: string) {
	return folder.replace(/^\//u, "");
}

export function literalOutputPath(
	directory: string,
	filename: string,
	azure = false,
): string {
	const folder = azure ? azureBlobDirectory(directory) : directory;
	const separator = folder && !folder.endsWith("/") ? "/" : "";
	return `${folder}${separator}${filename}`;
}

function outputParts(
	folder: string,
	filename: string,
	tokens: FilenameTokens,
	perTitleDirectoryTokens = false,
) {
	const folderParts = folder ? folder.replace(/\/$/u, "").split("/") : [];
	return [
		...folderParts.map((value) => ({
			value,
			perTitleDirectoryTokens,
			policyTokens: false,
			randomTokens: false,
		})),
		...filename.split("/").map((value) => ({ value, ...tokens })),
	];
}

/** Azure blob keys preserve empty path components. Only template folders
 * expand Per-Title fields, even when a literal watch prefix resembles one. */
export function azureBlobPattern(
	folder: string,
	filename: string,
	tokens: FilenameTokens,
	perTitleTemplate?: string,
): OutputFilenamePattern {
	const parts = outputParts(
		azureBlobDirectory(folder),
		filename,
		tokens,
		perTitleTemplate !== undefined,
	);
	return { parts, language: filenamePartsLanguage(parts), perTitleTemplate };
}

/** A writer's naming policy expands anywhere in the filename, including subfolders. */
export function outputStorageFilenameLanguages(
	plan: OutputPlan,
	destination: Destination,
	filename: string,
	tokens: FilenameTokens,
) {
	const parts = outputParts(destination.path, filename, tokens);
	return new Map(
		outputObjectTargets(plan, destination.outputKey).map(
			({ storage, policy }) => [
				storage,
				filenamePartsLanguage(storagePathParts(parts, policy)),
			],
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
		({ storage, policy }) => ({
			storage,
			normalize: (path: string) => storageObjectPath(path, policy),
			master: storageObjectUrl(
				playlistStorageRoot,
				storageObjectPath(literal, policy),
			),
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

/** Keep the provider with the physical file. One muxing can write both
 * Azure and unrelated destinations through the same delivery mirror list. */
export function outputFileTargets(
	plan: OutputPlan,
	file: OutputFile,
	resolvedStorageKeys?: ReadonlyMap<string, string>,
) {
	const path = outputFilePath(file.destination.path, file.filename);
	const targets = new Map<string, PlanOutput["kind"]>();
	for (const output of outputStorageTargets(plan, file.destination.outputKey)) {
		const storage =
			resolvedStorageKeys?.get(output.key) ??
			storageIdentity(output, plan.outputs);
		targets.set(JSON.stringify({ storage, path }), output.kind);
	}
	return targets;
}

/** One writer may reach a physical file through several output aliases. */
export function outputFileKeys(
	plan: OutputPlan,
	file: OutputFile,
	resolvedStorageKeys?: ReadonlyMap<string, string>,
): Set<string> {
	return new Set(outputFileTargets(plan, file, resolvedStorageKeys).keys());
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
