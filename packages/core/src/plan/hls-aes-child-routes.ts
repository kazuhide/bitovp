import { perTitleDirectoryCouldStartWith } from "../live/filename-language";
import { relativeSegmentPath } from "./compiler";
import { diffPlans } from "./diff-plan";
import {
	hlsPerTitleMuxings,
	hlsPerTitleVariantTarget,
	isHlsPerTitleVariantFilename,
} from "./hls-legs";
import { hlsChildEntries, hlsIframeUris } from "./hls-media-defaults";
import {
	supportsFmp4SampleAesCodec,
	vodHlsAesMethodForMuxing,
} from "./muxing-streams";
import { hlsPlaylistStorageResolver } from "./output-files";
import type {
	EncodingPlan,
	PlanDrm,
	PlanManifest,
	PlanMuxing,
	PlanRendition,
} from "./schema";
import type { PlanIssue } from "./validate";

type HlsManifest = Extract<PlanManifest, { kind: "HLS" }>;
export type HlsChildWriter = { uri: string; aesDrmKey?: string };

/** The same AES contract applies to regular HLS entries and explicit video children. */
export function hlsAesDeliveryIssue({
	manifestKey,
	muxing,
	drm,
	codec,
	path,
}: {
	manifestKey: string;
	muxing: PlanMuxing;
	drm: PlanDrm | undefined;
	codec: PlanRendition["codec"];
	path: string;
}): PlanIssue | undefined {
	if (
		drm?.kind !== "AES" ||
		(muxing.kind !== "FMP4" && muxing.kind !== "PACKED_AUDIO")
	)
		return;
	if (muxing.kind === "FMP4" && !supportsFmp4SampleAesCodec(codec))
		return {
			code: "PLAN_HLS_AES_CODEC_UNSUPPORTED",
			level: "error",
			message: `HLS manifest "${manifestKey}" requires H.264, HEVC or AAC for fMP4 SAMPLE-AES. Muxing "${muxing.key}" uses ${codec}.`,
			path,
		};
	const method = vodHlsAesMethodForMuxing(muxing.kind);
	if (drm.method !== method)
		return {
			code: "PLAN_HLS_AES_METHOD_UNSUPPORTED",
			level: "error",
			message: `HLS manifest "${manifestKey}" requires ${method?.replace("_", "-")} for AES on its ${muxing.kind} muxing "${muxing.key}".`,
			path,
		};
}

export function hlsAesDeliveryWriters(plan: EncodingPlan) {
	if (plan.qc?.only) return [];
	const methods = new Map(
		plan.muxings.map(({ key, kind }) => [key, vodHlsAesMethodForMuxing(kind)]),
	);
	return plan.drm.filter(
		(drm): drm is Extract<PlanDrm, { kind: "AES" }> =>
			drm.kind === "AES" && drm.method === methods.get(drm.muxingKey),
	);
}

