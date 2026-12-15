import { z } from "zod";
import { PROVIDER_EVENT_TYPES } from "../live/heartbeat-events";

function object(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

/** Observed ES 2.281 / EMS 0.48 envelope. This parser does not verify its signature. */
export function parseHeartbeatEnvelope(body: unknown) {
	const raw = object(body);
	const encoding = object(raw?.encoding);
	const value = object(raw?.value);
	if (
		raw?.eventType !== "LIVE_ENCODING_HEARTBEAT" ||
		typeof raw.webhookId !== "string" ||
		!UUID.test(raw.webhookId) ||
		typeof encoding?.id !== "string" ||
		!UUID.test(encoding.id) ||
		!value
	) {
		return null;
	}
	return { webhookId: raw.webhookId, encodingId: encoding.id, value };
}

const number = z.number().nonnegative().optional().catch(undefined);
const text = z.string().min(1).optional().catch(undefined);
const time = z.iso.datetime({ offset: true }).optional().catch(undefined);

function observations<T>(schema: z.ZodType<T>, cap: number) {
	return z
		.array(z.unknown())
		.max(cap)
		.transform((values) => {
			const parsed = values.flatMap((value) => {
				const item = schema.safeParse(value);
				return item.success ? [item.data] : [];
			});
			// A list of invalid entries is unavailable, not an observed empty list.
			return parsed.length || values.length === 0 ? parsed : undefined;
		})
		.optional()
		.catch(undefined);
}

const streamObservation = z.object({
	// Only an absent type can use the legacy video heuristic. observations()
	// skips individual unsupported tracks without discarding valid neighbours.
	mediaType: z.preprocess((value) => {
		if (value == null) return undefined;
		if (typeof value !== "string") return value;
		const upper = value.toUpperCase();
		return value === value.toLowerCase() ? value : upper;
	}, z.enum(["VIDEO", "AUDIO", "video", "audio"]).optional()),
	streamId: text,
	codec: text,
	width: number,
	height: number,
	rate: number,
	fps: number,
	frameRate: number,
	bitrate: number,
	incomingBitrate: number,
	sampleRate: number,
	samplingRate: number,
	aspectRatio: z.union([z.string(), z.number()]).optional().catch(undefined),
	numberOfAudioChannels: number,
	audioChannelFormat: text,
	// Preserve legacy audio hints so a Push sample is classified like a Poll.
	channels: number,
	channelLayout: text,
	keyFrameIntervalAvg: number,
	keyFrameIntervalMax: number,
	keyFrameIntervalAvgLastMinute: number,
	keyFrameIntervalMaxLastMinute: number,
});
const manifestUpdate = z.object({
	manifestUpdateWallClockTime: time,
	latestMediaPresentationTime: text,
	manifestUpdateLatency: z.number().optional().catch(undefined),
});
const manifestObservation = z
	.object({
		manifestId: text,
		manifestUpdates: observations(manifestUpdate, 1_000),
	})
	.refine((manifest) => manifest.manifestUpdates !== undefined);
const eventType = z.enum(PROVIDER_EVENT_TYPES).optional().catch(undefined);
const eventObservation = z
	.object({
		time,
		timestamp: time,
		type: eventType,
		eventType,
		message: z.string().nullable().optional().catch(undefined),
		details: z
			.object({
				eventType,
				message: z.string().nullable().optional().catch(undefined),
			})
			.optional()
			.catch(undefined),
	})
	.refine(
		(event) =>
			(event.details?.eventType ?? event.eventType ?? event.type) !== undefined,
	)
	.transform((event) => ({
		...(event.time || event.timestamp
			? { time: event.time ?? event.timestamp }
			: {}),
		details: {
			eventType: event.details?.eventType ?? event.eventType ?? event.type,
			...(event.details?.message !== undefined || event.message !== undefined
				? { message: event.details?.message ?? event.message ?? null }
				: {}),
		},
	}));
const heartbeatEvidence = z.object({
	timestamp: z.iso.datetime({ offset: true }),
	ingest: z
		.object({
			status: z
				.enum([
					"CONNECTED",
					"DISCONNECTED",
					"WAITING_FOR_FIRST_CONNECT",
					"ERROR",
					"UNKNOWN",
					"HEALTHY",
				])
				.optional()
				.catch(undefined),
			healthy: z.boolean().optional().catch(undefined),
			streams: observations(streamObservation, 100),
			droppedPacketsVideo: number,
			droppedPacketsAudio: number,
			corruptPacketsVideo: number,
			corruptPacketsAudio: number,
		})
		.optional()
		.catch(undefined),
	output: z
		.object({
			manifests: z
				.object({
					hls: observations(manifestObservation, 100),
				})
				.optional()
				.catch(undefined),
			segments: z
				.object({
					totalProcessingStatsMs: z
						.object({
							mean: number,
							min: number,
							max: number,
							median: number,
						})
						.optional()
						.catch(undefined),
				})
				.optional()
				.catch(undefined),
		})
		.optional()
		.catch(undefined),
	events: observations(eventObservation, 1_000),
});

/** Select usable, shape-checked evidence from a signature-verified Push value. */
export function parsePushHeartbeatEvidence(value: unknown) {
	const parsed = heartbeatEvidence.safeParse(value);
	if (!parsed.success) return null;
	const { ingest, output, events, timestamp } = parsed.data;
	const ingestMeasured =
		(ingest?.status !== undefined && ingest.status !== "UNKNOWN") ||
		ingest?.healthy !== undefined ||
		ingest?.droppedPacketsVideo !== undefined ||
		ingest?.droppedPacketsAudio !== undefined ||
		ingest?.corruptPacketsVideo !== undefined ||
		ingest?.corruptPacketsAudio !== undefined ||
		ingest?.streams?.some(
			({ mediaType, streamId, channels, channelLayout, ...metrics }) =>
				Object.values(metrics).some((metric) => metric !== undefined),
		);
	const outputMeasured =
		output?.manifests?.hls?.some((manifest) =>
			manifest.manifestUpdates?.some(
				(update) => update.manifestUpdateWallClockTime,
			),
		) ||
		Object.values(output?.segments?.totalProcessingStatsMs ?? {}).some(
			(stat) => stat !== undefined,
		);
	if (!ingestMeasured && !outputMeasured && !events?.length) return null;
	return {
		timestamp,
		...(ingestMeasured ? { ingest } : {}),
		...(outputMeasured ? { output } : {}),
		...(events !== undefined ? { events } : {}),
	};
}
