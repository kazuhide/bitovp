import {
	referencedObjectKey,
	storageObjectUrl,
} from "../verify/object-reference";
import { hlsPerTitleMuxings, isHlsPerTitleVariantFilename } from "./hls-legs";
import { hlsChildEntries, hlsIframeUris } from "./hls-media-defaults";
import { outputStorageKeys } from "./output-files";
import type { EncodingPlan, PlanManifest } from "./schema";
import type { PlanIssue } from "./validate";

type HlsManifest = Extract<PlanManifest, { kind: "HLS" }>;
export type HlsChildWriter = { uri: string; aesDrmKey?: string };

export function aes128DeliveryWriters(plan: EncodingPlan) {
	if (plan.qc?.only) return [];
	const muxingKeys = new Set(
		plan.muxings
			.filter(({ kind }) => kind === "TS" || kind === "PACKED_AUDIO")
			.map(({ key }) => key),
	);
	return plan.drm.filter(
		(drm) =>
			drm.kind === "AES" &&
			drm.method === "AES_128" &&
			muxingKeys.has(drm.muxingKey),
	);
}

/** Keep each authored route until canonical storage-object binding. */
export function hlsChildWriters(
	plan: EncodingPlan,
	manifest: HlsManifest,
	aesWriters = aes128DeliveryWriters(plan),
): HlsChildWriter[] {
	if (manifest.generationMode === "DEFAULT" || !aesWriters.length) return [];
	const aesByMuxing = new Map(
		aesWriters.map(({ muxingKey, key }) => [muxingKey, key]),
	);
	const aesKeys = new Set(aesWriters.map(({ key }) => key));
	const implicitAes = manifest.drmKind === "AES";
	const routes: HlsChildWriter[] = hlsChildEntries(plan, manifest).map(
		({ uri, muxingKey }) => ({
			uri,
			aesDrmKey: implicitAes ? aesByMuxing.get(muxingKey) : undefined,
		}),
	);
	for (const media of manifest.detailed?.additionalMedia ?? []) {
		if (media.type === "CLOSED_CAPTIONS") continue;
		const drmKey =
			media.type === "VIDEO"
				? (media.drmKey ??
					(implicitAes ? aesByMuxing.get(media.muxingKey) : undefined))
				: undefined;
		routes.push({
			uri: media.uri,
			aesDrmKey: drmKey && aesKeys.has(drmKey) ? drmKey : undefined,
		});
	}
	return routes;
}

/**
 * A playlist object can select just one writer. Group by resolved object key
 * without conflating authored URIs in the manifest-topology checks.
 */
export function bindHlsAesChildWriters(
	routes: readonly HlsChildWriter[],
	resolve: (uri: string) => string | undefined,
) {
	const writersByObject = new Map<string, Set<string | undefined>>();
	for (const { uri, aesDrmKey } of routes) {
		const object = resolve(uri);
		if (object === undefined) continue;
		const writers = writersByObject.get(object) ?? new Set();
		writers.add(aesDrmKey);
		writersByObject.set(object, writers);
	}
	const encrypted = new Map<string, string>();
	const ambiguous = new Set<string>();
	for (const [object, writers] of writersByObject) {
		const drmKey = [...writers].find((key) => key !== undefined);
		if (drmKey === undefined) continue;
		if (writers.size > 1) ambiguous.add(object);
		else encrypted.set(object, drmKey);
	}
	return { encrypted, ambiguous };
}

/** Check canonical authored objects and the dynamic Per-Title filename
 * namespace on every physical storage serving each applicable HLS manifest.
 */
