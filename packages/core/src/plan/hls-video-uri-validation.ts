import { hlsLegSelected } from "./hls-legs";
import { hlsChildEntries, hlsIframeUris } from "./hls-media-defaults";
import { HLS_VIDEO_GROUP_TOKEN, isHlsVideoFilename } from "./hls-video-uri";
import {
	hlsPlaylistObjectResolver,
	type PlaylistWriter,
} from "./manifest-reference-validation";
import {
	outputObjectPaths,
	staticManifestOutputFiles,
	staticMuxingOutputFiles,
} from "./output-files";
import type { EncodingPlan } from "./schema";
import type { PlanIssue } from "./validate";

export function checkHlsVideoUris(plan: EncodingPlan): PlanIssue[] {
	const issues: PlanIssue[] = [];
	const overrides = plan.renditions.filter(
		(r) => r.hlsVariantUri !== undefined,
	);
	const hasIframeOverride = plan.manifests.some(
		(m) => m.kind === "HLS" && m.iframeFilename !== undefined,
	);
	if (!overrides.length && !hasIframeOverride) return issues;
	const add = (code: string, path: string, message: string) =>
		issues.push({
			code: `PLAN_HLS_VIDEO_URI_${code}`,
			level: "error",
			path,
			message,
		});
	for (const [index, rendition] of plan.renditions.entries()) {
		const uri = rendition.hlsVariantUri;
		if (uri === undefined) continue;
		const path = `renditions[${index}].hlsVariantUri`;
		if (!["H264", "H265", "VP9", "AV1"].includes(rendition.codec)) {
			add(
				"NON_VIDEO",
				path,
				"Video playlist URI is available only on video renditions.",
			);
			continue;
		}
		if ("mode" in rendition && rendition.mode.startsWith("PER_TITLE")) {
			add(
				"PER_TITLE",
				path,
				"Video playlist URI is unavailable for Per-Title; keep its bitrate-derived naming.",
			);
			continue;
		}
		for (const manifest of plan.manifests) {
			if (
				manifest.kind !== "HLS" ||
				!plan.muxings.some(
					(m) =>
						m.streamKey === rendition.key &&
						hlsLegSelected(m.kind, manifest.videoMuxingKind),
				)
			)
				continue;
			const token = uri.includes(HLS_VIDEO_GROUP_TOKEN);
			if (manifest.variantsPerAudioGroup && !token)
				add(
					"GROUP_REQUIRED",
					path,
					"Use {group} in the video playlist URI when variants are created per audio group.",
				);
			if (!manifest.variantsPerAudioGroup && token)
				add(
					"GROUP_UNAVAILABLE",
					path,
					"The {group} token requires variants per audio group.",
				);
			for (const entry of hlsChildEntries(plan, manifest)) {
				if (
					entry.renditionKey === rendition.key &&
					!isHlsVideoFilename(entry.uri)
				)
					add(
						"GROUP_UNSAFE",
						path,
						"The expanded video playlist URI must be a safe flat .m3u8 filename.",
					);
			}
		}
	}
	const writers = new Map<string, { owner: string; iframePath?: string }>();
	const write = ({
		destination,
		filename,
		masterFilename,
		owner,
		path,
		iframePath,
	}: PlaylistWriter & { iframePath?: string }) => {
		let object: string | undefined;
		try {
			// A literal writer uses its own encoded object URL. A child playlist
			// supplies a URI resolved relative to its master's object URL.
			const resolve = hlsPlaylistObjectResolver(
				destination.path,
				masterFilename ?? filename,
			);
			object = resolve(masterFilename === undefined ? "" : filename);
		} catch {
			return;
		}
		if (object === undefined) return;
		for (const [storage, objectPath] of outputObjectPaths(
			plan,
			destination.outputKey,
			object,
		)) {
			const key = JSON.stringify([storage, objectPath]);
			const previous = writers.get(key);
			if (previous && previous.owner !== owner) {
				const explicitIframePath = iframePath ?? previous.iframePath;
				if (explicitIframePath) {
					issues.push({
						code: "PLAN_HLS_IFRAME_FILENAME_COLLISION",
						level: "error",
						path: explicitIframePath,
						message: `I-frame playlist "${filename}" overlaps another output file at the same storage destination. Use distinct filenames or {rendition} for a ladder.`,
					});
				} else if (overrides.length)
					add(
						"COLLISION",
						path,
						`Video playlist "${filename}" overlaps another output file at the same storage destination. Use distinct filenames or manifest directories.`,
					);
			} else if (!previous) writers.set(key, { owner, iframePath });
		}
	};
	// A different DRM segment directory does not change the playlist destination.
	for (const file of [
		...staticManifestOutputFiles(plan),
		...staticMuxingOutputFiles(plan),
	])
		write(file);
	for (const [index, manifest] of plan.manifests.entries()) {
		if (manifest.kind !== "HLS") continue;
		const { destination, manifestName: masterFilename } = manifest;
		const path = `manifests[${index}]`;
		for (const entry of hlsChildEntries(plan, manifest))
			write({
				destination,
				masterFilename,
				path,
				filename: entry.uri,
				owner: `${manifest.key}:${entry.kind}:${entry.muxingKey}:${entry.group ?? ""}`,
			});
		for (const [mediaIndex, media] of (
			manifest.detailed?.additionalMedia ?? []
		).entries())
			if (media.type !== "CLOSED_CAPTIONS" && hasIframeOverride)
				write({
					destination,
					masterFilename,
					path,
					filename: media.uri,
					owner: `${manifest.key}:media:${mediaIndex}`,
				});
		const names = hlsIframeUris(plan, manifest);
		const iframePath =
			manifest.iframeFilename === undefined
				? undefined
				: `${path}.iframeFilename`;
		if (iframePath && !names.size)
			issues.push({
				code: "PLAN_HLS_IFRAME_FILENAME_UNUSED",
				level: "error",
				path: iframePath,
				message:
					"An I-frame filename requires manual HLS with I-frame playlists, audio groups and a selected video output.",
			});
		for (const [muxingKey, filename] of names) {
			if (iframePath && !isHlsVideoFilename(filename))
				issues.push({
					code: "PLAN_HLS_IFRAME_FILENAME_INVALID",
					level: "error",
					path: iframePath,
					message:
						"The expanded I-frame playlist name must be a safe flat .m3u8 filename.",
				});
			write({
				destination,
				masterFilename,
				path,
				filename,
				owner: `${manifest.key}:iframe:${muxingKey}`,
				iframePath,
			});
		}
	}
	return issues;
}
