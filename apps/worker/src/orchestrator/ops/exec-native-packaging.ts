import {
	aesKeyFileUriSchema,
	broadcastTransportPayloadSchema,
	type CompiledOperation,
	CREDENTIAL_PROVIDER_SHAPES,
	mpegAudioChannelLayoutSchema,
	playReadyAdditionalInformationSchema,
} from "@bitovp/core";
import type { StepResult } from "../executor";
import {
	destinationOf,
	type ExecStepContext,
	num,
	optNum,
	optStr,
	refId,
	refIdList,
	str,
} from "./exec-shared";

export async function executeNativePackagingStep(
	op: CompiledOperation,
	{ ctx, request }: ExecStepContext,
): Promise<StepResult> {
	const p = op.payload;
	let broadcastPrimaryVideo: boolean | undefined;
	if (op.kind === "CREATE_MUXING_BROADCAST_TS") {
		if (typeof p.broadcastPrimaryVideo === "boolean") {
			broadcastPrimaryVideo = p.broadcastPrimaryVideo;
		} else {
			const codec = ctx.vodRenditionCodecs?.get(str(op.refs.streamId));
			if (!codec)
				throw new Error("Broadcast TS needs a recorded primary rendition.");
			broadcastPrimaryVideo = codec === "H264";
		}
	}
	const apply = async () => {
		switch (op.kind) {
			case "CREATE_CODEC_MP3":
			case "CREATE_CODEC_H262":
				return ctx.sdk.createNativeDeliveryCodec({
					kind: op.kind === "CREATE_CODEC_H262" ? "H262" : "MP3",
					name: optStr(p.name),
					bitrate: num(p.bitrate, 0),
					rate: optNum(p.rate),
					...(op.kind === "CREATE_CODEC_MP3" && {
						channelLayout: mpegAudioChannelLayoutSchema
							.optional()
							.parse(p.channelLayout),
					}),
					width: optNum(p.width),
					height: optNum(p.height),
					profile: optStr(p.profile),
				});
			case "CREATE_MUXING_BROADCAST_TS":
			case "CREATE_MUXING_MP3":
			case "CREATE_MUXING_MXF":
			case "CREATE_MUXING_PACKED_AUDIO":
			case "CREATE_MUXING_SEGMENTED_RAW":
				return ctx.sdk.createNativeMuxing(refId(op, ctx, "encodingId"), {
					kind: op.kind.slice("CREATE_MUXING_".length),
					streamId: refId(op, ctx, "streamId"),
					additionalStreamIds: refIdList(op, ctx, "additionalStreamIds"),
					streamConditionsMode: optStr(p.streamConditionsMode),
					destination: destinationOf(op, ctx),
					name: optStr(p.name),
					filename: optStr(p.filename),
					segmentLength: optNum(p.segmentLength),
					segmentNaming: optStr(p.segmentNaming),
					segmentNamingTemplate: optStr(p.segmentNamingTemplate),
					startOffset: optNum(p.startOffset),
					broadcastPrimaryVideo,
					transportStream: broadcastTransportPayloadSchema
						.optional()
						.parse(p.transportStream),
				});
			case "CREATE_DRM_TYPED": {
				const progressiveTsAes =
					p.drmKind === "AES" && p.muxingKind === "PROGRESSIVE_TS";
				if (progressiveTsAes && p.iv !== undefined && p.iv !== "") {
					throw new Error("Progressive TS AES requires the IV to be omitted");
				}
				const keyFileUri =
					p.drmKind === "AES"
						? aesKeyFileUriSchema.parse(p.keyFileUri)
						: undefined;
				const credential = await ctx.resolveCredential(str(p.credentialId));
				const material = (() => {
					if (p.drmKind === "PLAYREADY" && p.keySource === "KEY_SEED") {
						const parsed =
							CREDENTIAL_PROVIDER_SHAPES.DRM_PLAYREADY_KEY_SEED.secret.safeParse(
								credential.secret,
							);
						if (
							credential.provider !== "DRM_PLAYREADY_KEY_SEED" ||
							!parsed.success
						)
							throw new Error("A valid vaulted PlayReady key seed is required");
						return { keySeed: parsed.data.keySeed };
					}
					const key = credential.secret.key;
					if (
						credential.provider !== "DRM_CENC" ||
						!key ||
						!/^[a-f0-9]{32}$/i.test(key) ||
						key.toLowerCase() === optStr(p.kid)?.toLowerCase()
					)
						throw new Error(
							"A valid vaulted DRM key distinct from its key ID is required",
						);
					return { key };
				})();
				const destination = destinationOf(op, ctx);
				if (!destination)
					throw new Error("A DRM output destination is required");
				return ctx.sdk.createTypedMuxingDrm(
					refId(op, ctx, "encodingId"),
					refId(op, ctx, "muxingId"),
					{
						muxingKind: str(p.muxingKind),
						kind: str(p.drmKind),
						destination,
						name: optStr(p.name),
						description: optStr(p.description),
						...material,
						kid: optStr(p.kid),
						pssh: optStr(p.pssh),
						laUrl: optStr(p.laUrl),
						iv: progressiveTsAes ? undefined : optStr(p.iv),
						keyFileUri,
						method: optStr(p.method),
						additionalInformation:
							p.drmKind === "PLAYREADY"
								? playReadyAdditionalInformationSchema
										.optional()
										.parse(p.additionalInformation)
								: undefined,
					},
				);
			}
			case "CREATE_PROGRESSIVE_TS_ID3":
				return ctx.sdk.createProgressiveTsId3(
					refId(op, ctx, "encodingId"),
					refId(op, ctx, "muxingId"),
					{
						format: str(p.format),
						positionMode: str(p.positionMode),
						time: optNum(p.time),
						frame: optNum(p.frame),
						frameId: optStr(p.frameId),
						bytes: optStr(p.bytes),
						text: optStr(p.text),
					},
				);
			default:
				throw new Error("Unsupported packaging operation");
		}
	};
	const resourceId = await apply();
	return {
		resourceId,
		request:
			broadcastPrimaryVideo === undefined
				? request
				: { ...request, broadcastPrimaryVideo },
		response: { id: resourceId },
	};
}
