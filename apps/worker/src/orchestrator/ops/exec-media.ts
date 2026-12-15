/**
 *  half 2: the media cases of executor.ts' 84-case switch,
 * moved VERBATIM. executor.ts keeps every case LABEL (grouped, so its
 * `never` default still proves exhaustiveness and the freeze scan still
 * reads all 84) and dispatches here; this switch narrows the same way the
 * monolithic one did. The default is unreachable by construction.
 */
import type { CompiledOperation } from "@bitovp/core";
import {
	encodingSupplementSchema,
	filterParameters,
	mediaFilterSchema,
	streamConditionSchema,
	streamSelectionModeSchema,
	trackMetadataSchema,
	tsTransportPayloadSchema,
} from "@bitovp/core";
import type { StepResult } from "../executor";
import type { ExecStepContext } from "./exec-shared";
import {
	destinationOf,
	num,
	numList,
	optBool,
	optNum,
	optRefId,
	optStr,
	refId,
	refIdList,
	str,
} from "./exec-shared";
import { signWatermarkImage } from "./watermark-image";

export async function executeMediaStep(
	op: CompiledOperation,
	ec: ExecStepContext,
): Promise<StepResult> {
	const { ctx, request } = ec;
	const p = op.payload;
	switch (op.kind) {
		case "CREATE_INGEST_INPUT_STREAM": {
			const encodingId = refId(op, ctx, "encodingId");
			const captured = await ctx.captureIngestInput?.({
				operation: op,
				encodingId,
			});
			if (p.requireIntakeQcCapture === true && !captured)
				throw new Error("INPUT_QC_CAPTURE_REQUIRED");
			if (p.requireAudioCapture === true && !captured)
				throw new Error("AUDIO_COPY_INPUT_UNVERIFIED");
			const resourceId = await ctx.sdk.createIngestInputStream(encodingId, {
				inputId: captured?.inputId ?? refId(op, ctx, "inputId"),
				inputPath: captured?.inputPath ?? str(p.inputPath),
				selectionMode: str(p.selectionMode),
				position: num(p.position, 0),
			});
			return {
				resourceId,
				request:
					(p.requireAudioCapture || p.requireIntakeQcCapture) && captured
						? {
								inputPath: captured.inputPath,
								inputId: captured.inputId,
								selectionMode: p.selectionMode,
								position: p.position,
								refs: { encodingId },
							}
						: request,
				response: {
					id: resourceId,
					...(captured
						? {
								inputReceiptId: captured.inputReceiptId,
								providerInputId: captured.inputId,
							}
						: {}),
				},
			};
		}

		case "CREATE_BURN_IN_SRT": {
			const resourceId = await ctx.sdk.createBurnInSrt(
				refId(op, ctx, "encodingId"),
				refId(op, ctx, "streamId"),
				{
					inputId: refId(op, ctx, "inputId"),
					inputPath: str(p.inputPath),
					characterEncoding: str(p.characterEncoding),
				},
			);
			return { resourceId, request, response: { id: resourceId } };
		}
		case "CREATE_FILE_INPUT_STREAM": {
			const resourceId = await ctx.sdk.createFileInputStream(
				refId(op, ctx, "encodingId"),
				{
					inputId: refId(op, ctx, "inputId"),
					inputPath: str(p.inputPath),
					fileType: str(p.fileType),
				},
			);
			return { resourceId, request, response: { id: resourceId } };
		}

		case "CREATE_DOLBY_ATMOS_INPUT_STREAM": {
			const resourceId = await ctx.sdk.createDolbyAtmosInputStream(
				refId(op, ctx, "encodingId"),
				{
					inputId: refId(op, ctx, "inputId"),
					inputPath: str(p.inputPath),
					inputFormat: str(p.inputFormat),
				},
			);
			return { resourceId, request, response: { id: resourceId } };
		}

		case "CREATE_DOLBY_VISION_INPUT_STREAM": {
			const resourceId = await ctx.sdk.createDolbyVisionInputStream(
				refId(op, ctx, "encodingId"),
				{
					inputId: refId(op, ctx, "inputId"),
					videoInputPath: str(p.videoInputPath),
					metadataInputPath: optStr(p.metadataInputPath),
				},
			);
			return { resourceId, request, response: { id: resourceId } };
		}

		case "CREATE_CEA608_INPUT_STREAM":
		case "CREATE_CEA708_INPUT_STREAM":
		case "CREATE_DVB_SUBTITLE_INPUT_STREAM": {
			const encodingId = refId(op, ctx, "encodingId");
			const source = {
				inputId: refId(op, ctx, "inputId"),
				inputPath: str(p.inputPath),
			};
			let resourceId: string;
			if (op.kind === "CREATE_CEA608_INPUT_STREAM") {
				if (p.channel !== "CC1" && p.channel !== "CC3")
					throw new Error("CEA-608 requires channel CC1 or CC3");
				resourceId = await ctx.sdk.createCea608InputStream(encodingId, {
					...source,
					channel: p.channel,
				});
			} else if (op.kind === "CREATE_CEA708_INPUT_STREAM") {
				const channel = p.channel;
				if (
					channel !== undefined &&
					(typeof channel !== "number" ||
						!Number.isInteger(channel) ||
						channel < 1 ||
						channel > 63)
				)
					throw new Error("CEA-708 service must be between 1 and 63");
				resourceId = await ctx.sdk.createCea708InputStream(encodingId, {
					...source,
					...(channel !== undefined ? { channel } : {}),
				});
			} else {
				const { selectionMode, position } = p;
				if (
					selectionMode !== "AUTO" &&
					selectionMode !== "POSITION_ABSOLUTE" &&
					selectionMode !== "SUBTITLE_RELATIVE"
				)
					throw new Error("Invalid DVB subtitle selection mode");
				if (
					position !== undefined &&
					(selectionMode === "AUTO" ||
						typeof position !== "number" ||
						!Number.isInteger(position) ||
						position < 0 ||
						position > 2147483647)
				)
					throw new Error("Invalid DVB subtitle position");
				resourceId = await ctx.sdk.createDvbSubtitleInputStream(encodingId, {
					...source,
					selectionMode,
					...(position !== undefined ? { position } : {}),
				});
			}
			return { resourceId, request, response: { id: resourceId } };
		}
		case "CREATE_HDR10_PLUS_INPUT_STREAM": {
			const selectionMode = str(p.selectionMode);
			if (
				selectionMode !== "AUTO" &&
				selectionMode !== "POSITION_ABSOLUTE" &&
				selectionMode !== "VIDEO_RELATIVE"
			) {
				throw new Error(`Invalid HDR10+ selection mode: ${selectionMode}`);
			}
			const resourceId = await ctx.sdk.createHdr10PlusInputStream(
				refId(op, ctx, "encodingId"),
				{
					inputId: refId(op, ctx, "inputId"),
					videoInputPath: str(p.videoInputPath),
					metadataInputPath: str(p.metadataInputPath),
					selectionMode,
					...(selectionMode !== "AUTO" && p.position !== undefined
						? { position: num(p.position, 0) }
						: {}),
				},
			);
			return { resourceId, request, response: { id: resourceId } };
		}

		case "CREATE_DOLBY_VISION_METADATA_INPUT_STREAM": {
			const resourceId = await ctx.sdk.createDolbyVisionMetadataInputStream(
				refId(op, ctx, "encodingId"),
				{
					inputId: refId(op, ctx, "inputId"),
					inputPath: str(p.inputPath),
				},
			);
			return { resourceId, request, response: { id: resourceId } };
		}

		case "CREATE_TRIMMING_TIME_BASED": {
			const resourceId = await ctx.sdk.createTimeBasedTrimmingInputStream(
				refId(op, ctx, "encodingId"),
				{
					inputStreamId: refId(op, ctx, "inputStreamId"),
					offset: optNum(p.offset),
					duration: optNum(p.duration),
				},
			);
			return { resourceId, request, response: { id: resourceId } };
		}

		case "CREATE_TRIMMING_TIMECODE_TRACK": {
			const resourceId = await ctx.sdk.createTimecodeTrackTrimmingInputStream(
				refId(op, ctx, "encodingId"),
				{
					inputStreamId: refId(op, ctx, "inputStreamId"),
					startTimeCode: optStr(p.startTimeCode),
					endTimeCode: optStr(p.endTimeCode),
				},
			);
			return { resourceId, request, response: { id: resourceId } };
		}

		case "CREATE_TRIMMING_H264_PICTURE_TIMING": {
			const resourceId =
				await ctx.sdk.createH264PictureTimingTrimmingInputStream(
					refId(op, ctx, "encodingId"),
					{
						inputStreamId: refId(op, ctx, "inputStreamId"),
						startPicTiming: optStr(p.startPicTiming),
						endPicTiming: optStr(p.endPicTiming),
					},
				);
			return { resourceId, request, response: { id: resourceId } };
		}

		case "CREATE_AUDIO_MIX_INPUT_STREAM": {
			const channels = p.audioMixChannels as Array<{
				sourceRef: string;
				outputChannelType: string;
				outputChannelNumber?: number;
				sourceChannels: Array<{
					type: string;
					channelNumber?: number;
					gain?: number;
				}>;
			}>;
			const resourceId = await ctx.sdk.createAudioMixInputStream(
				refId(op, ctx, "encodingId"),
				{
					...(p.channelLayout === undefined
						? {}
						: { channelLayout: str(p.channelLayout) }),
					audioMixChannels: channels.map(({ sourceRef, ...c }) => ({
						...c,
						inputStreamId: refId(op, ctx, sourceRef),
					})),
				},
			);
			return { resourceId, request, response: { id: resourceId } };
		}
		case "CREATE_CONCATENATION_INPUT_STREAM": {
			// Each source carries `sourceRef` naming the refs key holding its
			// resolved input-stream id (compiler zip contract); order is the
			// payload order, mirrored into ConcatenationInputConfiguration[].
			const rawSources = Array.isArray(p.sources) ? p.sources : [];
			const sources = rawSources.map((entry) => {
				const s = (entry ?? {}) as {
					sourceRef?: unknown;
					isMain?: unknown;
					position?: unknown;
					paddingBefore?: unknown;
					paddingAfter?: unknown;
					aspectMode?: unknown;
				};
				const padding = (value: unknown) => {
					if (!value || typeof value !== "object") {
						return undefined;
					}
					const seq = value as { duration?: unknown; unit?: unknown };
					return {
						duration: num(seq.duration, 0),
						unit: optStr(seq.unit),
					};
				};
				return {
					inputStreamId: refId(op, ctx, str(s.sourceRef)),
					isMain: optBool(s.isMain),
					position: optNum(s.position),
					paddingBefore: padding(s.paddingBefore),
					paddingAfter: padding(s.paddingAfter),
					aspectMode: optStr(s.aspectMode),
				};
			});
			const resourceId = await ctx.sdk.createConcatenationInputStream(
				refId(op, ctx, "encodingId"),
				{ sources },
			);
			return { resourceId, request, response: { id: resourceId } };
		}

		case "CREATE_STREAM": {
			// Live streams reference the input directly (refs.inputId + inputPath
			// + position); VOD/file streams reference a pre-built IngestInputStream
			// (refs.inputStreamId). Exactly one ref is present per op (C13).
			const resourceId = await ctx.sdk.createStream(
				refId(op, ctx, "encodingId"),
				{
					codecConfigId: refId(op, ctx, "codecConfigId"),
					metadata: trackMetadataSchema.optional().parse(p.metadata),
					inputStreamId: op.refs.inputStreamId
						? refId(op, ctx, "inputStreamId")
						: undefined,
					inputId: op.refs.inputId ? refId(op, ctx, "inputId") : undefined,
					inputPath: typeof p.inputPath === "string" ? p.inputPath : undefined,
					selectionMode: op.refs.inputId
						? streamSelectionModeSchema.optional().parse(p.selectionMode)
						: undefined,
					position: typeof p.position === "number" ? p.position : undefined,
					name: str(p.name),
					mode: str(p.mode),
					decodingErrorMode: optStr(p.decodingErrorMode),
					createQualityMetaData:
						typeof p.createQualityMetaData === "boolean"
							? p.createQualityMetaData
							: undefined,
					conditions:
						p.conditions === undefined
							? undefined
							: streamConditionSchema.parse(p.conditions),
					perTitleSettings: p.perTitleSettings as
						| Record<string, unknown>
						| undefined,
				},
			);
			return { resourceId, request, response: { id: resourceId } };
		}

		case "CREATE_STREAM_HDR_DOLBY_VISION": {
			const resourceId = await ctx.sdk.createDolbyVisionStreamHdr(
				refId(op, ctx, "encodingId"),
				refId(op, ctx, "streamId"),
				{
					profile: str(p.profile),
					metadataSource: str(p.metadataSource),
					metadataInputStreamId: optRefId(op, ctx, "metadataInputStreamId"),
				},
			);
			return { resourceId, request, response: { id: resourceId } };
		}

		case "CREATE_FILTER_ENHANCED_DEINTERLACE":
		case "CREATE_FILTER_CONFORM":
		case "CREATE_FILTER_INTERLACE":
		case "CREATE_FILTER_ENHANCED_WATERMARK":
		case "CREATE_FILTER_DOLBY_LOUDNESS":
		case "CREATE_FILTER_AUDIO_MIX":
		case "CREATE_FILTER_DENOISE_HQDN3D":
		case "CREATE_FILTER_UNSHARP":
		case "CREATE_FILTER_CROP":
		case "CREATE_FILTER_SCALE":
		case "CREATE_FILTER_ROTATE":
		case "CREATE_FILTER_WATERMARK":
		case "CREATE_FILTER_TEXT":
		case "CREATE_FILTER_AUDIO_VOLUME":
		case "CREATE_FILTER_EBU_R128_SINGLE_PASS": {
			const { imageInput, ...parameters } = p;
			const filter = mediaFilterSchema.parse({
				...parameters,
				key: "filter",
				kind: op.kind.replace("CREATE_FILTER_", ""),
			});
			if (
				filter.kind === "TEXT" &&
				filter.timecode !== undefined &&
				filter.rate === undefined
			)
				throw new Error("Text filter timecode requires a frame rate.");
			const payload = filterParameters(filter);
			if (filter.kind === "WATERMARK" || filter.kind === "ENHANCED_WATERMARK") {
				delete payload.inputKey;
				delete payload.imagePath;
				payload.image = await signWatermarkImage(
					imageInput,
					filter.imagePath,
					ctx.resolveCredential,
				);
			}
			const resourceId = await ctx.sdk.createMediaFilter(filter.kind, payload);
			return { resourceId, request, response: { id: resourceId } };
		}
		case "CREATE_FILTER_DEINTERLACE": {
			const resourceId = await ctx.sdk.createDeinterlaceFilter({
				...(typeof p.name === "string" ? { name: p.name } : {}),
				...(typeof p.description === "string"
					? { description: p.description }
					: {}),
				parity: str(p.parity),
				mode: str(p.mode),
				frameSelectionMode: str(p.frameSelectionMode),
				autoEnable: str(p.autoEnable),
			});
			return { resourceId, request, response: { id: resourceId } };
		}

		case "CREATE_STREAM_FILTERS": {
			// positions[i] pairs with filterIds[i] — compiler contract.
			const filterIds = refIdList(op, ctx, "filterIds") ?? [];
			const positions = numList(p.positions);
			if (filterIds.length !== positions.length) {
				throw new Error(
					`step "${op.step}" has ${filterIds.length} filters but ${positions.length} positions`,
				);
			}
			const filters = filterIds.map((id, i) => ({
				id,
				position: positions[i] as number,
			}));
			await ctx.sdk.createStreamFilters(
				refId(op, ctx, "encodingId"),
				refId(op, ctx, "streamId"),
				filters,
			);
			return { request, response: { attached: filters.length } };
		}

		case "CREATE_ENCODING_SUPPLEMENT": {
			const item = encodingSupplementSchema.parse(p.supplement);
			const resourceId = await ctx.sdk.createEncodingSupplement(
				refId(op, ctx, "encodingId"),
				item,
				{
					streamId: optRefId(op, ctx, "streamId"),
					inputId: optRefId(op, ctx, "inputId"),
					inputStreamId: optRefId(op, ctx, "inputStreamId"),
					destination: destinationOf(op, ctx),
				},
			);
			return {
				...(resourceId ? { resourceId } : {}),
				request:
					item.kind === "SCTE35_TRIGGER"
						? { encodingId: refId(op, ctx, "encodingId") }
						: request,
				response: resourceId ? { id: resourceId } : { accepted: true },
			};
		}

		case "CREATE_KEYFRAME": {
			const resourceId = await ctx.sdk.createKeyframe(
				refId(op, ctx, "encodingId"),
				{ time: num(p.time, 0) },
			);
			return { resourceId, request, response: { id: resourceId } };
		}

		case "CREATE_THUMBNAIL": {
			const destination = destinationOf(op, ctx);
			if (!destination) {
				throw new Error(`step "${op.step}" needs an output destination`);
			}
			const resourceId = await ctx.sdk.createThumbnail(
				refId(op, ctx, "encodingId"),
				refId(op, ctx, "streamId"),
				{
					height: optNum(p.height),
					width: optNum(p.width),
					aspectMode: optStr(p.aspectMode),
					interval: optNum(p.interval),
					pattern: str(p.pattern),
					unit: optStr(p.unit),
					positions: Array.isArray(p.positions)
						? numList(p.positions)
						: undefined,
					destination,
				},
			);
			return { resourceId, request, response: { id: resourceId } };
		}

		case "CREATE_SPRITE": {
			const destination = destinationOf(op, ctx);
			if (!destination) {
				throw new Error(`step "${op.step}" needs an output destination`);
			}
			const resourceId = await ctx.sdk.createSprite(
				refId(op, ctx, "encodingId"),
				refId(op, ctx, "streamId"),
				{
					width: optNum(p.width),
					height: optNum(p.height),
					distance: num(p.distance, 0),
					unit: str(p.unit),
					hTiles: optNum(p.hTiles),
					vTiles: optNum(p.vTiles),
					imagesPerFile: optNum(p.imagesPerFile),
					spriteName: optStr(p.spriteName),
					filename: str(p.filename),
					vttName: optStr(p.vttName),
					creationMode: optStr(p.creationMode),
					aspectMode: optStr(p.aspectMode),
					jpegConfig: p.jpegConfig as { quality: number } | undefined,
					name: optStr(p.name),
					destination,
				},
			);
			return { resourceId, request, response: { id: resourceId } };
		}

		case "CREATE_MUXING_CMAF": {
			const resourceId = await ctx.sdk.createCmafMuxing(
				refId(op, ctx, "encodingId"),
				{
					streamId: refId(op, ctx, "streamId"),
					streamConditionsMode: optStr(p.streamConditionsMode),
					segmentLength: num(p.segmentLength, 6),
					segmentNaming: optStr(p.segmentNaming),
					segmentNamingTemplate: optStr(p.segmentNamingTemplate),
					initSegmentName: optStr(p.initSegmentName),
					initSegmentNameTemplate: optStr(p.initSegmentNameTemplate),
					framesPerCmafChunk: optNum(p.framesPerCmafChunk),
					destination: destinationOf(op, ctx),
					name: optStr(p.name),
				},
			);
			return { resourceId, request, response: { id: resourceId } };
		}

		case "CREATE_MUXING_FMP4": {
			const resourceId = await ctx.sdk.createFmp4Muxing(
				refId(op, ctx, "encodingId"),
				{
					streamId: refId(op, ctx, "streamId"),
					streamConditionsMode: optStr(p.streamConditionsMode),
					segmentLength: num(p.segmentLength, 6),
					/*
					 * `optStr`, NOT `str` (WP-C6, 2026-09-02). Pinned on the TS and
					 * fMP4 arms — the only two whose schema carries
					 * `segmentNamingTemplate`; on WEBM/CHUNKED_TEXT it is
					 * defensive (those schemas default `segmentNaming` to a
					 * literal, so no template can reach them today). The
					 * compiler omits the literal whenever the plan
					 * carries a template, and `str` turned that absence into `""`
					 * — an EMPTY segmentNaming sent beside segmentNamingTemplate,
					 * which the SDK forbids ("If segmentNamingTemplate is set,
					 * segmentNaming must not be set"). The SDK's Mapper passes ""
					 * through and JSON.stringify keeps it. Every Akamai MSL
					 * template arm ever run (2026-08-21) went through this line.
					 */
					segmentNaming: optStr(p.segmentNaming),
					// Bitmovin expands {rand_chars:x} here and copies the result
					// into segmentNaming; the compiler sends only one of the two.
					segmentNamingTemplate: optStr(p.segmentNamingTemplate),
					initSegmentName: optStr(p.initSegmentName),
					initSegmentNameTemplate: optStr(p.initSegmentNameTemplate),
					minimumSegmentLength: optNum(p.minimumSegmentLength),
					ptsAlignMode: optStr(p.ptsAlignMode),
					writeDurationPerSample: optBool(p.writeDurationPerSample),
					destination: destinationOf(op, ctx),
					name: optStr(p.name),
					// C14: present in the payload only when ad markers are enabled.
					signalScte35AsEmsg: optBool(p.signalScte35AsEmsg),
				},
			);
			return { resourceId, request, response: { id: resourceId } };
		}

		case "CREATE_MUXING_PROGRESSIVE_TS": {
			const resourceId = await ctx.sdk.createProgressiveTsMuxing(
				refId(op, ctx, "encodingId"),
				{
					streamId: refId(op, ctx, "streamId"),
					// Same contract as the MP4 arm: absent on a single-stream file,
					// and a ref naming an uncreated step throws before the API call.
					additionalStreamIds: refIdList(op, ctx, "additionalStreamIds"),
					streamConditionsMode: optStr(p.streamConditionsMode),
					filename: str(p.filename),
					// `optNum`, never `num(…, default)`: an unset value must stay
					// unset so the encoder decides — this app has no measured
					// default to put in its place.
					segmentLength: optNum(p.segmentLength),
					startOffset: optNum(p.startOffset),
					destination: destinationOf(op, ctx),
					name: optStr(p.name),
				},
			);
			return { resourceId, request, response: { id: resourceId } };
		}

		case "CREATE_MUXING_PROGRESSIVE_MOV": {
			const resourceId = await ctx.sdk.createProgressiveMovMuxing(
				refId(op, ctx, "encodingId"),
				{
					streamId: refId(op, ctx, "streamId"),
					additionalStreamIds: refIdList(op, ctx, "additionalStreamIds"),
					streamConditionsMode: optStr(p.streamConditionsMode),
					filename: str(p.filename),
					destination: destinationOf(op, ctx),
					name: optStr(p.name),
				},
			);
			return { resourceId, request, response: { id: resourceId } };
		}

		case "CREATE_MUXING_PROGRESSIVE_WAV": {
			const resourceId = await ctx.sdk.createProgressiveWavMuxing(
				refId(op, ctx, "encodingId"),
				{
					streamId: refId(op, ctx, "streamId"),
					streamConditionsMode: optStr(p.streamConditionsMode),
					filename: str(p.filename),
					destination: destinationOf(op, ctx),
					name: optStr(p.name),
				},
			);
			return { resourceId, request, response: { id: resourceId } };
		}

		case "CREATE_MUXING_PROGRESSIVE_WEBM": {
			const resourceId = await ctx.sdk.createProgressiveWebmMuxing(
				refId(op, ctx, "encodingId"),
				{
					streamId: refId(op, ctx, "streamId"),
					// Present only on a PROGRESSIVE_WEBM muxing with audio muxed in.
					// The QC mirror and a `WEBM` muxing marked progressive compile
					// no such ref, so they stay the single-stream call they were.
					additionalStreamIds: refIdList(op, ctx, "additionalStreamIds"),
					streamConditionsMode: optStr(p.streamConditionsMode),
					filename: str(p.filename),
					manifestType: optStr(p.manifestType),
					segmentLength: optNum(p.segmentLength),
					destination: destinationOf(op, ctx),
					name: optStr(p.name),
				},
			);
			return { resourceId, request, response: { id: resourceId } };
		}

		case "CREATE_MUXING_MP4": {
			const dolbyVision = p.dolbyVisionConfiguration as
				| { trackSampleEntryName?: string }
				| undefined;
			const resourceId = await ctx.sdk.createMp4Muxing(
				refId(op, ctx, "encodingId"),
				{
					streamId: refId(op, ctx, "streamId"),
					// refIdList tolerates the ref being absent (every single-stream
					// container) and throws on one that names an uncreated step —
					// which is the failure a muxed container must NOT reach the API
					// with, since Bitmovin would accept a half-built muxing.
					additionalStreamIds: refIdList(op, ctx, "additionalStreamIds"),
					streamConditionsMode: optStr(p.streamConditionsMode),
					filename: str(p.filename),
					fragmentDuration: optNum(p.fragmentDuration),
					minimumFragmentDuration: optNum(p.minimumFragmentDuration),
					fragmentedMP4MuxingManifestType: optStr(
						p.fragmentedMP4MuxingManifestType,
					),
					dolbyVisionTrackSampleEntryName: optStr(
						dolbyVision?.trackSampleEntryName,
					),
					destination: destinationOf(op, ctx),
					name: optStr(p.name),
				},
			);
			return { resourceId, request, response: { id: resourceId } };
		}

		case "CREATE_MUXING_TS": {
			const resourceId = await ctx.sdk.createTsMuxing(
				refId(op, ctx, "encodingId"),
				{
					streamId: refId(op, ctx, "streamId"),
					additionalStreamIds: refIdList(op, ctx, "additionalStreamIds"),
					streamConditionsMode: optStr(p.streamConditionsMode),
					segmentLength: num(p.segmentLength, 6),
					minimumSegmentLength: optNum(p.minimumSegmentLength),
					startOffset: optNum(p.startOffset),
					transportStream: tsTransportPayloadSchema
						.optional()
						.parse(p.transportStream),
					segmentNaming: optStr(p.segmentNaming),
					// Bitmovin expands {rand_chars:x} here and copies the result
					// into segmentNaming; the compiler sends only one of the two.
					segmentNamingTemplate: optStr(p.segmentNamingTemplate),
					destination: destinationOf(op, ctx),
					name: optStr(p.name),
				},
			);
			return { resourceId, request, response: { id: resourceId } };
		}

		case "CREATE_MUXING_WEBM": {
			const resourceId = await ctx.sdk.createWebmMuxing(
				refId(op, ctx, "encodingId"),
				{
					streamId: refId(op, ctx, "streamId"),
					streamConditionsMode: optStr(p.streamConditionsMode),
					segmentLength: num(p.segmentLength, 6),
					segmentNaming: optStr(p.segmentNaming),
					// Bitmovin expands {rand_chars:x} here and copies the result
					// into segmentNaming; the compiler sends only one of the two.
					segmentNamingTemplate: optStr(p.segmentNamingTemplate),
					initSegmentName: optStr(p.initSegmentName),
					initSegmentNameTemplate: optStr(p.initSegmentNameTemplate),
					destination: destinationOf(op, ctx),
					name: optStr(p.name),
				},
			);
			return { resourceId, request, response: { id: resourceId } };
		}

		case "CREATE_MUXING_TEXT": {
			const resourceId = await ctx.sdk.createTextMuxing(
				refId(op, ctx, "encodingId"),
				{
					streamId: refId(op, ctx, "streamId"),
					streamConditionsMode: optStr(p.streamConditionsMode),
					filename: str(p.filename),
					startOffset: optNum(p.startOffset),
					destination: destinationOf(op, ctx),
					name: optStr(p.name),
				},
			);
			return { resourceId, request, response: { id: resourceId } };
		}
		case "CREATE_MUXING_CHUNKED_TEXT": {
			const resourceId = await ctx.sdk.createChunkedTextMuxing(
				refId(op, ctx, "encodingId"),
				{
					streamId: refId(op, ctx, "streamId"),
					streamConditionsMode: optStr(p.streamConditionsMode),
					segmentLength: num(p.segmentLength, 6),
					segmentNaming: optStr(p.segmentNaming),
					// Bitmovin expands {rand_chars:x} here and copies the result
					// into segmentNaming; the compiler sends only one of the two.
					segmentNamingTemplate: optStr(p.segmentNamingTemplate),
					startOffset: optNum(p.startOffset),
					destination: destinationOf(op, ctx),
					name: optStr(p.name),
				},
			);
			return { resourceId, request, response: { id: resourceId } };
		}
		default:
			throw new Error(
				`executeMediaStep: unhandled kind ${String(op.kind)} — the executor dispatch and this switch have diverged`,
			);
	}
}
