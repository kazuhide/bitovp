import { z } from "zod";

export const MPEG_AUDIO_CHANNEL_LAYOUTS = ["NONE", "MONO", "STEREO"] as const;
export const mpegAudioChannelLayoutSchema = z.enum(MPEG_AUDIO_CHANNEL_LAYOUTS);

const codecFields = z.object({
	name: z.string().optional(),
	bitrate: z.number().int().positive(),
	rate: z.number().positive().optional(),
});

const mp3Fields = codecFields.extend({
	channelLayout: mpegAudioChannelLayoutSchema.optional(),
});

const h262Fields = codecFields.extend({
	width: z.number().int().positive().optional(),
	height: z.number().int().positive().optional(),
	profile: z.literal("MPEG2_422"),
});

/** The fields sent by BitOVP for each native delivery codec. */
export function nativeDeliveryCodecBody(type: "H262" | "MP3", fields: unknown) {
	if (type === "MP3") return { type, ...mp3Fields.parse(fields) };
	return {
		type,
		...h262Fields.parse(fields),
		// VOD's H.262 rendition is the provider's fixed XDCAM HD 422 format.
		presetConfiguration: "XDCAM_HD_422" as const,
	};
}