/** Keep each authored route until canonical storage-object binding. */
export function hlsChildWriters(
	plan: EncodingPlan,
	manifest: HlsManifest,
	aesWriters = hlsAesDeliveryWriters(plan),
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

/** Compare what the child writer consumes from the plan. Track declarations
 * and variant links in the master are independent of the child segment list.
 */
function generatedSegmentReference(
	muxingPath: string | undefined,
	base: string,
) {
	if (muxingPath === undefined) return { base };
	const firstVariable = muxingPath.indexOf("{");
	if (firstVariable < 0) return { path: relativeSegmentPath(muxingPath, base) };
	const prefix = muxingPath.slice(0, firstVariable);
	if (prefix.startsWith(base)) return { path: muxingPath.slice(base.length) };
	const scheme = /^[a-z][a-z\d+.-]*:/i;
	// All characters in numeric and UUID substitutions are allowed inside a
	// scheme. Only a leading UUID can vary the first character's eligibility.
	const schemeShape = muxingPath.replace(
		/\{(?:bitrate|height|uuid|width)\}/g,
		"0",
	);
	const absolute = muxingPath.startsWith("/") || scheme.test(schemeShape);
	const optionalScheme =
		muxingPath.startsWith("{uuid}") && scheme.test(`a${schemeShape.slice(1)}`);
	// Tokens do not introduce slashes. A matching raw base removes a fixed
	// number of separators. For an ordinary relative suffix this is also
	// what the directory-based fallback does after a complete component match.
	if (
		base.startsWith(prefix) &&
		perTitleDirectoryCouldStartWith(muxingPath, base)
	) {
		const suffix = muxingPath
			.split("/")
			.slice(base.split("/").length - 1)
			.join("/");
		if (
			absolute ||
			(optionalScheme && /^[a-f]/i.test(base)) ||
			suffix.startsWith("/") ||
			suffix.includes("//")
		)
			return { base };
	}
	if (absolute) return { path: muxingPath };
	const directories = base.split("/").filter(Boolean);
	if (optionalScheme) {
		// At the storage root, the relative branch changes only repeated slashes.
		if (!directories.length && !muxingPath.includes("//"))
			return { path: muxingPath };
		return { relativeTo: directories };
	}
	const target = muxingPath.split("/").filter(Boolean);
	let shared = 0;
	for (const dir of target) {
		if (shared === directories.length) break;
		const baseDir = directories[shared];
		if (dir.includes("{")) {
			// The separator requires a complete component match. Literal braces
			// in the author-written base do not match a provider substitution.
			if (perTitleDirectoryCouldStartWith(`${dir}/`, `${baseDir}/`))
				return { relativeTo: directories };
			break;
		}
		if (dir !== baseDir) break;
		shared++;
	}
	return {
		path: [
			...directories.slice(shared).map(() => ".."),
			...target.slice(shared),
			...(muxingPath.endsWith("/") ? [""] : []),
		].join("/"),
	};
}

function generatedPlaylistWriter(
	plan: EncodingPlan,
	manifest: HlsManifest,
	muxings: ReturnType<typeof hlsPerTitleMuxings>,
) {
	const { stripBase, ...target } = hlsPerTitleVariantTarget(manifest);
	const base =
		stripBase && !stripBase.endsWith("/") ? `${stripBase}/` : stripBase;
	const detail = manifest.detailed;
	return {
		muxingKeys: muxings.map(({ key }) => key).sort(),
		...target,
		segmentReferences: muxings.map(({ key, destination }) => {
			const sources = manifest.drmKind
				? plan.drm.flatMap((drm) =>
						drm.kind === manifest.drmKind && drm.muxingKey === key
							? [drm.destination.path]
							: [],
					)
				: [destination?.path];
			return sources.map((source) => generatedSegmentReference(source, base));
		}),
		acl: manifest.destination.acl,
		mediaVersion: manifest.mediaVersion,
		targetDurationRoundingMode: detail?.targetDurationRoundingMode,
		// The provider starts at segment zero when the request omits the range start.
		startSegmentNumber: detail?.streams?.startSegmentNumber ?? 0,
		endSegmentNumber: detail?.streams?.endSegmentNumber,
		customTags: detail?.streamCustomTags ?? [],
	};
}

/** Check canonical authored objects and the dynamic Per-Title filename
 * namespace on every physical storage serving each applicable HLS manifest.
 */
export function validateHlsAesPlaylistRoutes(plan: EncodingPlan): PlanIssue[] {
	const aes = hlsAesDeliveryWriters(plan);
	if (!aes.length) return [];
	const aesMuxings = new Set(aes.map(({ muxingKey }) => muxingKey));
	const reserved = new Map<string, Map<string, boolean>>();
	const storagePathKey = (storage: string, path: string) =>
		JSON.stringify([storage, path]);
	const reserve = (paths: Iterable<[string, string]>, encrypted = false) => {
		for (const [storage, object] of paths) {
			const lastSlash = object.lastIndexOf("/") + 1;
			if (!isHlsPerTitleVariantFilename(object.slice(lastSlash))) continue;
			const namespace = storagePathKey(storage, object.slice(0, lastSlash));
			const objects = reserved.get(namespace) ?? new Map();
			objects.set(object, encrypted || objects.get(object) === true);
			reserved.set(namespace, objects);
		}
	};
	const generators: {
		manifestKey: string;
		muxingKind: string;
		directories: Map<string, string>;
		path: string;
		encrypted: boolean;
		ambiguous: Set<string>;
		writer: ReturnType<typeof generatedPlaylistWriter>;
	}[] = [];
	const issues: PlanIssue[] = [];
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
		try {
			const resolvePaths = hlsPlaylistStorageResolver(
				plan,
				manifest.destination,
				manifest.manifestName,
			);
			reserve(resolvePaths(""));
			if (manifest.generationMode === "DEFAULT") continue;
			const routes = hlsChildWriters(plan, manifest, aes);
			const writersByStorage = new Map<
				string,
				(HlsChildWriter & { routeIndex: number })[]
			>();
			for (const [routeIndex, { uri, aesDrmKey }] of routes.entries()) {
				const paths = resolvePaths(uri);
				reserve(paths, aesDrmKey !== undefined);
				for (const [storage, object] of paths) {
					const writers = writersByStorage.get(storage) ?? [];
					writers.push({ uri: object, aesDrmKey, routeIndex });
					writersByStorage.set(storage, writers);
				}
			}
			const ambiguous = new Set<string>();
			const ambiguousGroups = new Map<string, string>();
			for (const [storage, writers] of writersByStorage)
				for (const object of bindHlsAesChildWriters(writers, (path) => path)
					.ambiguous) {
					ambiguous.add(storagePathKey(storage, object));
					const group = JSON.stringify(
						writers.flatMap(({ uri, routeIndex }) =>
							uri === object ? [routeIndex] : [],
						),
					);
					if (!ambiguousGroups.has(group)) ambiguousGroups.set(group, object);
				}
			for (const object of new Set(ambiguousGroups.values()))
				collision(
					path,
					`HLS manifest "${manifest.key}" maps different media writers to playlist "${object}". Use distinct child playlist names.`,
				);
			for (const uri of hlsIframeUris(plan, manifest).values())
				reserve(resolvePaths(uri));
			const directories = resolvePaths(".");
			const perTitle = hlsPerTitleMuxings(plan, manifest);
			if (!directories.size) continue;
			// The compiler emits one RESULT expansion per selected muxing kind.
			// Two legs inside one master also compete for the same file family.
			for (const muxingKind of new Set(perTitle.map(({ kind }) => kind))) {
				const muxings = perTitle.filter(({ kind }) => kind === muxingKind);
				generators.push({
					manifestKey: manifest.key,
					muxingKind,
					directories,
					path,
					encrypted:
						manifest.drmKind === "AES" &&
						muxings.some(({ key }) => aesMuxings.has(key)),
					ambiguous,
					writer: generatedPlaylistWriter(plan, manifest, muxings),
				});
			}
		} catch {
			issues.push({
				code: "PLAN_MANIFEST_DETAIL_INVALID",
				level: "error",
				path,
				message: "The AES manifest path cannot be used as a storage object key",
			});
		}
	}
	// Resolve static writers across the entire plan before examining any
	// generator. A later master, an aliased bucket and a shared mirror can
	// each occupy the same object as a generated child.
	const byNamespace = new Map<string, (typeof generators)[number][]>();
	const reportedStatic = new Set<string>();
	for (const generator of generators) {
		const { manifestKey, directories, path, encrypted, ambiguous, writer } =
			generator;
		const collisions = new Map<string, string>();
		const peers = new Map<(typeof generators)[number], string>();
		for (const [storage, directory] of directories) {
			const namespace = storagePathKey(storage, directory);
			for (const [object, authoredAes] of reserved.get(namespace) ?? []) {
				const filename = object.slice(directory.length);
				if (
					(encrypted || authoredAes) &&
					!ambiguous.has(storagePathKey(storage, object)) &&
					!collisions.has(filename)
				)
					collisions.set(filename, object);
			}
			const existing = byNamespace.get(namespace) ?? [];
			for (const other of existing)
				if (encrypted || other.encrypted) peers.set(other, directory);
			existing.push(generator);
			byNamespace.set(namespace, existing);
		}
		for (const [filename, object] of collisions) {
			const identity = JSON.stringify([manifestKey, filename]);
			if (reportedStatic.has(identity)) continue;
			reportedStatic.add(identity);
			collision(
				path,
				`HLS manifest "${manifestKey}" uses reserved Per-Title video playlist name "${object}" already claimed by a master or authored playlist. Use a distinct child playlist name or manifest directory.`,
			);
		}
		for (const [other, directory] of peers) {
			if (!diffPlans(writer, other.writer).length) continue;
			const family = writer.uriTemplate;
			if (other.manifestKey === manifestKey)
				collision(
					path,
					`HLS manifest "${manifestKey}" can write both ${other.muxingKind} and ${generator.muxingKind} Per-Title video playlists to "${directory}${family}". Select one video muxing kind for this manifest.`,
				);
			else
				collision(
					path,
					`HLS manifests "${other.manifestKey}" and "${manifestKey}" can write different Per-Title video playlists to "${directory}${family}" on the same storage. Use distinct manifest directories or storage destinations.`,
				);
		}
	}
	return issues;
}
