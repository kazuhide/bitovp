import { afterEach, expect, it, vi } from "vitest";
import { executeStep } from "./executor";
import { createBitmovinSdkOps } from "./sdk-ops";

async function runDolbyCodec(
	kind: "CREATE_CODEC_DD" | "CREATE_CODEC_DDPLUS" | "CREATE_CODEC_DOLBY_ATMOS",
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
	["CREATE_CODEC_DD", "dolby-digital", "DISABLED"],
	["CREATE_CODEC_DDPLUS", "dolby-digital-plus", "ENABLED"],
] as const)("sends authored Dolby audio metadata and evolution control on the installed SDK %s POST", async (kind, endpoint, evolutionFrameworkControl) => {
	const loudnessControl = {
		mode: "CORRECTION",
		regulationType: "MANUAL",
		dialnorm: -23,
		peakLimit: -2.5,
		dialogueIntelligence: "ENABLED",
	};
	const preprocessing = {
		dynamicRangeCompression: { lineMode: "FILM_LIGHT", rfMode: "SPEECH" },
		lfeLowPassFilter: "ENABLED",
		ninetyDegreePhaseShift: "DISABLED",
		threeDbAttenuation: "ENABLED",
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
		evolutionFrameworkControl,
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
		evolutionFrameworkControl,
		loudnessControl,
		preprocessing,
		bitstreamInfo,
		downmixing,
	});
});

it.each([
	{ evolutionFrameworkControl: "AUTO" },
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
	{ preprocessing: { dynamicRangeCompression: { lineMode: "AUTO" } } },
	{
		channelLayout: "CL_STEREO",
		preprocessing: { lfeLowPassFilter: "ENABLED" },
	},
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

it("sends authored Atmos dynamic range compression on the installed SDK POST", async () => {
	const loudnessControl = {
		meteringMode: "ITU_R_BS_1770_4",
		dialogueIntelligence: "ENABLED",
		speechThreshold: 15,
	};
	const preprocessing = {
		dynamicRangeCompression: { lineMode: "AUTO", rfMode: "MUSIC_LIGHT" },
	};
	const { fetch, run } = await runDolbyCodec("CREATE_CODEC_DOLBY_ATMOS", {
		loudnessControl,
		preprocessing,
	});
	expect((await run()).resourceId).toBe("audio-id");
	const call = fetch.mock.calls[0];
	if (!call) throw new Error("Missing Atmos POST");
	const [url, request] = call;
	expect(new URL(url).pathname).toBe(
		"/v1/encoding/configurations/audio/dolby-atmos",
	);
	expect(request.method).toBe("POST");
	expect(JSON.parse(String(request.body))).toEqual({
		type: "DOLBY_ATMOS",
		bitrate: 384000,
		rate: 48000,
		loudnessControl: { ...loudnessControl, meteringMode: "ITU-R BS.1770-4" },
		preprocessing,
	});
});

it("rejects a DD-only preprocessing toggle on an Atmos encoding", async () => {
	const { fetch, run } = await runDolbyCodec("CREATE_CODEC_DOLBY_ATMOS", {
		preprocessing: { lfeLowPassFilter: "ENABLED" },
	});
	await expect(run()).rejects.toThrow();
	expect(fetch).not.toHaveBeenCalled();
});
