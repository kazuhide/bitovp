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
	trackAlignPes: z.record(z.string().min(1).max(128), z.boolean()).optional(),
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
	Pick<BroadcastTsMuxingConfiguration, "trackAlignPes">;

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
	if (
		streamPids === settings.streamPids &&
		trackAlignPes === settings.trackAlignPes
	)
		return settings;
	const next = {
		...settings,
		streamPids,
		...("trackAlignPes" in settings && { trackAlignPes }),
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
		Object.keys(settings.trackAlignPes ?? {}).every((key) =>
			keys.includes(key),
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
		insertProgramClockRefOnPes,
		...transport
	} = configuration?.settings ?? {};
	const tracks = configuration
		? configuredTrackPids(
				configuration.settings,
				configuration.streamKeys,
				streamIds,
			).map(({ streamId, pid }, index) => {
				const alignPes = trackAlignPes?.[configuration.streamKeys[index] ?? ""];
				return {
					streamId,
					...(pid !== undefined && { packetIdentifier: pid }),
					...(alignPes !== undefined && { alignPes }),
				};
			})
		: streamIds.map((streamId) => ({ streamId }));
	const videoStreams = primaryVideo ? tracks.slice(0, 1) : [];
	const audioStreams = tracks.slice(primaryVideo ? 1 : 0);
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
	};
}
