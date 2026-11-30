import { hlsChildEntries } from "./hls-media-defaults";
import type { EncodingPlan, PlanManifest } from "./schema";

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
