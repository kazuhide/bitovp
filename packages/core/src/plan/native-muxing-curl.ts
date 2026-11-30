import { z } from "zod";
import { REDACTED } from "../crypto/url-userinfo";
import { broadcastTsConfiguration } from "./muxing-streams";
import type { StepLogEntry } from "./steplog";
import {
	broadcastTransportPayloadSchema,
	tsTransportPayloadSchema,
	tsWireConfiguration,
} from "./transport-stream";

const nativeMuxingTypes = new Map([
	["CREATE_MUXING_BROADCAST_TS", "BROADCAST_TS"],
	["CREATE_MUXING_MP3", "MP3"],
	["CREATE_MUXING_MXF", "MXF"],
	["CREATE_MUXING_PACKED_AUDIO", "PACKED_AUDIO"],
	["CREATE_MUXING_SEGMENTED_RAW", "SEGMENTED_RAW"],
]);

const acl = z.enum(["PRIVATE", "PUBLIC_READ"]);
const outputPath = z.string().refine((value) => !value.includes(REDACTED));
const muxingRequest = z.object({
	refs: z.object({
		encodingId: z.uuid(),
		streamId: z.uuid(),
		additionalStreamIds: z.array(z.uuid()).optional(),
		outputId: z.uuid().optional(),
		mirrorOutputIds: z.array(z.uuid()).optional(),
	}),
	name: z.string().optional(),
	filename: z.string().min(1).optional(),
	segmentLength: z.number().positive().optional(),
	segmentNaming: z.string().min(1).optional(),
	segmentNamingTemplate: z.string().min(1).optional(),
	minimumSegmentLength: z.number().min(0).optional(),
	startOffset: z.number().nonnegative().optional(),
	streamConditionsMode: z.enum(["DROP_MUXING", "DROP_STREAM"]).optional(),
	broadcastPrimaryVideo: z.boolean().optional(),
	transportStream: z.unknown().optional(),
	outputPath: outputPath.optional(),
	acl: acl.optional(),
	mirrorOutputPaths: z.array(outputPath).optional(),
	mirrorOutputAcls: z.array(acl.nullable()).optional(),
});

function wireOutput(
	outputId: string,
	path: string,
	permission?: z.infer<typeof acl> | null,
) {
	return {
		outputId,
		outputPath: path,
		...(permission ? { acl: [{ permission }] } : {}),
	};
}

function refCount(value: string | string[] | undefined): number {
	return typeof value === "string" ? 1 : (value?.length ?? 0);
}

