import { inspect } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { BitmovinCallError, createBitmovinSdkOps } from "./sdk-ops";

const encodingId = "00000000-0000-4000-8000-000000000013";
const manifestId = "00000000-0000-4000-8000-000000000014";
const emptyManifests = {
	vodHlsManifestIds: [],
	vodDashManifestIds: [],
	vodSmoothManifestIds: [],
	previewHlsManifestIds: [],
	previewDashManifestIds: [],
};

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

function fixture(response: Response, withholdProviderDetails?: true) {
	const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
		async () => response,
	);
	vi.stubGlobal("fetch", fetch);
	const audit = vi.fn(async () => {});
	const sdk = createBitmovinSdkOps(
		{
			apiKey: "fixture-only",
			tenantOrgId: "fixture-tenant",
			withholdProviderDetails,
		},
		audit,
	);
	return { sdk, fetch, audit };
}

function success(result: unknown) {
	return Response.json({ status: "SUCCESS", data: { result } });
}

it("keeps an omitted or explicitly empty accepted START configuration plain", async () => {
	for (const result of [
		{},
		{
			scheduling: {},
			trimming: {},
			tweaks: {},
			perTitle: { h265V2Configuration: { autoRepresentations: {} } },
			aiSceneAnalysis: { features: {} },
			vodHlsManifests: [],
		},
	]) {
		const { sdk, fetch } = fixture(success(result));
		await expect(sdk.getVodStartManifestIds?.(encodingId)).resolves.toEqual(
			emptyManifests,
		);
		expect(fetch).toHaveBeenCalledOnce();
		expect(fetch).toHaveBeenCalledWith(
			`https://api.bitmovin.com/v1/encoding/encodings/${encodingId}/start`,
			expect.objectContaining({ method: "GET", redirect: "manual" }),
		);
	}
});

it("accepts populated SDK nested fields and returns only the exact manifest references", async () => {
	const { sdk } = fixture(
		success({
			trimming: {
				offset: 0,
				duration: 12.5,
				ignoreDurationIfInputTooShort: false,
			},
			scheduling: { priority: 0, prewarmedEncoderPoolIds: [] },
			tweaks: { audioVideoSyncMode: "RESYNC_AT_START" },
			handleVariableInputFps: false,
			encodingMode: "THREE_PASS",
			perTitle: {
				av1Configuration: { targetQualityCrf: 24, minBitrate: 10_000 },
			},
			aiSceneAnalysis: {
				features: {
					assetDescription: {
						outputs: [
							{
								outputId: manifestId,
								outputPath: "",
								acl: [{ permission: "PRIVATE" }],
							},
						],
					},
					automaticAdPlacement: {
						schedule: [{ position: 15, maxDeviation: 0, duration: 30 }],
					},
					outputLanguageCodes: { outputLanguageCodes: [] },
					regulatoryAdvisories: { topics: ["TOBACCO"] },
				},
			},
			manifestGenerator: "V2",
			vodDashManifests: [{ manifestId }],
		}),
	);
	await expect(sdk.getVodStartManifestIds?.(encodingId)).resolves.toEqual({
		...emptyManifests,
		vodDashManifestIds: [manifestId],
	});
});

it.each([
	["scheduling priority", { scheduling: { priority: "invalid" } }],
	["pool IDs", { scheduling: { prewarmedEncoderPoolIds: [42] } }],
	["trimming flags", { trimming: { ignoreDurationIfInputTooShort: "false" } }],
	["sync mode", { tweaks: { audioVideoSyncMode: "unsupported" } }],
	[
		"per-title defaults",
		{
			perTitle: {
				av1Configuration: {
					autoRepresentations: { adoptConfigurationThreshold: "0.2" },
				},
			},
		},
	],
	[
		"AI output ACL",
		{
			aiSceneAnalysis: {
				features: {
					assetDescription: { outputs: [{ acl: [{ permission: false }] }] },
				},
			},
		},
	],
	["manifest entry", { previewHlsManifests: [{}] }],
] as const)("rejects invalid %s before the SDK can default the manifest arrays", async (_field, result) => {
	const { sdk } = fixture(success(result));
	await expect(sdk.getVodStartManifestIds?.(encodingId)).rejects.toThrow(
		/invalid|did not return/i,
	);
});

it.each([
	["well-formed error", {}, 2708],
	["malformed details", { details: [null] }, 2708],
	["non-numeric code", { code: "2708" }, undefined],
] as const)("keeps only safe protected START error metadata from a %s", async (_case, metadata, code) => {
	const externalId = "global-external-value-fixture";
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const logError = vi.spyOn(console, "error").mockImplementation(() => {});
	const { sdk, fetch, audit } = fixture(
		Response.json(
			{
				status: "ERROR",
				requestId: externalId,
				data: {
					code: 2708,
					message: externalId,
					developerMessage: externalId,
					...metadata,
				},
			},
			{ status: 403 },
		),
		true,
	);
	const error = await sdk
		.getVodStartManifestIds?.(encodingId)
		.catch((caught: unknown) => caught);
	expect(error).toBeInstanceOf(BitmovinCallError);
	expect(error).toMatchObject({ httpStatusCode: 403, errorCode: code });
	expect((error as Error).message).toContain("Bitmovin request failed");
	expect(
		inspect([error, warn.mock.calls, logError.mock.calls, audit.mock.calls], {
			depth: 8,
		}),
	).not.toContain(externalId);
	expect(fetch).toHaveBeenCalledOnce();
});

it("preserves the protected START HTTP status when reading the error body fails", async () => {
	const externalId = "global-external-value-fixture";
	const response = new Response(
		new ReadableStream({
			start(controller) {
				controller.error(new Error(externalId));
			},
		}),
		{ status: 403 },
	);
	const { sdk, fetch } = fixture(response, true);
	const error = await sdk
		.getVodStartManifestIds?.(encodingId)
		.catch((caught: unknown) => caught);
	expect(error).toBeInstanceOf(BitmovinCallError);
	expect(error).toMatchObject({ httpStatusCode: 403, errorCode: undefined });
	expect(inspect(error, { depth: 8 })).not.toContain(externalId);
	expect(fetch).toHaveBeenCalledOnce();
});
