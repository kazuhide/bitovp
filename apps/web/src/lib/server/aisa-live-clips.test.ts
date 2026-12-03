import { AisaLiveError } from "@bitovp/core/aisa-live-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	context: vi.fn(),
	readClient: vi.fn(),
	provider: {
		get: vi.fn(),
		clips: vi.fn(),
		clipRender: vi.fn(),
		clipSource: vi.fn(),
		clipMedia: vi.fn(),
	},
	run: vi.fn(),
	account: vi.fn(),
	key: vi.fn(),
}));
vi.mock("./context", () => ({ getServerContext: mocks.context }));
vi.mock("@bitovp/core/aisa-live-client", async (importOriginal) => ({
	...(await importOriginal<typeof import("@bitovp/core/aisa-live-client")>()),
	createAisaLiveReadClient: mocks.readClient,
}));

import { aisaClipMedia, aisaClipRender, aisaClips } from "./aisa-live-clips";

const ownerId = "11111111-1111-4111-8111-111111111111";
const accountId = "22222222-2222-4222-8222-222222222222";
const orgId = "33333333-3333-4333-8333-333333333333";
const analysisId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const encodingId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const clipId = "clip-proof";
const renderId = "render-proof";
const scope = `bitmovinAccountId=${accountId}&encodingId=${encodingId}&expectedOrganizationId=${orgId}`;
const clipPath = `/api/live/analyses/${analysisId}/clips`;
const renderPath = `${clipPath}/${clipId}/renders/${renderId}`;
const owner = {
	organizationId: orgId,
	actorUserId: ownerId,
	effectiveUserId: ownerId,
	actor: `user:${ownerId}`,
	actorRole: "ADMIN",
	role: "ADMIN",
	isImpersonating: false,
};
const request = (path: string, query = scope, headers?: HeadersInit) =>
	new Request(`https://test.invalid${path}?${query}`, { headers });
const ready = {
	analysisId,
	clipId,
	renderId,
	status: "FINISHED",
	mediaReady: true,
	durationInSeconds: 9,
	media: {
		availableUntil: "2026-12-08T10:00:00.000Z",
		url: "https://upstream.invalid/provider-only",
	},
};

