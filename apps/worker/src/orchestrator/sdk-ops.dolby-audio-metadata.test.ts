import { afterEach, expect, it, vi } from "vitest";
import { executeStep } from "./executor";
import { createBitmovinSdkOps } from "./sdk-ops";

async function runDolbyCodec(
	kind: "CREATE_CODEC_DD" | "CREATE_CODEC_DDPLUS",
	fields: Record<string, unknown>,
) {
	const fetch = vi.fn(async (_url: string, _request: RequestInit) =>
		Response.json({ data: { result: { id: "audio-id" } } }, { status: 201 }),
	);
	vi.stubGlobal("fetch", fetch);
	const sdk = createBitmovinSdkOps({ apiKey: "fixture-only" }, async () => {});
	return {
		fetch,
		run: () =>
			executeStep(
				{
					kind,
					step: "codec:audio",
					payload: {
						bitrate: 384000,
						rate: 48000,
						channelLayout: "CL_5_1",
						...fields,
					},
					refs: {},
				},
				{
					sdk,
					ids: new Map(),
					resolveCredential: vi.fn(),
					poll: { intervalMs: 1, timeoutMs: 10, sleep: async () => {} },
				},
			),
	};
}

afterEach(() => vi.unstubAllGlobals());

it.each([
	["CREATE_CODEC_DD", "dolby-digital"],
	["CREATE_CODEC_DDPLUS", "dolby-digital-plus"],
] as const)("sends authored Dolby audio metadata on the installed SDK %s POST", async (kind, endpoint) => {
	const loudnessControl = {
		mode: "CORRECTION",
		regulationType: "MANUAL",
		dialnorm: -23,
		peakLimit: -2.5,
	};
	const preprocessing = {
		dynamicRangeCompression: { lineMode: "FILM_LIGHT", rfMode: "SPEECH" },
	};
	const bitstreamInfo = { surroundMode: "DISABLED", surroundExMode: "ENABLED" };
	const downmixing = {
		preferredMode: "LO_RO",
		loRoCenterMixLevel: "ZERO_DB",
		ltRtCenterMixLevel: "PLUS_3_DB",
		loRoSurroundMixLevel: "MINUS_INFINITY_DB",
		ltRtSurroundMixLevel: "MINUS_3_DB",
	};
	const test = await runDolbyCodec(kind, {
		loudnessControl,
		preprocessing,
		bitstreamInfo,
		downmixing,
	});
	expect((await test.run()).resourceId).toBe("audio-id");
	expect(test.fetch).toHaveBeenCalledOnce();
	const call = test.fetch.mock.calls[0];
	if (!call) throw new Error("Missing codec POST");
	const [url, request] = call;
	expect(new URL(url).pathname).toBe(
		`/v1/encoding/configurations/audio/${endpoint}`,
	);
	expect(request.method).toBe("POST");
	expect(JSON.parse(String(request.body))).toEqual({
		type: kind === "CREATE_CODEC_DD" ? "DD" : "DDPLUS",
		bitrate: 384000,
		rate: 48000,
		channelLayout: "5.1",
		loudnessControl,
		preprocessing,
		bitstreamInfo,
		downmixing,
	});
});

it.each([
	{ loudnessControl: { mode: "PASSTHROUGH" } },
	{ loudnessControl: { mode: "PASSTHROUGH", dialnorm: -33 } },
	{
		loudnessControl: {
			mode: "CORRECTION",
			regulationType: "EBU_R128",
			dialnorm: -21,
		},
	},
	{ downmixing: { loRoSurroundMixLevel: "PLUS_3_DB" } },
	{ preprocessing: { dynamicRangeCompression: { rfMode: "UNRECOGNIZED" } } },
	{
		loudnessControl: {
			mode: "PASSTHROUGH",
			dialnorm: -24,
			peakLimit: Infinity,
		},
	},
])("rejects invalid Dolby metadata before SDK transport %#", async (fields) => {
	const test = await runDolbyCodec("CREATE_CODEC_DDPLUS", fields);
	await expect(test.run()).rejects.toThrow();
	expect(test.fetch).not.toHaveBeenCalled();
});
