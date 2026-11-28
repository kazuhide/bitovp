import { z } from "zod";

const codecFields = z.object({
	name: z.string().optional(),
	bitrate: z.number().int().positive(),
	rate: z.number().positive().optional(),
});

const h262Fields = codecFields.extend({
	width: z.number().int().positive().optional(),
	height: z.number().int().positive().optional(),
	profile: z.literal("MPEG2_422"),
});

/** The fields sent by BitOVP for each native delivery codec. */
export function nativeDeliveryCodecBody(type: "H262" | "MP3", fields: unknown) {
	if (type === "MP3") return { type, ...codecFields.parse(fields) };
	return {
		type,
		...h262Fields.parse(fields),
		// VOD's H.262 rendition is the provider's fixed XDCAM HD 422 format.
		presetConfiguration: "XDCAM_HD_422" as const,
	};
}
