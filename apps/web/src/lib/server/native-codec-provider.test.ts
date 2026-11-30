import { afterEach, expect, it, vi } from "vitest";
import {
	createNativeCodecSchema,
	type NativeCodecKind,
} from "../native-codec-configurations";
import { createProviderCodec } from "./native-codec-provider";

const accountId = "00000000-0000-4000-8000-000000000001";
const scopeVersion = "00000000-0000-4000-8000-000000000002";
const providerId = "00000000-0000-4000-8000-000000000003";
const ownerToken = "00000000-0000-4000-8000-000000000004";

afterEach(() => vi.unstubAllGlobals());

async function postCodec(codec: NativeCodecKind, fields: object) {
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
		`/v1/encoding/configurations/video/${codec}`,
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