export function validateHlsAesPlaylistRoutes(plan: EncodingPlan): PlanIssue[] {
	const aes = aes128DeliveryWriters(plan);
	if (!aes.length) return [];
	const aesMuxings = new Set(aes.map(({ muxingKey }) => muxingKey));
	const reserved = new Map<string, Map<string, boolean>>();
	const namespaces = (outputKey: string, directory: string) =>
		[...outputStorageKeys(plan, outputKey)].map((storage) =>
			JSON.stringify([storage, directory]),
		);
	const reserve = (outputKey: string, object: string, encrypted = false) => {
		const lastSlash = object.lastIndexOf("/") + 1;
		if (!isHlsPerTitleVariantFilename(object.slice(lastSlash))) return;
		for (const namespace of namespaces(outputKey, object.slice(0, lastSlash))) {
			const objects = reserved.get(namespace) ?? new Map();
			objects.set(object, encrypted || objects.get(object) === true);
			reserved.set(namespace, objects);
		}
	};
	const generators: {
		manifestKey: string;
		outputKey: string;
		directory: string;
		path: string;
		encrypted: boolean;
		ambiguous: Set<string>;
	}[] = [];
	const issues: PlanIssue[] = [];
	const root = new URL("https://objects.invalid/");
	const collision = (path: string, message: string) =>
		issues.push({
			code: "PLAN_HLS_MEDIA_URI_COLLISION",
			level: "error",
			path,
			message,
		});
	for (const [index, manifest] of plan.manifests.entries()) {
		if (manifest.kind !== "HLS") continue;
		const path = `manifests[${index}]`;
		const { outputKey, path: folder } = manifest.destination;
		try {
			const separator = folder && !folder.endsWith("/") ? "/" : "";
			const master = storageObjectUrl(
				root,
				`${folder}${separator}${manifest.manifestName}`,
			);
			const resolve = (uri: string) => referencedObjectKey(uri, master, root);
			const masterObject = resolve("");
			if (masterObject !== undefined) reserve(outputKey, masterObject);
			if (manifest.generationMode === "DEFAULT") continue;
			const routes = hlsChildWriters(plan, manifest, aes);
			const { ambiguous } = bindHlsAesChildWriters(routes, resolve);
			for (const object of ambiguous)
				collision(
					path,
					`HLS manifest "${manifest.key}" maps different media writers to playlist "${object}". Use distinct child playlist names.`,
				);
			for (const { uri, aesDrmKey } of routes) {
				const object = resolve(uri);
				if (object !== undefined)
					reserve(outputKey, object, aesDrmKey !== undefined);
			}
			for (const uri of hlsIframeUris(plan, manifest).values()) {
				const object = resolve(uri);
				if (object !== undefined) reserve(outputKey, object);
			}
			const directory = resolve(".");
			const perTitle = hlsPerTitleMuxings(plan, manifest);
			if (perTitle.length && directory !== undefined)
				generators.push({
					manifestKey: manifest.key,
					outputKey,
					directory,
					path,
					encrypted:
						manifest.drmKind === "AES" &&
						perTitle.some(({ key }) => aesMuxings.has(key)),
					ambiguous,
				});
		} catch {
			issues.push({
				code: "PLAN_MANIFEST_DETAIL_INVALID",
				level: "error",
				path,
				message:
					"The AES-128 manifest path cannot be used as a storage object key",
			});
		}
	}
	// Resolve static writers across the entire plan before examining any
	// generator. A later master, an aliased bucket and a shared mirror can
	// each occupy the same object as a generated child.
	for (const {
		manifestKey,
		outputKey,
		directory,
		path,
		encrypted,
		ambiguous,
	} of generators) {
		const collisions = new Set<string>();
		for (const namespace of namespaces(outputKey, directory)) {
			for (const [object, authoredAes] of reserved.get(namespace) ?? []) {
				if ((encrypted || authoredAes) && !ambiguous.has(object))
					collisions.add(object);
			}
		}
		for (const object of collisions)
			collision(
				path,
				`HLS manifest "${manifestKey}" uses reserved Per-Title video playlist name "${object}" already claimed by a master or authored playlist. Use a distinct child playlist name or manifest directory.`,
			);
	}
	return issues;
}
