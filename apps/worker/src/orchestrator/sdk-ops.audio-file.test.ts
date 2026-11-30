import { afterEach, expect, it, vi } from "vitest";
import { executeStep } from "./executor";
import { createBitmovinSdkOps } from "./sdk-ops";

afterEach(() => vi.unstubAllGlobals());
it("sends PCM, original audio and single-file WAV on their installed SDK routes", async () => {
	const calls: { path: string; method: string; body: unknown }[] = [];
	vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
		calls.push({
			path: new URL(url).pathname,
			method: String(init.method),
			body: JSON.parse(String(init.body)),
		});
		return new Response(
			JSON.stringify({ data: { result: { id: "created" } } }),
			{ status: 201, headers: { "content-type": "application/json" } },
		);
	});
	const sdk = createBitmovinSdkOps({ apiKey: "test-only" }, async () => {});
	await sdk.createPcmConfig({
		name: "PCM",
		bitrate: 3072000,
		rate: 48000,
		channelLayout: "STEREO",
		sampleFormat: "S32LE",
	});
	await sdk.createPcmConfig({ name: "defaults", bitrate: 1152000 });
	await sdk.createPassthroughAudioConfig({ name: "copy" });
	await sdk.createProgressiveWavMuxing("enc", {
		streamId: "audio",
		filename: "master.wav",
		destination: { outputId: "out", outputPath: "files/" },
	});
	expect(calls).toEqual([
		{
			method: "POST",
			path: "/v1/encoding/configurations/audio/pcm",
			body: {
				type: "PCM",
				name: "PCM",
				bitrate: 3072000,
				rate: 48000,
				channelLayout: "STEREO",
				sampleFormat: "S32LE",
			},
		},
		{
			method: "POST",
			path: "/v1/encoding/configurations/audio/pcm",
			body: { type: "PCM", name: "defaults", bitrate: 1152000 },
		},
		{
			method: "POST",
			path: "/v1/encoding/configurations/audio/passthrough",
			body: { type: "AUDIO_PASSTHROUGH", name: "copy" },
		},
		{
			method: "POST",
			path: "/v1/encoding/encodings/enc/muxings/progressive-wav",
			body: {
				type: "PROGRESSIVE_WAV",
				filename: "master.wav",
				streams: [{ streamId: "audio" }],
				outputs: [{ outputId: "out", outputPath: "files/" }],
			},
		},
	]);
});

it("sends the VOD MP3 channel layout through the executor and installed SDK", async () => {
	const transport = vi.fn(async (_url: string, _init: RequestInit) =>
		Response.json({ data: { result: { id: "mp3-config" } } }, { status: 201 }),
	);
	vi.stubGlobal("fetch", transport);
	const sdk = createBitmovinSdkOps({ apiKey: "test-only" }, async () => {});
	const ctx = {
		sdk,
		ids: new Map<string, string>(),
		resolveCredential: vi.fn(),
		poll: { intervalMs: 1, timeoutMs: 50, sleep: async () => {} },
	};
	await executeStep(
		{
			kind: "CREATE_CODEC_MP3",
			step: "codec:audio-file",
			refs: {},
			payload: {
				name: "MP3 audio",
				rate: 48000,
				bitrate: 128000,
				channelLayout: "MONO",
			},
		},
		ctx,
	);
	const [url, request] = transport.mock.calls[0] ?? [];
	expect(new URL(String(url)).pathname).toBe(
		"/v1/encoding/configurations/audio/mp3",
	);
	expect(request?.method).toBe("POST");
	expect(JSON.parse(String(request?.body))).toEqual({
		type: "MP3",
		name: "MP3 audio",
		rate: 48000,
		bitrate: 128000,
		channelLayout: "MONO",
	});
});
