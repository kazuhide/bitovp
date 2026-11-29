import type { WizardMuxing, WizardMuxingKind } from "./build-plan";

const fragmentedMp4 = ["FMP4", "CMAF"] as const;
const namedSegments = [...fragmentedMp4, "TS", "WEBM", "CHUNKED_TEXT"] as const;
const formatFields: readonly [
	keyof WizardMuxing,
	readonly WizardMuxingKind[],
][] = [
	["segmentLength", [...namedSegments, "PROGRESSIVE_TS"]],
	["segmentNaming", namedSegments],
	["segmentNamingTemplate", [...fragmentedMp4, "TS"]],
	["initSegmentName", [...fragmentedMp4, "WEBM"]],
	["initSegmentNameTemplate", ["CMAF"]],
	["framesPerCmafChunk", ["CMAF"]],
	["fragmentDuration", ["MP4"]],
	["manifestType", ["MP4"]],
	["dolbyVisionTrackSampleEntryName", ["MP4"]],
	["progressive", ["WEBM"]],
	["minimumSegmentLength", ["TS"]],
	["tsConfiguration", ["TS"]],
	["startOffset", ["TS", "PROGRESSIVE_TS"]],
	["broadcastTsConfiguration", ["BROADCAST_TS"]],
	["id3Tags", ["PROGRESSIVE_TS"]],
	["rawId3SourceMuxingKey", ["PROGRESSIVE_TS"]],
];

/** Discard packaging settings that the selected format cannot use. */
export function muxingWithKind(
	muxing: WizardMuxing,
	kind: WizardMuxingKind,
): WizardMuxing {
	if (kind === muxing.kind) return muxing;
	const next: WizardMuxing = { ...muxing, kind };
	for (const [field, formats] of formatFields) {
		if (!formats.includes(kind)) delete next[field];
	}
	return next;
}

/** Keep a PID on its track when the wizard rekeys the rendition. */
export function remapTransportTrackKeys<
	T extends Pick<WizardMuxing, "tsConfiguration" | "broadcastTsConfiguration">,
>(muxing: T, names: ReadonlyMap<string, string | undefined>): T {
	function rename<T extends { streamPids?: Record<string, number> }>(
		configuration: T | undefined,
	): T | undefined {
		if (!configuration?.streamPids) return configuration;
		const assignments = Object.entries(configuration.streamPids);
		if (!assignments.some(([key]) => names.has(key))) return configuration;
		const moved = assignments.flatMap(([key, pid]) => {
			const name = names.has(key) ? names.get(key) : key;
			return name === undefined ? [] : [[name, pid] as const];
		});
		const next = {
			...configuration,
			streamPids: moved.length ? Object.fromEntries(moved) : undefined,
		};
		return Object.values(next).some((value) => value !== undefined)
			? next
			: undefined;
	}
	const tsConfiguration = rename(muxing.tsConfiguration);
	const broadcastTsConfiguration = rename(muxing.broadcastTsConfiguration);
	if (
		tsConfiguration === muxing.tsConfiguration &&
		broadcastTsConfiguration === muxing.broadcastTsConfiguration
	)
		return muxing;
	return { ...muxing, tsConfiguration, broadcastTsConfiguration };
}
