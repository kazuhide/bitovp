import { describe, expect, it, vi } from "vitest";
import {
	clipMethodPatchSchema,
	clipMethodSettingSchema,
	createVodClipClient,
	deliveredVodClipKey,
	vodClipAnalysisPayload,
	vodClipEnabled,
	vodClipPrepareRequestSchema,
} from "./vod-clipping";

const output = { id: "out-id", prefix: "projects/run" };
const scope = { apiKey: "fixture-key", tenantOrgId: "fixture-org" };

it("holds provider VOD clipping even when an existing deployment opted in", () => {
	expect(vodClipEnabled({ BITOVP_AISA_VOD_CLIPPING: "true" })).toBe(false);
});

describe("clip method and workspace destination", () => {
	const version = "10000000-0000-4000-8000-000000000001";
	const accountId = "10000000-0000-4000-8000-000000000002";
	const scopeVersion = "10000000-0000-4000-8000-000000000003";
	const destination = {
		...output,
		credentialId: "10000000-0000-4000-8000-000000000004",
		kind: "S3",
	};
	const storedDestination = { ...destination, bucket: "fixture-output" };

	it("accepts method-only settings while preserving legacy LOCAL and Bitmovin forms", () => {
		const local = { method: "LOCAL", expectedVersion: null };
		const bitmovin = { method: "BITMOVIN", expectedVersion: version };
		const legacy = { ...bitmovin, accountId, destination };
		expect(clipMethodPatchSchema.parse(local)).toEqual(local);
		expect(clipMethodPatchSchema.parse(bitmovin)).toEqual(bitmovin);
		expect(clipMethodPatchSchema.parse(legacy)).toEqual(legacy);

		const storedLocal = { method: "LOCAL", version: null };
		const storedBitmovin = { method: "BITMOVIN", version };
		const storedLegacy = {
			...storedBitmovin,
			accountId,
			scopeVersion,
			destination: storedDestination,
		};
		expect(clipMethodSettingSchema.parse(storedLocal)).toEqual(storedLocal);
		expect(clipMethodSettingSchema.parse(storedBitmovin)).toEqual(
			storedBitmovin,
		);
		expect(clipMethodSettingSchema.parse(storedLegacy)).toEqual(storedLegacy);
	});

	it("rejects partial legacy settings and keeps the verified bucket server-side", () => {
		const patch = { method: "BITMOVIN", expectedVersion: version };
		for (const binding of [
			{ accountId },
			{ destination },
			{ accountId, scopeVersion, destination },
			{ accountId, destination: storedDestination },
		]) {
			expect(
				clipMethodPatchSchema.safeParse({ ...patch, ...binding }).success,
			).toBe(false);
		}

		const stored = { method: "BITMOVIN", version };
		for (const binding of [
			{ accountId, scopeVersion },
			{ accountId, destination: storedDestination },
			{ scopeVersion, destination: storedDestination },
			{ accountId, scopeVersion, destination },
		]) {
			expect(
				clipMethodSettingSchema.safeParse({ ...stored, ...binding }).success,
			).toBe(false);
		}
	});

	it("accepts a validated editor destination alongside old prepare requests", () => {
		const request = { settingsVersion: version, contentRevision: 1 };
		expect(vodClipPrepareRequestSchema.parse(request)).toEqual(request);
		expect(
			vodClipPrepareRequestSchema.parse({
				...request,
				destination: { ...destination, prefix: "/projects/run/" },
			}),
		).toEqual({ ...request, destination });
		for (const selected of [
			null,
			storedDestination,
			{ ...destination, prefix: "projects/../private" },
		]) {
			expect(
				vodClipPrepareRequestSchema.safeParse({
					...request,
					destination: selected,
				}).success,
			).toBe(false);
		}
	});
});

