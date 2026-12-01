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
	["vp8", "minGop", 2_147_483_647],
	["vp8", "maxGop", 2_147_483_647],
	["vp8", "qpMin", 63],
	["vp8", "qpMax", 63],
	["vp8", "rateOvershootPct", 100],
	["vp8", "rateUndershootPct", 100],
	["vp8", "arnrMaxFrames", 15],
	["vp8", "arnrStrength", 6],
	["vp8", "sharpness", 7],
	["vp8", "staticThresh", 2_147_483_647],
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

it.each([
	"h262",
	"vp8",
])("requires paired %s sample aspect ratio values and excludes a simultaneous display aspect ratio", (codec) => {
	const base = {
		...h262,
		codec,
		bitrate: 50000000,
		...(codec === "h262" && { profile: "MPEG2_422" }),
	};
	const sar = {
		sampleAspectRatioNumerator: 4,
		sampleAspectRatioDenominator: 3,
	};
	expect(createNativeCodecSchema.parse({ ...base, ...sar })).toMatchObject(sar);
	for (const fields of [
		{ sampleAspectRatioNumerator: 4 },
		{ sampleAspectRatioDenominator: 3 },
		{ ...sar, sampleAspectRatioDenominator: 0 },
		{ ...sar, sampleAspectRatioNumerator: 2_147_483_648 },
		{ ...sar, displayAspectRatio: { numerator: 16, denominator: 9 } },
	]) {
		expect(
			createNativeCodecSchema.safeParse({ ...base, ...fields }).success,
		).toBe(false);
	}
});

it("validates DTS:X loudness mode, fractional LKFS and the sync interval", () => {
	const base = {
		...h262,
		codec: "dtsx",
		bitrate: 384000,
		channelLayout: "5.1",
	};
	expect(createNativeCodecSchema.parse(base)).toEqual(base);
	for (const [ottLoudnessMode, lkfsValue, syncInterval] of [
		["DTSX_OTT_LOUDNESS_INPUT", -40, 1],
		["DTSX_OTT_LOUDNESS_TARGET", 0, 10],
		["DTSX_OTT_LOUDNESS_TARGET", -23.5, 4],
	]) {
		const authored = { ...base, ottLoudnessMode, lkfsValue, syncInterval };
		expect(createNativeCodecSchema.parse(authored)).toEqual(authored);
	}
	for (const fields of [
		{ lkfsValue: -23.5 },
		{ ottLoudnessMode: "DTSX_OTT_LOUDNESS_DETECT", lkfsValue: -23.5 },
		{ ottLoudnessMode: "DTSX_OTT_LOUDNESS_INPUT" },
		{ ottLoudnessMode: "DTSX_OTT_LOUDNESS_TARGET", lkfsValue: -40.1 },
		{ ottLoudnessMode: "DTSX_OTT_LOUDNESS_INPUT", lkfsValue: 0.1 },
		{ syncInterval: 0 },
		{ syncInterval: 11 },
		{ syncInterval: 2.5 },
	]) {
		expect(
			createNativeCodecSchema.safeParse({ ...base, ...fields }).success,
		).toBe(false);
	}
});

it.each([
	["h262", { profile: "MPEG2_422", bitrate: 50000000 }, "YUV422P"],
	["mjpeg", { qScale: 5, rate: 24 }, "YUVJ444P"],
	["vp8", { crf: 30 }, "YUV420P"],
] as const)("only offers encoder-compatible %s pixel formats", (codec, fields, pixelFormat) => {
	const base = { ...h262, ...fields, codec };
	expect(
		createNativeCodecSchema.parse({ ...base, pixelFormat }),
	).toHaveProperty("pixelFormat", pixelFormat);
	expect(
		createNativeCodecSchema.safeParse({ ...base, pixelFormat: "YUV444P12LE" })
			.success,
	).toBe(false);
});

it.each([
	["h262", { profile: "MPEG2_422", bitrate: 50000000 }],
	["vp8", { crf: 30 }],
] as const)("keeps the ordinary %s encoding modes and reserves SMART_PASS for internal HEVC v2", (codec, fields) => {
	const base = { ...h262, ...fields, codec };
	for (const encodingMode of [
		"STANDARD",
		"SINGLE_PASS",
		"TWO_PASS",
		"THREE_PASS",
	]) {
		expect(
			createNativeCodecSchema.parse({ ...base, encodingMode }),
		).toHaveProperty("encodingMode", encodingMode);
	}
	const invalid = createNativeCodecSchema.safeParse({
		...base,
		encodingMode: "SMART_PASS",
	});
	expect(invalid.success).toBe(false);
	expect(invalid.error?.issues).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ path: ["encodingMode"] }),
		]),
	);
});

it("requires one VP8 rate-control mode, accepts CRF 0–63 and validates frame-based GOP bounds", () => {
	const base = { ...h262, codec: "vp8" };
	for (const crf of [0, 63]) {
		expect(createNativeCodecSchema.parse({ ...base, crf })).toMatchObject({
			crf,
		});
	}
	for (const fields of [
		{},
		{ crf: -1 },
		{ crf: 2.5 },
		{ crf: 64 },
		{ crf: 33, bitrate: 2500000 },
		{ crf: 33, minGop: 60, maxGop: 15 },
	]) {
		expect(
			createNativeCodecSchema.safeParse({ ...base, ...fields }).success,
		).toBe(false);
	}
});
