import { z } from "zod";

const pid = z.number().int().min(16).max(8190);
const programNumber = z.number().int().min(1).max(65535);
export const BROADCAST_TS_CLOCK_MAX = {
	initialProgramClockReference: 2_576_980_377_600,
	initialPresentationTimeStamp: 5_400_000,
} as const;
const transportProgram = {
	programNumber: programNumber.optional(),
	streamPids: z.record(z.string().min(1).max(128), pid).optional(),
};

export const tsMuxingConfigurationSchema = z.strictObject({
	...transportProgram,
	pmtPid: pid.optional(),
	pcrPid: pid.optional(),
	pcrInterval: z.number().int().min(1).max(65535).optional(),
});

export const BROADCAST_TS_RAI_UNITS = [
	"NONE",
	"ALL_PES_PACKETS",
	"ACQUISITION_POINT_PACKETS",
	"ACCORDING_TO_INPUT",
] as const;
export const broadcastSubtitleRateSchema = z
	.number()
	.int()
	.refine(
		(rate) => rate === 0 || (rate >= 100 && rate <= 60_000_000),
		"Choose 0 for automatic or a bit rate of 100 to 60,000,000 bps.",
	);
export const broadcastTsTrackSettingsSchema = z.strictObject({
	startWithDiscontinuityIndicator: z.boolean().optional(),
	setRaiOnAu: z.enum(BROADCAST_TS_RAI_UNITS).optional(),
	insertAccessUnitDelimiterInAvc: z.boolean().optional(),
	maxDecodeDelay: z
		.number()
		.int()
		.refine(
			(delay) => delay === 0 || (delay >= 1_000 && delay <= 900_000),
			"Choose 0 or a decoder delay of 1,000 to 900,000 ticks.",
		)
		.optional(),
	useATSCBufferModel: z.boolean().optional(),
});
const trackKey = z.string().min(1).max(128);
export const broadcastTsMuxingConfigurationSchema = z.strictObject({
	...transportProgram,
	pmtPid: z.number().int().min(10).max(8190).optional(),
	pcrInterval: z.number().int().min(1).max(100).optional(),
	muxrate: z.number().min(0).max(1_000_000_000).optional(),
	patRepetitionRatePerSec: z.number().min(0.001).max(1000).optional(),
	pmtRepetitionRatePerSec: z.number().min(0.001).max(1000).optional(),
	variableMuxRate: z.boolean().optional(),
	initialProgramClockReference: z
		.number()
		.min(0)
		.max(BROADCAST_TS_CLOCK_MAX.initialProgramClockReference)
		.optional(),
	initialPresentationTimeStamp: z
		.number()
		.min(0)
		.max(BROADCAST_TS_CLOCK_MAX.initialPresentationTimeStamp)
		.optional(),
	insertProgramClockRefOnPes: z.boolean().optional(),
	trackAlignPes: z.record(trackKey, z.boolean()).optional(),
	trackSettings: z.record(trackKey, broadcastTsTrackSettingsSchema).optional(),
	subtitleTrackRates: z
		.record(trackKey, broadcastSubtitleRateSchema)
		.optional(),
	stopOnError: z.boolean().optional(),
	preventEmptyAdaptionFieldsInVideo: z.boolean().optional(),
});

export type TsMuxingConfiguration = z.infer<typeof tsMuxingConfigurationSchema>;
export type BroadcastTsMuxingConfiguration = z.infer<
	typeof broadcastTsMuxingConfigurationSchema
>;

export const BROADCAST_TS_PROGRAM_DEFAULTS = {
	programNumber: 10,
	pidForPMT: 101,
} as const;

type PidSettings = Pick<
	TsMuxingConfiguration,
	"pmtPid" | "pcrPid" | "streamPids"
> &
	Pick<
		BroadcastTsMuxingConfiguration,
		"trackAlignPes" | "trackSettings" | "subtitleTrackRates"
	>;

export function transportConfigurationForTracks<T extends PidSettings>(
	settings: T | undefined,
	keys: readonly string[],
): T | undefined {
	if (!settings) return undefined;
	const retain = <V>(table?: Record<string, V>) => {
		if (!table) return table;
		const entries = Object.entries(table);
		const retained = entries.filter(([key]) => keys.includes(key));
		return retained.length === entries.length
			? table
			: retained.length
				? Object.fromEntries(retained)
				: undefined;
	};
	const streamPids = retain(settings.streamPids);
	const trackAlignPes = retain(settings.trackAlignPes);
	const trackSettings = retain(settings.trackSettings);
	const subtitleTrackRates = retain(settings.subtitleTrackRates);
	if (
		streamPids === settings.streamPids &&
		trackAlignPes === settings.trackAlignPes &&
		trackSettings === settings.trackSettings &&
		subtitleTrackRates === settings.subtitleTrackRates
	)
		return settings;
	const next = {
		...settings,
		streamPids,
		...("trackAlignPes" in settings && { trackAlignPes }),
		...("trackSettings" in settings && { trackSettings }),
		...("subtitleTrackRates" in settings && { subtitleTrackRates }),
	};
	return Object.values(next).some((value) => value !== undefined)
		? next
		: undefined;
}