it("requests private, separate outputs and prepares the source without queuing clips", () => {
	const payload = vodClipAnalysisPayload({
		name: "fixture-run",
		inputId: "input-id",
		inputPath: "source.mp4",
		output,
	});
	expect(payload).toEqual({
		name: "fixture-run",
		input: { inputId: "input-id", inputPath: "source.mp4" },
		video: {
			outputs: [
				{
					outputId: "out-id",
					outputPath: "projects/run/video/",
					acl: [{ permission: "PRIVATE" }],
				},
			],
		},
		assetDescription: {
			outputs: [
				{
					outputId: "out-id",
					outputPath: "projects/run/analysis/",
					acl: [{ permission: "PRIVATE" }],
				},
			],
		},
		renderSource: {
			outputId: "out-id",
			outputPath: "projects/run/source/",
			acl: [{ permission: "PRIVATE" }],
		},
	});
});

describe("delivered clip object identity", () => {
	it("restricts readback to the configured Output and job prefix", () => {
		const delivery = {
			outputId: output.id,
			outputPath: "/projects/run/a/b/clip.mp4",
			status: "FINISHED",
		};
		expect(deliveredVodClipKey(delivery, output)).toBe(
			"projects/run/a/b/clip.mp4",
		);
		expect(
			deliveredVodClipKey({ ...delivery, status: "RUNNING" }, output),
		).toBeNull();
		expect(
			deliveredVodClipKey({ ...delivery, outputId: "different" }, output),
		).toBeNull();
		expect(
			deliveredVodClipKey(
				{ ...delivery, outputPath: "projects/run-other/clip.mp4" },
				output,
			),
		).toBeNull();
		expect(
			deliveredVodClipKey(
				{ ...delivery, outputPath: "projects/run/../clip.mp4" },
				output,
			),
		).toBeNull();
	});
});

it("checks only the exact provider HTTPS Input target under the configured tenant", async () => {
	const id = "33000000-0000-4000-8000-000000000001";
	const transport = vi.fn(async () =>
		Response.json({
			data: {
				result: {
					id,
					host: "captures.example.test",
					port: 8443,
					username: "ignored",
				},
			},
		}),
	);
	const api = createVodClipClient(scope, transport);
	await expect(api.readHttpsInputTarget(id)).resolves.toEqual({
		host: "captures.example.test",
		port: 8443,
	});
	expect(transport).toHaveBeenCalledWith(
		`https://api.bitmovin.com/v1/encoding/inputs/https/${id}`,
		expect.objectContaining({
			method: "GET",
			redirect: "error",
			headers: expect.objectContaining({
				"X-Tenant-Org-Id": scope.tenantOrgId,
			}),
		}),
	);
	transport.mockResolvedValueOnce(
		Response.json({
			data: {
				result: {
					id: "33000000-0000-4000-8000-000000000002",
					host: "captures.example.test",
				},
			},
		}),
	);
	await expect(api.readHttpsInputTarget(id)).rejects.toThrow();
});

it("sends the job to the correct Analysis and validates the returned parents", async () => {
	const fetcher = vi.fn(async () =>
		Response.json({
			data: {
				result: {
					clippingJobId: "job-id",
					analysisId: "wrong-analysis",
					mode: "PROMPTED_CLIPS",
					subtitles: false,
					outputs: [{ outputId: output.id, outputPath: "projects/run/" }],
					status: "QUEUED",
				},
			},
		}),
	);
	const api = createVodClipClient(scope, fetcher);
	await expect(
		api.createClipJob("analysis-id", {
			prompt: "Opening goal",
			subtitles: false,
			output,
		}),
	).rejects.toThrow();
	expect(fetcher).toHaveBeenCalledWith(
		"https://api.bitmovin.com/v1/ai-scene-analysis/vod-analyses/analysis-id/clipping-jobs",
		expect.objectContaining({
			method: "POST",
			redirect: "error",
			headers: expect.objectContaining({
				"X-Api-Key": scope.apiKey,
				"X-Tenant-Org-Id": scope.tenantOrgId,
			}),
		}),
	);
});