/** Rebuild the SDK body from the saved dispatch fields and resolved provider IDs. */
export function nativeMuxingCurlSnapshot(entry: StepLogEntry) {
	const ts =
		entry.kind === "CREATE_MUXING_TS" &&
		(entry.payload.transportStream !== undefined ||
			entry.payload.startOffset !== undefined ||
			entry.payload.minimumSegmentLength !== undefined ||
			entry.payload.streamConditionsMode !== undefined);
	const subtitle =
		(entry.kind === "CREATE_MUXING_TEXT" ||
			entry.kind === "CREATE_MUXING_CHUNKED_TEXT") &&
		(entry.payload.startOffset !== undefined ||
			entry.payload.segmentNamingTemplate !== undefined);
	const type = ts
		? "TS"
		: subtitle
			? entry.kind.slice("CREATE_MUXING_".length)
			: nativeMuxingTypes.get(entry.kind);
	if (!type) return undefined;
	const parsed = muxingRequest.safeParse(entry.request);
	if (!parsed.success) return false;
	const request = parsed.data;
	const { refs } = request;
	const extraStreams = refs.additionalStreamIds ?? [];
	const mirrors = refs.mirrorOutputIds ?? [];
	if (
		extraStreams.length !== refCount(entry.refs.additionalStreamIds) ||
		mirrors.length !== refCount(entry.refs.mirrorOutputIds) ||
		Boolean(refs.outputId) !== Boolean(entry.refs.outputId)
	)
		return false;

	const { outputId } = refs;
	const path = request.outputPath;
	if (
		(outputId && path === undefined) ||
		(!outputId && ((!ts && type !== "PACKED_AUDIO") || mirrors.length > 0))
	)
		return false;
	const packedAudio = type === "PACKED_AUDIO";
	const segmented =
		ts || packedAudio || type === "SEGMENTED_RAW" || type === "CHUNKED_TEXT";
	const broadcast = type === "BROADCAST_TS";
	const primaryVideo = request.broadcastPrimaryVideo;
	const plannedPrimaryVideo = entry.payload.broadcastPrimaryVideo;
	const broadcastTransport = broadcast
		? broadcastTransportPayloadSchema
				.optional()
				.safeParse(request.transportStream)
		: undefined;
	const tsTransport = ts
		? tsTransportPayloadSchema.optional().safeParse(request.transportStream)
		: undefined;
	if (broadcastTransport?.success === false || tsTransport?.success === false)
		return false;
	const transport = broadcastTransport?.data ?? tsTransport?.data;
	if (
		(segmented &&
			(request.segmentLength === undefined ||
				(!request.segmentNaming &&
					!(
						(ts || packedAudio || subtitle) &&
						request.segmentNamingTemplate
					)))) ||
		(!segmented && !request.filename) ||
		Boolean(transport) !== (entry.payload.transportStream !== undefined) ||
		entry.payload.streamConditionsMode !== request.streamConditionsMode ||
		(transport && transport.streamKeys.length !== 1 + extraStreams.length) ||
		(ts &&
			(entry.payload.minimumSegmentLength !== request.minimumSegmentLength ||
				entry.payload.startOffset !== request.startOffset)) ||
		((packedAudio || subtitle) &&
			(entry.payload.segmentNamingTemplate !== request.segmentNamingTemplate ||
				entry.payload.startOffset !== request.startOffset)) ||
		(broadcast &&
			plannedPrimaryVideo !== undefined &&
			plannedPrimaryVideo !== primaryVideo) ||
		(broadcast && entry.payload.segmentLength !== request.segmentLength)
	)
		return false;
	const streamIds = [refs.streamId, ...extraStreams];
	return {
		refs: { encodingId: refs.encodingId },
		request: {
			type,
			name: request.name,
			...(request.streamConditionsMode && {
				streamConditionsMode: request.streamConditionsMode,
			}),
			streams: streamIds.map((streamId) => ({ streamId })),
			// Older Broadcast TS dispatches omitted configuration entirely.
			...(broadcast &&
				primaryVideo !== undefined && {
					configuration: broadcastTsConfiguration(
						streamIds,
						primaryVideo,
						broadcastTransport?.data,
					),
				}),
			...(tsTransport?.data && {
				configuration: tsWireConfiguration(tsTransport.data, streamIds),
			}),
			...(outputId &&
				path !== undefined && {
					outputs: [
						wireOutput(outputId, path, request.acl),
						...mirrors.map((id, i) =>
							wireOutput(
								id,
								request.mirrorOutputPaths?.[i] ?? path,
								request.mirrorOutputAcls
									? request.mirrorOutputAcls[i]
									: request.acl,
							),
						),
					],
				}),
			...(segmented
				? {
						segmentLength: request.segmentLength,
						...(ts
							? {
									...(request.segmentNamingTemplate
										? { segmentNamingTemplate: request.segmentNamingTemplate }
										: { segmentNaming: request.segmentNaming }),
									minimumSegmentLength: request.minimumSegmentLength,
									startOffset: request.startOffset,
								}
							: packedAudio || subtitle
								? {
										...(request.segmentNamingTemplate
											? { segmentNamingTemplate: request.segmentNamingTemplate }
											: { segmentNaming: request.segmentNaming }),
										startOffset: request.startOffset,
									}
								: { segmentNaming: request.segmentNaming }),
					}
				: {
						filename: request.filename,
						...(broadcast && { segmentLength: request.segmentLength }),
						...(subtitle && { startOffset: request.startOffset }),
					}),
		},
	};
}