export function validTransportStreamPids(
	settings: PidSettings | undefined,
	keys: readonly string[],
	defaultPmt?: number,
) {
	if (!settings) return true;
	const assignments = Object.entries(settings.streamPids ?? {});
	const pmt = settings.pmtPid ?? defaultPmt;
	return (
		(pmt === undefined || settings.pcrPid !== pmt) &&
		assignments.every(([key, pid]) => keys.includes(key) && pid !== pmt) &&
		[
			settings.trackAlignPes,
			settings.trackSettings,
			settings.subtitleTrackRates,
		].every((table) =>
			Object.keys(table ?? {}).every((key) => keys.includes(key)),
		) &&
		new Set(assignments.map(([, value]) => value)).size === assignments.length
	);
}

const trackOrder = {
	streamKeys: z.array(z.string().min(1)).min(1),
	primaryVideo: z.boolean(),
};
export const tsTransportPayloadSchema = z.strictObject({
	...trackOrder,
	settings: tsMuxingConfigurationSchema,
});
export const broadcastTransportPayloadSchema = z.strictObject({
	...trackOrder,
	settings: broadcastTsMuxingConfigurationSchema,
	subtitleKeys: z.array(trackKey).nonempty().optional(),
	audioLanguages: z.record(trackKey, z.string().regex(/^[a-z]{3}$/)).optional(),
});
export type TsTransportPayload = z.infer<typeof tsTransportPayloadSchema>;
export type BroadcastTransportPayload = z.infer<
	typeof broadcastTransportPayloadSchema
>;

function configuredTrackPids(
	settings: PidSettings,
	streamKeys: readonly string[],
	streamIds: readonly string[],
) {
	if (streamKeys.length !== streamIds.length)
		throw new Error("Transport stream settings do not match the muxing tracks");
	const pids = new Map(Object.entries(settings.streamPids ?? {}));
	return streamIds.map((streamId, index) => {
		const key = streamKeys[index];
		return { streamId, pid: key === undefined ? undefined : pids.get(key) };
	});
}

export function tsWireConfiguration(
	{ settings, streamKeys, primaryVideo }: TsTransportPayload,
	streamIds: readonly string[],
) {
	const { programNumber, pmtPid, pcrPid, pcrInterval } = settings;
	const tracks = configuredTrackPids(settings, streamKeys, streamIds);
	const withPid = (
		track: (typeof tracks)[number],
	): track is { streamId: string; pid: number } => track.pid !== undefined;
	const videoStreams = primaryVideo ? tracks.slice(0, 1).filter(withPid) : [];
	const audioStreams = tracks.slice(primaryVideo ? 1 : 0).filter(withPid);
	return {
		...(programNumber !== undefined && { programNumber }),
		...(pmtPid !== undefined && { pmt: { pid: pmtPid } }),
		...((pcrPid !== undefined || pcrInterval !== undefined) && {
			pcr: {
				...(pcrPid !== undefined && { pid: pcrPid }),
				...(pcrInterval !== undefined && { interval: pcrInterval }),
			},
		}),
		...(videoStreams.length > 0 && { videoStreams }),
		...(audioStreams.length > 0 && { audioStreams }),
	};
}

export function broadcastTsWireConfiguration(
	streamIds: readonly string[],
	primaryVideo: boolean,
	configuration?: BroadcastTransportPayload,
) {
	const {
		programNumber = BROADCAST_TS_PROGRAM_DEFAULTS.programNumber,
		pmtPid = BROADCAST_TS_PROGRAM_DEFAULTS.pidForPMT,
		pcrInterval,
		streamPids: _streamPids,
		trackAlignPes,
		trackSettings,
		subtitleTrackRates,
		insertProgramClockRefOnPes,
		...transport
	} = configuration?.settings ?? {};
	const tracks = configuration
		? configuredTrackPids(
				configuration.settings,
				configuration.streamKeys,
				streamIds,
			)
		: streamIds.map((streamId) => ({ streamId, pid: undefined }));
	const subtitleKeys = new Set(configuration?.subtitleKeys);
	const rates = new Map(Object.entries(subtitleTrackRates ?? {}));
	const trackSettingsByKey = new Map(Object.entries(trackSettings ?? {}));
	const alignPesByKey = new Map(Object.entries(trackAlignPes ?? {}));
	const languageByKey = new Map(
		Object.entries(configuration?.audioLanguages ?? {}),
	);
	const videoStreams = [];
	const audioStreams = [];
	const subtitleStreams = [];
	for (const [index, { streamId, pid }] of tracks.entries()) {
		const key = configuration?.streamKeys[index] ?? "";
		const base = {
			streamId,
			...(pid !== undefined && { packetIdentifier: pid }),
		};
		if (subtitleKeys.has(key)) {
			const rate = rates.get(key);
			subtitleStreams.push({ ...base, ...(rate !== undefined && { rate }) });
			continue;
		}
		const alignPes = alignPesByKey.get(key);
		const av = {
			...base,
			...(alignPes !== undefined && { alignPes }),
			...trackSettingsByKey.get(key),
		};
		if (index === 0 && primaryVideo) {
			videoStreams.push(av);
		} else {
			const language = languageByKey.get(key);
			audioStreams.push({ ...av, ...(language && { language }) });
		}
	}
	return {
		program: {
			programNumber,
			pidForPMT: pmtPid,
			...(insertProgramClockRefOnPes !== undefined && {
				insertProgramClockRefOnPes,
			}),
			...(pcrInterval !== undefined && {
				programClockRefInterval: pcrInterval,
			}),
		},
		...(Object.keys(transport).length > 0 && { transport }),
		...(videoStreams.length > 0 && { videoStreams }),
		...(audioStreams.length > 0 && { audioStreams }),
		...(subtitleStreams.length > 0 && { subtitleStreams }),
	};
}
