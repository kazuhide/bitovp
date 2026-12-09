import {
	isValidInitSegmentNameTemplate,
	type LiveChannelPlanInput,
	supportsSingleTrackMuxingConditionMode,
	transportConfigurationForTracks,
} from "@bitovp/core";
import { audioKeys, videoKeys } from "@/app/vod/new/build-plan";
import type { MessageKey } from "@/lib/i18n";
import type {
	LiveAudioRendition,
	LiveMuxingOptions,
	LiveVideoRendition,
	LiveWizardState,
} from "./build-live-plan";
import { liveMirrorEntries } from "./live-output-model";

/** Origin and MSL delivery use their own media naming/path contracts. */
export function liveStorageOptionsAvailable(state: LiveWizardState): boolean {
	return [
		state.output,
		...liveMirrorEntries(state).map((entry) => entry.output),
	].every(
		(output) =>
			output.kind !== "AKAMAI_MSL" && output.kind !== "LIVE_MEDIA_INGEST",
	);
}

function validSegmentName(value: string, template: boolean): boolean {
	const token = /\{(?:segment_)?rand_chars(?::[1-9]\d*)?\}/g;
	const literal = template ? value.replace(token, "random") : value;
	return (
		(value.includes("%number%") ||
			(template && /\{segment_rand_chars(?::[1-9]\d*)?\}/.test(value))) &&
		/^[A-Za-z0-9_.-]+$/.test(literal.replaceAll("%number%", "0")) &&
		!literal.includes("..")
	);
}

type Muxing = LiveChannelPlanInput["muxings"][number];

// CMAF encoders publishing to one origin can write multiple tracks to the
// event root. The plan validator checks their actual init and segment names.
function usesCmafIngestRoot(plan: LiveChannelPlanInput): boolean {
	const [output] = plan.outputs;
	return (
		plan.outputs.length === 1 &&
		output?.kind === "LIVE_MEDIA_INGEST" &&
		!plan.deliveryMirrors?.length &&
		plan.muxings.length > 0 &&
		plan.muxings.every(
			(muxing) =>
				muxing.kind === "CMAF" &&
				muxing.destination?.outputKey === output.key &&
				muxing.destination.path === "/",
		)
	);
}

function validInitName(value: string): boolean {
	return /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(value) && !value.includes("..");
}

class LiveOptionsError extends Error {
	constructor(
		readonly messageKey: MessageKey,
		message: string,
		readonly fields: string[],
	) {
		super(message);
	}
}

