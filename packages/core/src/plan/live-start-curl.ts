import { z } from "zod";
import { REDACTED } from "../crypto/url-userinfo";
import {
	liveAdMarkersSchema,
	liveDashManifestPlanSchema,
	liveHlsManifestPlanSchema,
	liveStartSchema,
} from "../live/schema";
import { hasPrivateStorageLocator } from "./hdr-source-paths";
import type { StepLogEntry } from "./steplog";

// The executor records the plan's field names and units. Mirror the Live SDK
// mapping for the public, redacted request only.
const markers = liveAdMarkersSchema.shape;
const hlsOptions = liveHlsManifestPlanSchema
	.pick({
		timeshift: true,
		liveEdgeOffset: true,
		insertProgramDateTime: true,
		programDateTimeSettings: true,
	})
	.extend({
		adMarkerSettings: z
			.strictObject({
				enabledMarkerTypes: markers.hlsMarkerTypes,
				disablePreannouncing: markers.hlsDisablePreannouncing,
			})
			.optional(),
	})
	.transform(({ programDateTimeSettings: time, ...options }) => ({
		...options,
		programDateTimeSettings: time && {
			programDateTimeSource: time.source,
			programDateTimePlacement: time.placement && {
				programDateTimePlacementMode: time.placement.mode,
				interval: time.placement.interval,
			},
		},
	}));
const dashOptions = liveDashManifestPlanSchema
	.pick({
		timeshift: true,
		liveEdgeOffset: true,
		suggestedPresentationDelay: true,
		minimumUpdatePeriod: true,
		availabilityStartTimeMode: true,
	})
	.extend({
		adMarkerSettings: z
			.strictObject({
				periodOption: markers.dashPeriodOption,
				eventStreamSignalling: markers.dashEventStreamSignalling,
			})
			.optional(),
	})
	.transform(
		({ suggestedPresentationDelay, minimumUpdatePeriod, ...options }) => ({
			...options,
			suggestedPresentationDelay:
				suggestedPresentationDelay === undefined
					? undefined
					: suggestedPresentationDelay / 1000,
			minimumUpdatePeriod:
				minimumUpdatePeriod === undefined
					? undefined
					: minimumUpdatePeriod / 1000,
		}),
	);

const start = liveStartSchema.shape;
const manifestIds = z.array(z.uuid()).min(1).optional();
const snapshot = z.strictObject({
	refs: z.strictObject({
		encodingId: z.uuid(),
		liveHlsManifestIds: manifestIds,
		liveDashManifestIds: manifestIds,
	}),
	encodingOption: start.encodingOption,
	streamKey: z.string().min(1),
	hlsManifests: z.record(z.string(), hlsOptions).optional(),
	dashManifests: z.record(z.string(), dashOptions).optional(),
	liveEncodingMode: start.liveEncodingMode,
	manifestGenerator: z.literal("V2").optional(),
	reuploadSettings: start.reupload,
	autoRestartConfiguration: start.autoRestart,
	autoShutdownConfiguration: start.autoShutdown,
	esamSettings: start.esam,
	cacheControlSettings: start.cacheControl,
	adInsertionSettings: start.adInsertion,
});

// As in zipLiveManifests, only the compiled step names identify the option
// keys. The resolved IDs follow the step order, not object iteration order.
function manifests<T>(
	steps: string | string[] | undefined,
	ids: string[] | undefined,
	options: Record<string, T> | undefined,
) {
	if (steps === undefined && !ids && !options) return undefined;
	if (
		!Array.isArray(steps) ||
		!ids ||
		!options ||
		steps.length !== ids.length ||
		new Set(steps).size !== ids.length ||
		new Set(ids).size !== ids.length ||
		Object.keys(options).length !== ids.length
	)
		return null;
	const result = [];
	for (const [index, step] of steps.entries()) {
		if (typeof step !== "string" || !step.startsWith("manifest:")) return null;
		const key = step.slice("manifest:".length);
		if (!Object.hasOwn(options, key)) return null;
		result.push({ manifestId: ids[index], ...options[key] });
	}
	return result;
}

export function liveStartCurlSnapshot(entry: StepLogEntry) {
	const parsed = snapshot.safeParse(entry.request);
	if (!parsed.success) return { code: "UNRESOLVED_PATH_PARAMS" } as const;
	const { refs, encodingOption, hlsManifests, dashManifests, ...fields } =
		parsed.data;
	if (encodingOption !== entry.payload.encodingOption)
		return { code: "NO_ENDPOINT" } as const;
	if (
		fields.esamSettings &&
		(fields.esamSettings.poisCredentialId ||
			hasPrivateStorageLocator(fields.esamSettings.poisEndpoint))
	)
		return { code: "VAULT_FIELDS_OMITTED" } as const;
	const hls = manifests(
		entry.refs.liveHlsManifestIds,
		refs.liveHlsManifestIds,
		hlsManifests,
	);
	const dash = manifests(
		entry.refs.liveDashManifestIds,
		refs.liveDashManifestIds,
		dashManifests,
	);
	if (hls === null || dash === null)
		return { code: "UNRESOLVED_PATH_PARAMS" } as const;
	return {
		refs: { encodingId: refs.encodingId },
		request: {
			...fields,
			streamKey: REDACTED,
			hlsManifests: hls,
			dashManifests: dash,
		},
	};
}
