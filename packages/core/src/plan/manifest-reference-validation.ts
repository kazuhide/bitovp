import {
	outputFilenamePattern,
	outputFilenamePatternsOverlap,
} from "../live/filename-language";
import {
	referencedObjectKey,
	storageObjectUrl,
} from "../verify/object-reference";
import { hlsPerTitleMuxings, isHlsPerTitleVariantFilename } from "./hls-legs";
import { hlsStaticChildUris } from "./hls-media-defaults";
import {
	outputFileKeys,
	outputObjectPathNormalizers,
	staticManifestOutputFiles,
} from "./output-files";
import {
	closedFixedPerTitleResult,
	isPerTitleRendition,
	resolveFixedPerTitleDirectory,
} from "./per-title-results";
import type { EncodingPlan } from "./schema";
import type { PlanIssue } from "./validate";

type OutputPlan = Parameters<typeof outputFileKeys>[0];
type Destination = { outputKey: string; path: string };
export type PlaylistWriter = {
	destination: Destination;
	filename: string;
	/** When set, filename is a child URI relative to this HLS master. */
	masterFilename?: string;
	owner: string;
	path: string;
};

const playlistStorageRoot = new URL("https://objects.invalid/");

function destinationFile(path: string, filename: string): string {
	const separator = path && !path.endsWith("/") ? "/" : "";
	return `${path}${separator}${filename}`;
}

function playlistObjectResolver(object: string) {
	const master = storageObjectUrl(playlistStorageRoot, object);
	return (uri: string) => referencedObjectKey(uri, master, playlistStorageRoot);
}

/** Resolve actual child object keys relative to the master exactly once. */
export function hlsPlaylistObjectResolver(
	folder: string,
	manifestName: string,
) {
	return playlistObjectResolver(destinationFile(folder, manifestName));
}

/** Normalize each literal master before resolving child URIs for its target. */
export function hlsPlaylistStorageResolver(
	plan: OutputPlan,
	destination: Destination,
	manifestFilename: string,
): (uri: string) => Map<string, string> {
	const literal = destinationFile(destination.path, manifestFilename);
	// Validate the authored string even if normalization drops a component.
	encodeURIComponent(literal);
	const targets = Array.from(
		outputObjectPathNormalizers(plan, destination.outputKey),
		([storage, normalize]) => ({
			storage,
			normalize,
			resolve: playlistObjectResolver(normalize(literal)),
		}),
	);
	return (uri) => {
		const paths = new Map<string, string>();
		for (const { storage, normalize, resolve } of targets) {
			const object = resolve(uri);
			if (object !== undefined) paths.set(storage, normalize(object));
		}
		return paths;
	};
}

function literalDestinationObjects(
	plan: OutputPlan,
	destination: Destination,
	filename: string,
): Map<string, string> {
	try {
		return hlsPlaylistStorageResolver(plan, destination, filename)("");
	} catch {
		return new Map();
	}
}

/** Bind a literal writer or a child URI to its resolved physical storage keys. */
export function playlistWriterStorageKeys(
	plan: OutputPlan,
	{ destination, filename, masterFilename }: PlaylistWriter,
): string[] {
	try {
		const resolve = hlsPlaylistStorageResolver(
			plan,
			destination,
			masterFilename ?? filename,
		);
		return Array.from(
			resolve(masterFilename === undefined ? "" : filename),
			([storage, path]) => JSON.stringify([storage, path]),
		);
	} catch {
		return [];
	}
}

/** Manifest generation must leave each externally provisioned AES key object intact. */
export function validateAesKeyManifestStorage(plan: EncodingPlan): PlanIssue[] {
	if (plan.qc?.only || !plan.manifests.length) return [];
	const keys = plan.drm.flatMap((drm, index) =>
		drm.kind === "AES" ? [{ drm, path: `drm[${index}].keyFileUri` }] : [],
	);
	if (!keys.length) return [];
	const directories = new Map<string, Set<string>>();
	// Only generated Per-Title variants reserve a set of filenames in a directory.
	const address = (storage: string, filename?: string) =>
		JSON.stringify([storage, filename]);
	const reserveDirectory = (
		storage: string,
		directory: string,
		filename?: string,
	) => {
		const key = address(storage, filename);
		const paths = directories.get(key) ?? new Set<string>();
		paths.add(directory);
		directories.set(key, paths);
	};
	const reserveObjects = (objects: Map<string, string>) => {
		for (const [storage, object] of objects) {
			const boundary = object.lastIndexOf("/") + 1;
			reserveDirectory(
				storage,
				object.slice(0, boundary),
				object.slice(boundary),
			);
		}
	};
	for (const { destination, filename } of staticManifestOutputFiles(plan))
		reserveObjects(literalDestinationObjects(plan, destination, filename));
	for (const manifest of plan.manifests) {
		if (manifest.kind !== "HLS" || manifest.generationMode === "DEFAULT")
			continue;
		let resolve: ReturnType<typeof hlsPlaylistStorageResolver>;
		try {
			resolve = hlsPlaylistStorageResolver(
				plan,
				manifest.destination,
				manifest.manifestName,
			);
		} catch {
			continue; // Manifest path validity is checked by the playlist validator.
		}
		for (const uri of hlsStaticChildUris(plan, manifest))
			reserveObjects(resolve(uri));
		if (hlsPerTitleMuxings(plan, manifest).length > 0)
			for (const [storage, directory] of resolve("."))
				reserveDirectory(storage, directory);
	}
	const perTitleStreams = new Map(
		plan.renditions
			.filter(isPerTitleRendition)
			.map((rendition) => [rendition.key, rendition]),
	);
	const perTitleMuxings = new Map(
		plan.muxings.map(({ key, streamKey }) => [
			key,
			perTitleStreams.get(streamKey),
		]),
	);
	const literalTokens = { policyTokens: false, randomTokens: false };
	return keys.flatMap(({ drm, path }) => {
		const filename = drm.keyFileUri;
		const rendition = perTitleMuxings.get(drm.muxingKey);
		const folder = resolveFixedPerTitleDirectory(
			drm.destination.path,
			closedFixedPerTitleResult(plan, rendition),
		);
		const keyObjects = literalDestinationObjects(
			plan,
			{ ...drm.destination, path: folder },
			filename,
		);
		const generatedName = isHlsPerTitleVariantFilename(filename);
		const conflict = [...keyObjects].find(([storage, object]) => {
			const directory = object.slice(0, -filename.length);
			const template = rendition
				? outputFilenamePattern(directory, filename, {
						...literalTokens,
						perTitleDirectoryTokens: true,
					})
				: undefined;
			// The filename matcher collapses empty components. Bucket object keys
			// retain them, and a Per-Title directory token cannot introduce a slash.
			const overlaps = (candidates: Set<string> | undefined) => {
				if (!candidates) return false;
				if (!template || template.language?.literal !== undefined)
					return candidates.has(directory);
				const layout = directory.replace(/[^/]+/g, "x");
				return [...candidates].some(
					(candidate) =>
						candidate.replace(/[^/]+/g, "x") === layout &&
						outputFilenamePatternsOverlap(
							template,
							outputFilenamePattern(candidate, filename, literalTokens),
							false,
						),
				);
			};
			return (
				overlaps(directories.get(address(storage, filename))) ||
				(generatedName && overlaps(directories.get(address(storage))))
			);
		});
		return conflict
			? [
					{
						code: "PLAN_AES_KEY_FILE_COLLISION",
						level: "error",
						path,
						message: `Manifest generation can replace the AES key file "${conflict[1]}" for DRM "${drm.key}". Use a distinct key filename or folder.`,
					},
				]
			: [];
	});
}

