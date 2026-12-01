import type { WizardMuxing, WizardMuxingKind } from "./build-plan";

const fragmentedMp4 = ["FMP4", "CMAF"] as const;
const namedSegments = [
	...fragmentedMp4,
	"TS",
	"WEBM",
	"CHUNKED_TEXT",
	"PACKED_AUDIO",
	"SEGMENTED_RAW",
] as const;
const formatFields: readonly [
	keyof WizardMuxing,
	readonly WizardMuxingKind[],
][] = [
	["segmentLength", [...namedSegments, "PROGRESSIVE_TS", "BROADCAST_TS"]],
	["segmentNaming", namedSegments],
	[
		"segmentNamingTemplate",
		[...fragmentedMp4, "TS", "WEBM", "CHUNKED_TEXT", "PACKED_AUDIO"],
	],
	["initSegmentName", [...fragmentedMp4, "WEBM"]],
	["initSegmentNameTemplate", [...fragmentedMp4, "WEBM"]],
	["ptsAlignMode", ["FMP4"]],
	["writeDurationPerSample", ["FMP4"]],
	[
		"streamConditionsMode",
		[
			"MP4",
			"TS",
			"BROADCAST_TS",
			"PROGRESSIVE_TS",
			"PROGRESSIVE_MOV",
			"PROGRESSIVE_WEBM",
			"MXF",
		],
	],
	["framesPerCmafChunk", ["CMAF"]],
	["fragmentDuration", ["MP4"]],
	["minimumFragmentDuration", ["MP4"]],
	["dolbyVisionTrackSampleEntryName", ["MP4"]],
	["progressive", ["WEBM"]],
	["minimumSegmentLength", ["TS", "FMP4"]],
	["tsConfiguration", ["TS"]],
	[
		"startOffset",
		["TS", "PROGRESSIVE_TS", "TEXT", "CHUNKED_TEXT", "PACKED_AUDIO"],
	],
	["broadcastTsConfiguration", ["BROADCAST_TS"]],
	["broadcastSubtitleTracks", ["BROADCAST_TS"]],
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
	delete next.manifestType;
	if (muxing.kind === "PROGRESSIVE_WEBM") delete next.segmentLength;
	if (
		kind === "PACKED_AUDIO" ||
		kind === "SEGMENTED_RAW" ||
		muxing.kind === "PACKED_AUDIO" ||
		muxing.kind === "SEGMENTED_RAW"
	) {
		delete next.segmentNaming;
		delete next.segmentNamingTemplate;
	}
	for (const [field, formats] of formatFields) {
		if (!formats.includes(kind)) delete next[field];
	}
	return next;
}

/** Clear the AC-3 buffer model when a bound audio track changes codec. */
export function removeBroadcastAtscBufferModel(
	muxing: WizardMuxing,
	trackKey: string,
): WizardMuxing {
	const configuration = muxing.broadcastTsConfiguration;
	const track = configuration?.trackSettings?.[trackKey];
	if (!configuration || track?.useATSCBufferModel === undefined) return muxing;
	const tracks = new Map(Object.entries(configuration.trackSettings ?? {}));
	const { useATSCBufferModel: _atsc, ...remaining } = track;
	if (Object.values(remaining).some((value) => value !== undefined))
		tracks.set(trackKey, remaining);
	else tracks.delete(trackKey);
	const next = {
		...configuration,
		trackSettings: tracks.size ? Object.fromEntries(tracks) : undefined,
	};
	return {
		...muxing,
		broadcastTsConfiguration: Object.values(next).some(
			(value) => value !== undefined,
		)
			? next
			: undefined,
	};
}

/** Keep a PID on its track when the wizard rekeys the rendition. */
export function remapTransportTrackKeys<
	T extends Pick<WizardMuxing, "tsConfiguration" | "broadcastTsConfiguration">,
>(muxing: T, names: ReadonlyMap<string, string | undefined>): T {
	function rename<
		T extends {
			streamPids?: Record<string, number>;
			trackAlignPes?: Record<string, boolean>;
			trackSettings?: NonNullable<
				WizardMuxing["broadcastTsConfiguration"]
			>["trackSettings"];
		},
	>(configuration: T | undefined): T | undefined {
		if (!configuration) return undefined;
		const move = <V>(table?: Record<string, V>) => {
			if (!table) return table;
			const assignments = Object.entries(table);
			if (!assignments.some(([key]) => names.has(key))) return table;
			const moved = assignments.flatMap(([key, value]) => {
				const name = names.has(key) ? names.get(key) : key;
				return name === undefined ? [] : [[name, value] as const];
			});
			return moved.length ? Object.fromEntries(moved) : undefined;
		};
		const streamPids = move(configuration.streamPids);
		const trackAlignPes = move(configuration.trackAlignPes);
		const trackSettings = move(configuration.trackSettings);
		if (
			streamPids === configuration.streamPids &&
			trackAlignPes === configuration.trackAlignPes &&
			trackSettings === configuration.trackSettings
		)
			return configuration;
		const next = {
			...configuration,
			streamPids,
			...("trackAlignPes" in configuration && { trackAlignPes }),
			...("trackSettings" in configuration && { trackSettings }),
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
