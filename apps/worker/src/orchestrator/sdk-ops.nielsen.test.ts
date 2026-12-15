import { afterEach, expect, it, vi } from "vitest";
import { executeStep } from "./executor";
import { createBitmovinSdkOps } from "./sdk-ops";

afterEach(() => vi.unstubAllGlobals());
const payload = {
	pcmToId3TaggingEnabled: true,
	distributorId: "station.example",
};

function setup() {
	const fetch = vi.fn(async (_url: string, _init?: RequestInit) =>
		Response.json(
			{ data: { result: { id: "created", ...payload } } },
			{ status: 201 },
		),
	);
	vi.stubGlobal("fetch", fetch);
	const sdk = createBitmovinSdkOps(
		{
			apiKey: "test-only",
			tenantOrgId: null,
			bitmovinAccountId: "account",
			stamp: { jobId: "job", currentStep: () => "nielsen:encoding" },
		},
		async () => {},
	);
	const resolveCredential = vi.fn();
	const run = (config: Record<string, unknown>) =>
		executeStep(
			{
				step: "nielsen:encoding",
				kind: "CREATE_NIELSEN_WATERMARK",
				refs: { encodingId: "encoding" },
				payload: config,
			},
			{
				sdk,
				ids: new Map([["encoding", "enc-1"]]),
				resolveCredential,
				poll: { intervalMs: 1, timeoutMs: 50, sleep: async () => {} },
			},
		);
	return { run, fetch, resolveCredential };
}

it("sends only the two Nielsen settings to the encoding's PCM-to-ID3 endpoint", async () => {
	const { run, fetch, resolveCredential } = setup();
	await expect(run(payload)).resolves.toMatchObject({ resourceId: "created" });
	expect(fetch).toHaveBeenCalledOnce();
	const [url, init] = fetch.mock.calls[0] ?? [];
	expect(url).toBe(
		"https://api.bitmovin.com/v1/encoding/encodings/enc-1/watermarking/nielsen",
	);
	expect(init?.method).toBe("POST");
	expect(JSON.parse(String(init?.body))).toEqual(payload);
	expect(resolveCredential).not.toHaveBeenCalled();
});
it.each([
	{ distributorId: "station" },
	{ ...payload, pcmToId3TaggingEnabled: false },
	{ ...payload, distributorId: "" },
	{ ...payload, distributorId: "x".repeat(49) },
])("does not dispatch malformed stored Nielsen settings %j", async (fields) => {
	const { run, fetch } = setup();
	await expect(run(fields)).rejects.toThrow();
	expect(fetch).not.toHaveBeenCalled();
});
