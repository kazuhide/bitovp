import type { StandaloneVodAnalysisBinding } from "@bitovp/core";
import { beforeEach, expect, it, vi } from "vitest";
import type { ServerContext } from "./context";
import { serveObjectDownload } from "./object-download";
import {
	downloadStandaloneVodAnalysis,
	standaloneVodAnalysisView,
} from "./standalone-vod-analysis";

vi.mock("./object-download", () => ({ serveObjectDownload: vi.fn() }));

const jobId = "00000000-0000-4000-8000-000000000001";
const organizationId = "00000000-0000-4000-8000-000000000002";
const outputCredentialId = "00000000-0000-4000-8000-000000000003";
const binding = {
	kind: "ENCODING",
	encodingJobId: jobId,
	scopeVersion: "00000000-0000-4000-8000-000000000004",
	accountId: "00000000-0000-4000-8000-000000000005",
	renderSource: true,
	source: {
		kind: "S3",
		inputKey: "main",
		id: "00000000-0000-4000-8000-000000000006",
		credentialId: "00000000-0000-4000-8000-000000000007",
		bucket: "input",
		key: "source.mp4",
	},
	destination: {
		kind: "S3",
		outputKey: "origin",
		id: "00000000-0000-4000-8000-000000000008",
		credentialId: outputCredentialId,
		bucket: "output",
		prefix: "job/vod-analysis",
	},
} satisfies StandaloneVodAnalysisBinding;
const path = `/api/encoding-jobs/${jobId}/standalone-analysis`;
const query = `?expectedOrganizationId=${organizationId}`;
const identity = { etag: '"verified"', size: 42 };
const metadataKey =
	"job/vod-analysis/analyses/analysis/analysis/asset-description.json";
const analysis = {
	id: "analysis",
	kind: "ANALYSIS",
	contentId: null,
	state: "READY",
	binding,
	outputCredentialId,
	analysisMetadata: { key: metadataKey, identity },
};
const render = {
	renderId: "render",
	clipId: "clip",
	title: "Trailer",
	kind: "INITIAL",
	key: "job/vod-analysis/clips/clipping/trailer.mp4",
	identity,
};
const clip = {
	id: "clipping",
	kind: "CLIP",
	contentId: null,
	state: "FINISHED",
	analysisTaskId: analysis.id,
	binding,
	outputCredentialId,
	renders: [render],
};
const findJob = vi.fn();
const findOperations = vi.fn();
const ctx = {
	tenant: { organizationId },
	prisma: {
		encodingJob: { findUnique: findJob },
		vodClipOperation: { findMany: findOperations },
	},
} as unknown as ServerContext;

beforeEach(() => {
	vi.resetAllMocks();
	findJob.mockResolvedValue({ id: jobId });
	findOperations.mockResolvedValue([analysis, clip]);
	vi.mocked(serveObjectDownload).mockResolvedValue(new Response());
});

it("publishes scoped URLs and downloads the pinned metadata and clip", async () => {
	const metadataUrl = `${path}/metadata${query}`;
	const renderUrl = `${path}/render-render${query}`;
	await expect(standaloneVodAnalysisView(ctx, jobId)).resolves.toMatchObject({
		state: "READY",
		clipState: "FINISHED",
		metadataUrl,
		clips: [{ id: "render", downloadUrl: renderUrl }],
	});
	expect(findOperations).toHaveBeenCalledWith(
		expect.objectContaining({
			where: expect.objectContaining({
				encodingJobId: jobId,
				requestKey: "encoding-launch",
			}),
		}),
	);
	for (const [url, file, key, contentType] of [
		[metadataUrl, "metadata", metadataKey, "application/json"],
		[renderUrl, "render-render", render.key, "video/mp4"],
	] as const) {
		const req = new Request(`https://bitovp.test${url}`);
		expect(
			(await downloadStandaloneVodAnalysis(ctx, req, jobId, file)).status,
		).toBe(200);
		expect(serveObjectDownload).toHaveBeenLastCalledWith(
			ctx,
			req,
			{
				credentialId: outputCredentialId,
				bucket: "output",
				key,
				size: identity.size,
				expect: identity,
				contentType,
			},
			file === "metadata" ? analysis.id : clip.id,
		);
	}
});

it("rejects a link opened without its organization or in a different organization", async () => {
	for (const suffix of ["", `?expectedOrganizationId=${jobId}`]) {
		const req = new Request(`https://bitovp.test${path}/metadata${suffix}`, {
			method: "HEAD",
		});
		expect(
			(await downloadStandaloneVodAnalysis(ctx, req, jobId, "metadata")).status,
		).toBe(409);
	}
	expect(findJob).not.toHaveBeenCalled();
	expect(serveObjectDownload).not.toHaveBeenCalled();
});

it("keeps artifacts outside their reserved object keys out of the view and download", async () => {
	findOperations.mockResolvedValue([
		{ ...analysis, analysisMetadata: { identity, key: "job/private.json" } },
		{ ...clip, renders: [{ ...render, key: "job/private.mp4" }] },
	]);
	await expect(standaloneVodAnalysisView(ctx, jobId)).resolves.toMatchObject({
		metadataUrl: undefined,
		clips: [],
	});
	for (const file of ["metadata", "render-render"]) {
		const req = new Request(`https://bitovp.test${path}/${file}${query}`);
		expect(
			(await downloadStandaloneVodAnalysis(ctx, req, jobId, file)).status,
		).toBe(404);
	}
	expect(serveObjectDownload).not.toHaveBeenCalled();
});

it("keeps Library analysis downloads after the encoding record is deleted", async () => {
	findJob.mockResolvedValue(null);
	const req = new Request(`https://bitovp.test${path}/metadata${query}`);
	expect(
		(await downloadStandaloneVodAnalysis(ctx, req, jobId, "metadata")).status,
	).toBe(404);
	expect(serveObjectDownload).not.toHaveBeenCalled();

	findOperations.mockResolvedValue([{ ...analysis, contentId: jobId }]);
	expect(
		(await downloadStandaloneVodAnalysis(ctx, req, jobId, "metadata")).status,
	).toBe(200);
	expect(serveObjectDownload).toHaveBeenCalledOnce();
});
