import { ChannelLayout, VorbisChannelLayout } from "@bitmovin/api-sdk";
import { MPEG_AUDIO_CHANNEL_LAYOUTS } from "@bitovp/core";
import { afterEach, expect, it, vi } from "vitest";
import {
	createNativeCodecSchema,
	type NativeCodecKind,
	vorbisChannelLayouts,
} from "../native-codec-configurations";
import { createProviderCodec } from "./native-codec-provider";

it("offers the pinned SDK layouts for MPEG audio and Vorbis", () => {
	expect(MPEG_AUDIO_CHANNEL_LAYOUTS).toEqual(Object.values(ChannelLayout));
	expect(vorbisChannelLayouts).toEqual(Object.values(VorbisChannelLayout));
});

const accountId = "00000000-0000-4000-8000-000000000001";
const scopeVersion = "00000000-0000-4000-8000-000000000002";
const providerId = "00000000-0000-4000-8000-000000000003";
const ownerToken = "00000000-0000-4000-8000-000000000004";

afterEach(() => vi.unstubAllGlobals());

async function postCodec(
	codec: NativeCodecKind,
	fields: object,
	family = "video",
) {
	const name = "Fixture codec";
	const transport = vi.fn(async (_url: string, _init?: RequestInit) =>
		Response.json(
			{ status: "SUCCESS", data: { result: { id: providerId } } },
			{ status: 201 },
		),
	);
	vi.stubGlobal("fetch", transport);
	const body = createNativeCodecSchema.parse({
		bitmovinAccountId: accountId,
		scopeVersion,
		name,
		codec,
		...fields,
	});
	await expect(
		createProviderCodec(
			{ apiKey: "fixture-only" },
			new AbortController().signal,
			{ id: accountId, codec, name, ownerToken },
			body,
		),
	).resolves.toBe(providerId);
	expect(transport).toHaveBeenCalledTimes(1);
	const [url, init] = transport.mock.calls[0] ?? [];
	expect(new URL(String(url)).pathname).toBe(
		`/v1/encoding/configurations/${family}/${codec}`,
	);
	expect(init?.method).toBe("POST");
	return JSON.parse(String(init?.body));
}

it("serializes both H.262 sample aspect ratio fields through the installed SDK", async () => {
	const sent = await postCodec("h262", {
		profile: "MPEG2_422",
		bitrate: 50000000,
		sampleAspectRatioNumerator: 4,
		sampleAspectRatioDenominator: 3,
	});
	expect(sent).toMatchObject({
		type: "H262",
		sampleAspectRatioNumerator: 4,
		sampleAspectRatioDenominator: 3,
	});
	expect(sent).not.toHaveProperty("displayAspectRatio");
});

it("serializes VP8 CRF zero and both GOP frame bounds through the installed SDK", async () => {
	const sent = await postCodec("vp8", { crf: 0, minGop: 15, maxGop: 60 });
	expect(sent).toMatchObject({ type: "VP8", crf: 0, minGop: 15, maxGop: 60 });
	expect(sent).not.toHaveProperty("bitrate");
});

it("serializes selected DTS:X LKFS and sync interval through the installed SDK", async () => {
	const base = { bitrate: 384000, channelLayout: "5.1.4" };
	const manual = {
		ottLoudnessMode: "DTSX_OTT_LOUDNESS_TARGET",
		lkfsValue: -23.5,
		syncInterval: 10,
	};
	expect(
		await postCodec("dtsx", { ...base, ...manual }, "audio"),
	).toMatchObject({
		type: "DTSX",
		...base,
		rate: 48000,
		...manual,
	});
	const zero = await postCodec(
		"dtsx",
		{
			...base,
			ottLoudnessMode: "DTSX_OTT_LOUDNESS_INPUT",
			lkfsValue: 0,
		},
		"audio",
	);
	expect(zero).toHaveProperty("lkfsValue", 0);
	const automatic = await postCodec("dtsx", base, "audio");
	expect(automatic.ottLoudnessMode).toBe("DTSX_OTT_LOUDNESS_DETECT");
	expect(automatic).not.toHaveProperty("lkfsValue");
	expect(automatic).not.toHaveProperty("syncInterval");
});

it("serializes H.262 encoding mode and pixel format through the installed SDK", async () => {
	const base = { profile: "MPEG2_422", bitrate: 50000000 };
	const fields = { encodingMode: "SINGLE_PASS", pixelFormat: "YUV422P" };
	expect(await postCodec("h262", { ...base, ...fields })).toMatchObject(fields);
	const defaults = await postCodec("h262", base);
	expect(defaults).not.toHaveProperty("encodingMode");
	expect(defaults).not.toHaveProperty("pixelFormat");
});

it("serializes MJPEG pixel format through the installed SDK", async () => {
	const base = { qScale: 5, rate: 24 };
	expect(
		await postCodec("mjpeg", { ...base, pixelFormat: "YUVJ444P" }),
	).toMatchObject({
		type: "MJPEG",
		...base,
		pixelFormat: "YUVJ444P",
	});
	expect(await postCodec("mjpeg", base)).not.toHaveProperty("pixelFormat");
});

it("serializes VP8 encoder controls and paired pixel aspect ratio through the installed SDK", async () => {
	const fields = {
		arnrMaxFrames: 15,
		arnrStrength: 0,
		arnrType: "BACKWARD",
		encodingMode: "TWO_PASS",
		noiseSensitivity: "ON_Y_ONLY",
		pixelFormat: "YUV420P",
		sampleAspectRatioDenominator: 3,
		sampleAspectRatioNumerator: 4,
		sharpness: 7,
		staticThresh: 0,
	};
	const sent = await postCodec("vp8", { bitrate: 2500000, ...fields });
	expect(sent).toMatchObject({ type: "VP8", ...fields });
	expect(sent).not.toHaveProperty("displayAspectRatio");
});

it.each([
	{ codec: "mp2", channelLayout: "STEREO" },
	{ codec: "mp3", channelLayout: "MONO" },
	{ codec: "vorbis", channelLayout: "5.1_BACK" },
] as const)("serializes the $codec audio channel layout through the installed SDK", async ({
	codec,
	channelLayout,
}) => {
	const sent = await postCodec(
		codec,
		{ bitrate: 192000, rate: 48000, channelLayout },
		"audio",
	);
	expect(sent).toMatchObject({
		type: codec.toUpperCase(),
		bitrate: 192000,
		rate: 48000,
		channelLayout,
	});
});

it.each([
	"mp2",
	"mp3",
])("rejects a surround configuration for %s before transport", (codec) => {
	expect(
		createNativeCodecSchema.safeParse({
			bitmovinAccountId: accountId,
			scopeVersion,
			codec,
			name: "Unsupported surround",
			bitrate: 192000,
			channelLayout: "5.1",
		}).success,
	).toBe(false);
});
