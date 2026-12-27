import type { CompiledOperation } from "../plan/compiler";
import type { PlanIssue } from "../plan/validate";
import { compileLiveChannel } from "./compiler";
import {
	filenameLanguagesOverlap,
	outputFilenameLanguage,
} from "./filename-language";
import { liveOutputWriters } from "./protection";
import type { LiveChannelPlan } from "./schema";

export type LiveMirrorWrite = {
	step: string;
	key: string;
	bucket: string;
	path: string;
	role: "DIRECT" | "COPY";
	acl: "PRIVATE" | "PUBLIC_READ" | "UNRESOLVED";
};
export type LiveMirrorAccess = {
	writes: LiveMirrorWrite[];
	issues: PlanIssue[];
	requiresConfirmation: boolean;
};

/** A destination can be both a direct writer and a mirror. Read the final
 * compiler refs, aligned paths and grants exactly like the SDK adapter. */
export function liveMirrorAccess(
	plan: LiveChannelPlan,
	compiled?: readonly CompiledOperation[],
): LiveMirrorAccess {
	const result: LiveMirrorAccess = {
		writes: [],
		issues: [],
		requiresConfirmation: false,
	};
	const outputs = new Map(plan.outputs.map((o) => [`output:${o.key}`, o]));
	const mirrors = new Map(
		(plan.deliveryMirrors ?? []).flatMap((m) =>
			outputs.get(`output:${m.outputKey}`)?.kind === "S3"
				? [[m.outputKey, m] as const]
				: [],
		),
	);
	if (!mirrors.size) return result;
	const reject = (code: string, message: string) =>
		result.issues.push({
			level: "error",
			path: "deliveryMirrors",
			code,
			message,
		});
	let ops: readonly CompiledOperation[];
	try {
		ops = compiled ?? compileLiveChannel(plan);
	} catch {
		reject(
			"LIVE_MIRROR_UNRESOLVED",
			"Cannot establish the Live mirror write set. Check all delivery destinations.",
		);
		return result;
	}
	const files = new Map(
		liveOutputWriters(plan).map(({ owner, files }) => [
			owner.startsWith("DVB subtitles:")
				? `dvb:${owner.slice("DVB subtitles:".length)}:muxing`
				: owner,
			files,
		]),
	);
	const literal = (pattern: string) => ({
		field: "manifest",
		pattern,
		policyTokens: false,
		randomTokens: false,
	});
	for (const { step, payload, refs } of ops) {
		if (typeof payload.manifestName === "string")
			files.set(step, [literal(payload.manifestName)]);
		if (typeof refs.manifestId === "string" && typeof payload.uri === "string")
			files.get(refs.manifestId)?.push(literal(payload.uri));
	}
	// Compare physical S3 namespaces even across two credentials or a generic
	// endpoint which may alias AWS. File languages include segment templates,
	// initialization files, DRM, DVB, master and child playlists.
	type Writer = {
		write: LiveMirrorWrite;
		ranges: ReturnType<typeof outputFilenameLanguage>[];
	};
	const buckets = new Map<string, Writer[]>();
	const seen = new Set<string>();
	for (const { step, refs, payload } of ops) {
		if (typeof refs.outputId !== "string") continue;
		const refsForStep = [
			refs.outputId,
			...(Array.isArray(refs.mirrorOutputIds) ? refs.mirrorOutputIds : []),
		];
		for (const [i, ref] of refsForStep.entries()) {
			const output = outputs.get(ref);
			if (!output) {
				reject("LIVE_MIRROR_UNRESOLVED", `Unknown destination at ${step}`);
				continue;
			}
			if (output.kind !== "S3" && output.kind !== "GENERIC_S3") continue;
			const key = output.key;
			const grant =
				i && Array.isArray(payload.mirrorOutputAcls)
					? payload.mirrorOutputAcls[i - 1]
					: payload.acl;
			const path =
				i && Array.isArray(payload.mirrorOutputPaths)
					? (payload.mirrorOutputPaths[i - 1] ?? payload.outputPath)
					: payload.outputPath;
			const bucket = output.bucket.trim().toLowerCase();
			if (!bucket || typeof path !== "string") {
				reject(
					"LIVE_MIRROR_UNRESOLVED",
					`${key} has no resolved storage path at ${step}`,
				);
				continue;
			}
			const write: LiveMirrorWrite = {
				step,
				key,
				bucket,
				path,
				role: i ? "COPY" : "DIRECT",
				acl:
					grant === "PRIVATE" || grant === "PUBLIC_READ" ? grant : "UNRESOLVED",
			};
			result.writes.push(write);
			const mirror = mirrors.get(key);
			if (mirror) {
				seen.add(key);
				if (mirror.acl === "PRIVATE" && write.acl !== "PRIVATE") {
					reject(
						"LIVE_MIRROR_PRIVATE_CONFLICT",
						key +
							" requires PRIVATE access. " +
							step +
							" writes " +
							write.acl +
							" to that destination.",
					);
				}
				if (write.acl !== "PRIVATE") result.requiresConfirmation = true;
			}
			const ranges = files
				.get(step)
				?.map((f) => outputFilenameLanguage(path, f.pattern, f)) ?? [undefined];
			const group = buckets.get(bucket) ?? [];
			for (const prior of group) {
				if (prior.write.acl === write.acl) continue;
				// Unknown expansions cannot prove disjointness.
				if (
					prior.ranges.some((a) =>
						ranges.some((b) => filenameLanguagesOverlap(a, b)),
					)
				) {
					reject(
						"LIVE_MIRROR_ACL_OVERLAP",
						prior.write.key +
							" (" +
							prior.write.step +
							") and " +
							key +
							" (" +
							step +
							") may write the same S3 objects with different access.",
					);
					break;
				}
			}
			group.push({ write, ranges });
			buckets.set(bucket, group);
		}
	}
	for (const key of mirrors.keys())
		if (!seen.has(key))
			reject("LIVE_MIRROR_UNRESOLVED", `No resolved write to ${key}`);
	return result;
}