beforeEach(() => {
	vi.resetAllMocks();
	vi.stubEnv("BITOVP_AISA_LIVE_PREVIEW", "true");
	vi.stubEnv("BITOVP_AISA_LIVE_PREVIEW_USER_ID", ownerId);
	mocks.context.mockResolvedValue({
		tenant: owner,
		prisma: { liveChannelRun: { findFirst: mocks.run } },
		bitmovinAccounts: { get: mocks.account, revealApiKey: mocks.key },
	});
	mocks.run.mockResolvedValue({ id: "verified-run" });
	mocks.account.mockResolvedValue({ tenantOrgId: "stored-upstream-org" });
	mocks.key.mockResolvedValue("synthetic-key");
	mocks.readClient.mockReturnValue(mocks.provider);
	mocks.provider.get.mockResolvedValue({
		analysisId,
		encodingId,
		status: "FINISHED",
	});
	mocks.provider.clips.mockResolvedValue({
		items: [],
		totalCount: 0,
		limit: 25,
		offset: 0,
	});
	mocks.provider.clipRender.mockResolvedValue(ready);
	mocks.provider.clipSource.mockResolvedValue([
		{ startInSeconds: 3, endInSeconds: 12 },
	]);
	mocks.provider.clipMedia.mockResolvedValue({
		url: "https://storage.googleapis.com/clip-storage/exact.mp4?X-Goog-Signature=synthetic",
		expiresAt: new Date(Date.now() + 60_000).toISOString(),
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

describe("authorized Live clip render media", () => {
	it("validates the organization and the persisted account/run/analysis pair before provider reads", async () => {
		mocks.run.mockResolvedValueOnce(null);
		expect((await aisaClips(request(clipPath), analysisId)).status).toBe(404);
		expect(mocks.run).toHaveBeenCalledWith({
			where: {
				aisaAnalysisId: analysisId,
				bitmovinEncodingId: encodingId,
				liveChannel: { bitmovinAccountId: accountId },
			},
			select: { id: true },
		});
		expect(mocks.key).not.toHaveBeenCalled();
		expect(mocks.provider.get).not.toHaveBeenCalled();
		const otherOrg = "44444444-4444-4444-8444-444444444444";
		expect(
			(
				await aisaClips(
					request(clipPath, scope.replace(orgId, otherOrg)),
					analysisId,
				)
			).status,
		).toBe(409);
		expect(mocks.run).toHaveBeenCalledOnce();
	});

	it("keeps an empty supported list distinct from a denied or unavailable list", async () => {
		const response = await aisaClips(request(clipPath), analysisId);
		expect(response.status).toBe(200);
		expect(response.headers.get("Cache-Control")).toBe("private, no-store");
		expect(await response.json()).toEqual({
			items: [],
			totalCount: 0,
			limit: 25,
			offset: 0,
		});
		expect(mocks.readClient).toHaveBeenCalledWith(
			expect.objectContaining({
				apiKey: "synthetic-key",
				tenantOrgId: "stored-upstream-org",
			}),
		);
	});

	it("projects exact render state and source ranges without disclosing provider URLs", async () => {
		const response = await aisaClipRender(
			request(renderPath),
			analysisId,
			clipId,
			renderId,
		);
		expect(response.status).toBe(200);
		const detail = await response.json();
		expect(detail).toMatchObject({
			clipId,
			renderId,
			mediaReady: true,
			sourceAvailability: "available",
			sourceRanges: [
				{ startInSeconds: 3, endInSeconds: 12, anchorInSeconds: 3 },
			],
		});
		expect(JSON.stringify(detail)).not.toContain("provider-only");
	});

	it.each([
		[503, undefined, "pending"],
		[404, "LIVE_ANALYSIS_RESULT_NOT_AVAILABLE", "pending"],
		[404, undefined, "unavailable"],
		[403, "LIVE_ANALYSIS_RESULT_NOT_AVAILABLE", "unavailable"],
	] as const)("reports source failure %s %s as %s while retaining exact MP4 readiness", async (status, code, availability) => {
		mocks.provider.clipSource.mockRejectedValueOnce(
			new AisaLiveError(status, code),
		);
		const response = await aisaClipRender(
			request(renderPath),
			analysisId,
			clipId,
			renderId,
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			analysisId,
			clipId,
			renderId,
			mediaReady: true,
			sourceAvailability: availability,
			sourceRanges: [],
		});
	});

	it("reports a fully read composition with no exact revision as unavailable", async () => {
		mocks.provider.clipSource.mockResolvedValueOnce([]);
		const response = await aisaClipRender(
			request(renderPath),
			analysisId,
			clipId,
			renderId,
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			mediaReady: true,
			sourceAvailability: "unavailable",
			sourceRanges: [],
		});
	});

	it("streams only a safe provider-signed media range with no Platform credentials", async () => {
		const fetcher = vi.fn(
			async () =>
				new Response("mp4", {
					status: 206,
					headers: {
						"Content-Range": "bytes 0-2/9",
						"Content-Length": "3",
						"Content-Type": "video/mp4",
					},
				}),
		);
		vi.stubGlobal("fetch", fetcher);
		const response = await aisaClipMedia(
			request(`${renderPath}/media`, `${scope}&download=1`, {
				Range: "bytes=0-2",
			}),
			analysisId,
			clipId,
			renderId,
		);
		expect(mocks.provider.clipMedia).toHaveBeenCalledWith(
			analysisId,
			clipId,
			renderId,
		);
		expect(fetcher).toHaveBeenCalledWith(
			expect.stringMatching(/^https:\/\/storage\.googleapis\.com\//),
			expect.objectContaining({
				headers: { Range: "bytes=0-2" },
				redirect: "error",
				credentials: "omit",
			}),
		);
		expect(response.status).toBe(206);
		expect(response.headers.get("Content-Range")).toBe("bytes 0-2/9");
		expect(response.headers.get("Content-Disposition")).toContain("attachment");
		expect(await response.text()).toBe("mp4");
	});

	it("rejects other hosts and surfaces provider expiration without exposing a signed URL", async () => {
		const fetcher = vi.fn();
		vi.stubGlobal("fetch", fetcher);
		mocks.provider.clipMedia.mockResolvedValueOnce({
			url: "https://media.invalid/unsafe.mp4?X-Goog-Signature=synthetic",
			expiresAt: new Date(Date.now() + 60_000).toISOString(),
		});
		const mediaRequest = request(`${renderPath}/media`);
		expect(
			(await aisaClipMedia(mediaRequest, analysisId, clipId, renderId)).status,
		).toBe(502);
		expect(fetcher).not.toHaveBeenCalled();
		mocks.provider.clipMedia.mockRejectedValueOnce(
			new AisaLiveError(404, "LIVE_ANALYSIS_CLIP_MEDIA_EXPIRED"),
		);
		const expired = await aisaClipMedia(
			mediaRequest,
			analysisId,
			clipId,
			renderId,
		);
		expect(expired.status).toBe(404);
		expect(await expired.json()).toMatchObject({
			details: { code: "LIVE_ANALYSIS_CLIP_MEDIA_EXPIRED" },
		});
	});
});
