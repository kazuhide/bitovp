import { expect, it } from "vitest";
import { createNativeCodecSchema } from "./native-codec-configurations";

const h262 = {
	codec: "h262",
	name: "Broadcast",
	bitmovinAccountId: "00000000-0000-4000-8000-000000000001",
	scopeVersion: "00000000-0000-4000-8000-000000000002",
};

it("requires an explicit supported profile and positive target bitrate for H.262", () => {
	const profile = { profile: "MPEG2_422" };
	const rate = { bitrate: 50000000 };
	expect(
		createNativeCodecSchema.safeParse({ ...h262, ...profile, ...rate }).success,
	).toBe(true);
	for (const fields of [
		profile,
		rate,
		{ ...profile, bitrate: 0 },
		{ ...rate, profile: "MAIN" },
	]) {
		expect(
			createNativeCodecSchema.safeParse({ ...h262, ...fields }).success,
		).toBe(false);
	}
});

it.each([
	["h262", "bframes", 16],
	["vp8", "lagInFrames", 25],
	["vp8", "qpMin", 63],
	["vp8", "qpMax", 63],
	["vp8", "rateOvershootPct", 100],
	["vp8", "rateUndershootPct", 100],
] as const)("validates the provider range for %s %s", (codec, field, max) => {
	const body = {
		...h262,
		codec,
		bitrate: 50000000,
		...(codec === "h262" && { profile: "MPEG2_422" }),
	};
	expect(createNativeCodecSchema.parse(body)).not.toHaveProperty(field);
	for (const value of [0, max]) {
		expect(
			createNativeCodecSchema.parse({ ...body, [field]: value }),
		).toHaveProperty(field, value);
	}
	for (const value of [-1, 0.5, max + 1]) {
		const parsed = createNativeCodecSchema.safeParse({
			...body,
			[field]: value,
		});
		expect(parsed.success).toBe(false);
		expect(parsed.error?.issues).toEqual(
			expect.arrayContaining([expect.objectContaining({ path: [field] })]),
		);
	}
});
