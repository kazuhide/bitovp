import {
	referencedObjectKey,
	storageObjectUrl,
} from "../verify/object-reference";
import { hlsStaticChildUris } from "./hls-media-defaults";
import { outputFileKeys, outputStorageKeys } from "./output-files";
import type { EncodingPlan } from "./schema";
import type { PlanIssue } from "./validate";

type OutputPlan = Parameters<typeof outputFileKeys>[0];
type Destination = { outputKey: string; path: string };
export type PlaylistWriter = {
	destination: Destination;
	filename: string;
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
		const storageTargets = outputStorageKeys(plan, outputKey);
		for (const object of objects) {
			if (object === undefined) continue;
			const otherMasters = new Set<string>();
			for (const storage of storageTargets) {
				const address = JSON.stringify([storage, object]);
				const previous = claimed.get(address);
				if (previous === undefined) claimed.set(address, manifest.key);
				else if (previous !== manifest.key) otherMasters.add(previous);
			}
			if (otherMasters.size > 0)
				issues.push({
					code: "PLAN_HLS_MEDIA_URI_COLLISION",
					level: "error",
					path,
					message: `HLS manifests "${manifest.key}" and ${[...otherMasters].map((key) => JSON.stringify(key)).join(", ")} both write child playlist "${object}" to the same storage. Use distinct child URIs or manifest destinations.`,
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
	const reserve = (writer: PlaylistWriter) => {
		for (const key of outputFileKeys(plan, writer)) {
			const values = owners.get(key) ?? new Set<string>();
			values.add(writer.owner);
			owners.set(key, values);
		}
	};
	for (const writer of existing) reserve(writer);
	const issues: PlanIssue[] = [];
	for (const writer of additional) {
		const collisions = new Set(
			[...outputFileKeys(plan, writer)]
				.flatMap((key) => [...(owners.get(key) ?? [])])
				.filter((owner) => owner !== writer.owner),
		);
		if (collisions.size)
			issues.push({
				code: "PLAN_MANIFEST_URI_COLLISION",
				level: "error",
				path: writer.path,
				message: `Child playlist "${writer.filename}" is written by ${writer.owner} and ${[...collisions].join(", ")}. Use distinct playlist filenames or output folders.`,
			});
		reserve(writer);
	}
	return issues;
}
