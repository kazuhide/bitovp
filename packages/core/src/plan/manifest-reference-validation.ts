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
	outputObjectPaths,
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

/** Resolve actual child object keys relative to the master exactly once. */
export function hlsPlaylistObjectResolver(
	folder: string,
	manifestName: string,
) {
	const separator = folder && !folder.endsWith("/") ? "/" : "";
	const master = storageObjectUrl(
		playlistStorageRoot,
		`${folder}${separator}${manifestName}`,
	);
	return (uri: string) => referencedObjectKey(uri, master, playlistStorageRoot);
}

function literalDestinationObject(folder: string, filename: string) {
	try {
		return hlsPlaylistObjectResolver(folder, filename)("");
	} catch {
		return undefined;
	}
}

/** Bind a literal writer or a child URI to its resolved physical storage keys. */
export function playlistWriterStorageKeys(
	plan: OutputPlan,
	{ destination, filename, masterFilename }: PlaylistWriter,
): string[] {
	let object: string | undefined;
	try {
		const resolve = hlsPlaylistObjectResolver(
			destination.path,
			masterFilename ?? filename,
		);
		object = resolve(masterFilename === undefined ? "" : filename);
	} catch {
		return [];
	}
	if (object === undefined) return [];
	return Array.from(
		outputObjectPaths(plan, destination.outputKey, object),
		([storage, path]) => JSON.stringify([storage, path]),
	);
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
		outputKey: string,
		directory: string,
		filename?: string,
	) => {
		for (const [storage, path] of outputObjectPaths(
			plan,
			outputKey,
			directory,
		)) {
			const key = address(storage, filename);
			const paths = directories.get(key) ?? new Set<string>();
			paths.add(path);
			directories.set(key, paths);
		}
	};
	const reserveObject = (outputKey: string, object: string | undefined) => {
		if (object === undefined) return;
		const boundary = object.lastIndexOf("/") + 1;
		reserveDirectory(
			outputKey,
			object.slice(0, boundary),
			object.slice(boundary),
		);
	};
	for (const { destination, filename } of staticManifestOutputFiles(plan)) {
		reserveObject(
			destination.outputKey,
			literalDestinationObject(destination.path, filename),
		);
	}
	for (const manifest of plan.manifests) {
		if (manifest.kind !== "HLS" || manifest.generationMode === "DEFAULT")
			continue;
		const { outputKey, path } = manifest.destination;
		let resolve: ReturnType<typeof hlsPlaylistObjectResolver>;
		try {
			resolve = hlsPlaylistObjectResolver(path, manifest.manifestName);
		} catch {
			continue; // Manifest path validity is checked by the playlist validator.
		}
		for (const uri of hlsStaticChildUris(plan, manifest))
			reserveObject(outputKey, resolve(uri));
		const directory = resolve(".");
		if (
			directory !== undefined &&
			hlsPerTitleMuxings(plan, manifest).length > 0
		)
			reserveDirectory(outputKey, directory);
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
		const { outputKey } = drm.destination;
		const filename = drm.keyFileUri;
		const rendition = perTitleMuxings.get(drm.muxingKey);
		const folder = resolveFixedPerTitleDirectory(
			drm.destination.path,
			closedFixedPerTitleResult(plan, rendition),
		);
		const object = literalDestinationObject(folder, filename);
		if (object === undefined) return [];
		const directory = object.slice(0, -filename.length);
		const template = rendition
			? outputFilenamePattern(directory, filename, {
					...literalTokens,
					perTitleDirectoryTokens: true,
				})
			: undefined;
		// The filename matcher collapses empty components. Bucket object keys
		// retain them, and a Per-Title directory token cannot introduce a slash.
		const overlaps = (path: string, candidates: Set<string> | undefined) => {
			if (!candidates) return false;
			if (!template || template.language?.literal !== undefined)
				return candidates.has(path);
			const layout = path.replace(/[^/]+/g, "x");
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
		const generatedName = isHlsPerTitleVariantFilename(filename);
		const conflicts = [...outputObjectPaths(plan, outputKey, directory)].some(
			([storage, path]) =>
				overlaps(path, directories.get(address(storage, filename))) ||
				(generatedName && overlaps(path, directories.get(address(storage)))),
		);
		return conflicts
			? [
					{
						code: "PLAN_AES_KEY_FILE_COLLISION",
						level: "error",
						path,
						message: `Manifest generation can replace the AES key file "${object}" for DRM "${drm.key}". Use a distinct key filename or folder.`,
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
		const { outputKey, path: folder } = manifest.destination;
		let resolve: ReturnType<typeof hlsPlaylistObjectResolver>;
		try {
			resolve = hlsPlaylistObjectResolver(folder, manifest.manifestName);
		} catch {
			issues.push({
				code: "PLAN_MANIFEST_DETAIL_INVALID",
				level: "error",
				path,
				message: "The HLS manifest path cannot be used as a storage object key",
			});
			continue;
		}
		const objects = new Set(hlsStaticChildUris(plan, manifest).map(resolve));
		for (const object of objects) {
			if (object === undefined) continue;
			const otherMasters = new Set<string>();
			for (const [storage, objectPath] of outputObjectPaths(
				plan,
				outputKey,
				object,
			)) {
				const address = JSON.stringify([storage, objectPath]);
				const previous = claimed.get(address);
				if (previous === undefined) claimed.set(address, manifest.key);
				else if (previous !== manifest.key) otherMasters.add(previous);
			}
			if (otherMasters.size > 0)
				issues.push({
					code: "PLAN_HLS_MEDIA_URI_COLLISION",
					level: "error",
					path,
					message: `HLS manifests "${manifest.key}" and ${[...otherMasters].map((key) => JSON.stringify(key)).join(", ")} can both write child playlist "${object}" to the same storage. Use distinct child URIs or manifest destinations.`,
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
