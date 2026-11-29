import { z } from "zod";

const valueSchema = z.json();

export type EncodingCustomDataValue = z.infer<typeof valueSchema>;
export type EncodingCustomData = Record<string, EncodingCustomDataValue>;

/** Authored metadata is opaque to the walkers that interpret plan fields. */
export function isEncodingCustomDataMember(
	parentKey: string | undefined,
	key: string,
): boolean {
	return parentKey === "bitmovin" && key === "customData";
}

export function isEncodingCustomDataKey(key: string): boolean {
	return key.trim().length > 0 && key !== "bitovp" && key !== "__proto__";
}

export const encodingCustomDataSchema = z.custom<EncodingCustomData>(
	(value) =>
		value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		Object.keys(value).every(isEncodingCustomDataKey) &&
		valueSchema.safeParse(value).success,
	"Expected a JSON object with non-reserved metadata keys",
);