/** Separate masters submit independent static writes, even for the same muxing. */
export function validateHlsStaticPlaylistStorage(
	plan: EncodingPlan,
): PlanIssue[] {
	const manifests = plan.manifests.flatMap((manifest, index) =>
		manifest.kind === "HLS" && manifest.generationMode !== "DEFAULT"
			? [{ manifest, path: `manifests[${index}]` }]
			: [],
	);
	if (manifests.length < 2) return [];

	const claimed = new Map<string, string>();
	const issues: PlanIssue[] = [];
	for (const { manifest, path } of manifests) {
		let resolve: ReturnType<typeof hlsPlaylistStorageResolver>;
		try {
			resolve = hlsPlaylistStorageResolver(
				plan,
				manifest.destination,
				manifest.manifestName,
			);
		} catch {
			issues.push({
				code: "PLAN_MANIFEST_DETAIL_INVALID",
				level: "error",
				path,
				message: "The HLS manifest path cannot be used as a storage object key",
			});
			continue;
		}
		const seen = new Set<string>();
		for (const uri of hlsStaticChildUris(plan, manifest)) {
			const otherMasters = new Set<string>();
			let conflictingObject: string | undefined;
			for (const [storage, object] of resolve(uri)) {
				const address = JSON.stringify([storage, object]);
				if (seen.has(address)) continue;
				seen.add(address);
				const previous = claimed.get(address);
				if (previous === undefined) claimed.set(address, manifest.key);
				else if (previous !== manifest.key) {
					otherMasters.add(previous);
					conflictingObject ??= object;
				}
			}
			if (otherMasters.size > 0)
				issues.push({
					code: "PLAN_HLS_MEDIA_URI_COLLISION",
					level: "error",
					path,
					message: `HLS manifests "${manifest.key}" and ${[...otherMasters].map((key) => JSON.stringify(key)).join(", ")} can both write child playlist "${conflictingObject}" to the same storage. Use distinct child URIs or manifest destinations.`,
				});
		}
	}
	return issues;
}

/** A relative media URL must resolve on every storage target serving its manifest. */
export function manifestMediaReachable(
	plan: OutputPlan,
	media: Destination | undefined,
	manifest: Destination,
): boolean {
	if (!media) return false;
	const filename = "__media_reference_probe__.bin";
	const actual = new Set(
		outputFileKeys(plan, { destination: media, filename }),
	);
	const served = outputFileKeys(plan, {
		destination: { ...manifest, path: media.path },
		filename,
	});
	return served.size > 0 && [...served].every((key) => actual.has(key));
}

/** Reserve owners before deduplication, across aliases and delivery mirrors. */
export function additionalPlaylistWriterIssues(
	plan: OutputPlan,
	existing: PlaylistWriter[],
	additional: PlaylistWriter[],
): PlanIssue[] {
	const owners = new Map<string, Set<string>>();
	const reserve = (keys: string[], owner: string) => {
		for (const key of keys) {
			const values = owners.get(key) ?? new Set<string>();
			values.add(owner);
			owners.set(key, values);
		}
	};
	for (const writer of existing)
		reserve(playlistWriterStorageKeys(plan, writer), writer.owner);
	const issues: PlanIssue[] = [];
	for (const writer of additional) {
		const keys = playlistWriterStorageKeys(plan, writer);
		const collisions = new Set(
			keys
				.flatMap((key) => [...(owners.get(key) ?? [])])
				.filter((owner) => owner !== writer.owner),
		);
		if (collisions.size)
			issues.push({
				code: "PLAN_MANIFEST_URI_COLLISION",
				level: "error",
				path: writer.path,
				message: `Child playlist "${writer.filename}" can be written by ${writer.owner} and ${[...collisions].join(", ")}. Use distinct playlist filenames or output folders.`,
			});
		reserve(keys, writer.owner);
	}
	return issues;
}