/** Validate optional form values without throwing during ordinary plan rendering. */
function assertLiveMuxingOptions(
	muxing: Muxing,
	options: LiveMuxingOptions | undefined,
	state: LiveWizardState,
	muxingIndex: number,
	cmafIngestRoot: boolean,
): void {
	if (!options || !Object.values(options).some((value) => value !== undefined))
		return;
	const field = (property: string) => `muxings[${muxingIndex}].${property}`;
	const storageOptions = (
		[
			"path",
			"segmentNaming",
			"segmentNamingTemplate",
			"initSegmentName",
			"initSegmentNameTemplate",
		] as const
	).filter((key) => options[key] !== undefined);
	if (
		storageOptions.some(
			(key) => !cmafIngestRoot || (key !== "path" && key !== "segmentNaming"),
		) &&
		!liveStorageOptionsAvailable(state)
	)
		throw new LiveOptionsError(
			"liveRendition.storageRequired",
			"Custom media filenames and paths require storage outputs. Clear these settings before choosing MSL or Live Media Ingest.",
			storageOptions.map((key) =>
				field(key === "path" ? "destination.path" : key),
			),
		);
	if (
		cmafIngestRoot &&
		muxing.kind === "CMAF" &&
		muxing.initSegmentNameTemplate !== undefined &&
		!validInitName(muxing.initSegmentNameTemplate) &&
		!isValidInitSegmentNameTemplate(muxing.initSegmentNameTemplate)
	)
		throw new LiveOptionsError(
			"liveRendition.invalidInitName",
			"Use a flat init filename without directory or URL characters.",
			[field("initSegmentNameTemplate")],
		);
	if (muxing.kind === "MP4")
		throw new LiveOptionsError(
			"liveRendition.ownContainerRequired",
			"Use the archive settings for progressive MP4.",
			[field("kind")],
		);
	if (
		options.segmentNaming !== undefined &&
		options.segmentNamingTemplate !== undefined
	)
		throw new LiveOptionsError(
			"liveRendition.conflictingNaming",
			"Choose either segment naming or a segment naming template, not both.",
			[field("segmentNaming"), field("segmentNamingTemplate")],
		);
	for (const key of ["segmentNaming", "segmentNamingTemplate"] as const) {
		const value = options[key];
		if (
			value !== undefined &&
			!validSegmentName(value, key === "segmentNamingTemplate")
		)
			throw new LiveOptionsError(
				"liveRendition.invalidSegmentName",
				"Use a flat segment filename with %number% (or a per-segment random template), without directory or URL characters.",
				[field(key)],
			);
	}
	if (
		options.initSegmentNameTemplate !== undefined &&
		muxing.kind === "FMP4" &&
		!isValidInitSegmentNameTemplate(options.initSegmentNameTemplate)
	)
		throw new LiveOptionsError(
			"packagingOptions.invalidInitTemplate",
			"Use a flat init filename with a random-name token.",
			[field("initSegmentNameTemplate")],
		);
	if (
		options.initSegmentName !== undefined &&
		options.initSegmentNameTemplate === undefined
	) {
		if (muxing.kind !== "FMP4")
			throw new LiveOptionsError(
				"liveRendition.initRequiresFmp4",
				"Custom init filenames here require an fMP4 container.",
				[field("kind")],
			);
		if (!validInitName(options.initSegmentName))
			throw new LiveOptionsError(
				"liveRendition.invalidInitName",
				"Use a flat init filename without directory or URL characters.",
				[field("initSegmentName")],
			);
	}
	// Stored MoQ relay paths can include the channel title.
	const moqPath = state.output.kind === "MOQ";
	if (
		options.path !== undefined &&
		(!options.path ||
			/[\\%?#]/.test(options.path) ||
			Array.from(options.path).some(
				(character) =>
					character.charCodeAt(0) < 32 || (character === " " && !moqPath),
			) ||
			options.path.split("/").some((part) => {
				const component = moqPath ? part.trim() : part;
				return component === "." || component === "..";
			}))
	)
		throw new LiveOptionsError(
			"liveRendition.invalidOutputPath",
			"Use an output subdirectory without parent traversal, encoded paths, whitespace or URL characters.",
			[field("destination.path")],
		);
}

/** Keep mapping total so incomplete form values remain editable. */
export function applyLiveMuxingOptions(
	muxing: Muxing,
	options: LiveMuxingOptions | undefined,
	applicable: {
		conditionalTracks?: boolean;
		alignVideoTimestamps?: boolean;
	} = {},
): Muxing {
	if (!options) return muxing;
	return {
		...muxing,
		...(muxing.kind !== "MP4" &&
			options.segmentLength !== undefined && {
				segmentLength: options.segmentLength,
			}),
		...(applicable.conditionalTracks &&
			options.streamConditionsMode &&
			(supportsSingleTrackMuxingConditionMode(muxing) ||
				(muxing.kind === "TS" && muxing.additionalStreamKeys?.length)) && {
				streamConditionsMode: options.streamConditionsMode,
			}),
		...(options.segmentNaming !== undefined
			? { segmentNaming: options.segmentNaming }
			: {}),
		...(options.segmentNamingTemplate !== undefined
			? { segmentNamingTemplate: options.segmentNamingTemplate }
			: {}),
		...(muxing.kind === "FMP4"
			? {
					...(options.initSegmentNameTemplate !== undefined
						? { initSegmentNameTemplate: options.initSegmentNameTemplate }
						: options.initSegmentName !== undefined
							? { initSegmentName: options.initSegmentName }
							: {}),
					...(options.minimumSegmentLength !== undefined && {
						minimumSegmentLength: options.minimumSegmentLength,
					}),
					...(applicable.alignVideoTimestamps &&
						options.ptsAlignMode && {
							ptsAlignMode: options.ptsAlignMode,
						}),
					...(options.writeDurationPerSample !== undefined && {
						writeDurationPerSample: options.writeDurationPerSample,
					}),
				}
			: {}),
		...(muxing.kind === "TS"
			? {
					...(options.tsConfiguration !== undefined && {
						configuration: transportConfigurationForTracks(
							options.tsConfiguration,
							[muxing.streamKey, ...(muxing.additionalStreamKeys ?? [])],
						),
					}),
					...(options.minimumSegmentLength !== undefined && {
						minimumSegmentLength: options.minimumSegmentLength,
					}),
					...(options.startOffset !== undefined && {
						startOffset: options.startOffset,
					}),
				}
			: {}),
		...(options.path !== undefined && muxing.destination
			? {
					destination: { ...muxing.destination, path: options.path },
				}
			: {}),
	};
}

/** Separate media folders also prevent dynamic segment patterns overlapping. */
export function assertLiveMuxingFolders(
	muxings: Muxing[],
	rows: (LiveAudioRendition | LiveVideoRendition)[],
): void {
	const normalize = (path: string) => path.split("/").filter(Boolean).join("/");
	const customPaths = new Set(
		rows.flatMap((row) =>
			row.muxing?.path !== undefined ? [normalize(row.muxing.path)] : [],
		),
	);
	const seen = new Map<string, number>();
	for (const [index, muxing] of muxings.entries()) {
		if (muxing.kind === "MP4" || !muxing.destination) continue;
		const path = normalize(muxing.destination.path);
		const previous = seen.get(path);
		if (customPaths.has(path) && previous !== undefined)
			throw new LiveOptionsError(
				"liveRendition.sharedFolder",
				"Give each Live media container a separate output folder; this custom path overlaps another rendition.",
				[
					`muxings[${previous}].destination.path`,
					`muxings[${index}].destination.path`,
				],
			);
		seen.set(path, index);
	}
}

/** Options that do not fit the selected output/container block preview and submission. */
export function liveRenditionOptionsProblem(
	state: LiveWizardState,
	plan: LiveChannelPlanInput,
): { message: string; messageKey?: MessageKey; fields?: string[] } | undefined {
	const cmafIngestRoot = usesCmafIngestRoot(plan);
	try {
		for (const { rows, keys } of [
			{ rows: state.videos, keys: videoKeys(state.videos) },
			{ rows: state.audios, keys: audioKeys(state.audios) },
		])
			rows.forEach((row, index) => {
				const { segmentLength: _segmentLength, ...mediaOptions } =
					row.muxing ?? {};
				if (!Object.values(mediaOptions).some((value) => value !== undefined))
					return;
				const muxingIndex = plan.muxings.findIndex(
					(entry) => entry.kind !== "MP4" && entry.streamKey === keys[index],
				);
				const muxing = plan.muxings[muxingIndex];
				if (!muxing) {
					const renditionIndex = plan.renditions.findIndex(
						(entry) => entry.key === keys[index],
					);
					throw new LiveOptionsError(
						"liveRendition.ownContainerRequired",
						"Custom audio media settings require its own container. Enable the standalone container or clear these settings.",
						renditionIndex >= 0
							? [`renditions[${renditionIndex}].key`, "muxings"]
							: ["muxings"],
					);
				}
				assertLiveMuxingOptions(
					muxing,
					mediaOptions,
					state,
					muxingIndex,
					cmafIngestRoot,
				);
			});
		if (!cmafIngestRoot)
			assertLiveMuxingFolders(plan.muxings, [...state.videos, ...state.audios]);
	} catch (error) {
		return error instanceof LiveOptionsError
			? {
					message: error.message,
					messageKey: error.messageKey,
					fields: error.fields,
				}
			: { message: error instanceof Error ? error.message : String(error) };
	}
	return undefined;
}
