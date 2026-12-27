import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { encodingPlanSchema, enumerateQcTargets } from "@bitovp/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerContext } from "@/lib/server/context";
import { playbackCorsForManifest } from "@/lib/server/playback-cors";
import { GET } from "./route";

// Run the real route, resolver, storage binding and range transfer. Only
// substitute the tenant store and storage SDK factory.
const getObject = vi.fn();
const dispose = vi.fn();
const createBrowser = vi.fn();
vi.mock("@bitovp/storage", async (load) => ({
	...(await load<typeof import("@bitovp/storage")>()),
	createBrowserForCredential: (...args: unknown[]) => createBrowser(...args),
}));
const findUnique = vi.fn();
const get = vi.fn();
const revealSecret = vi.fn();
const revealVersioned = vi.fn();
const organizationId = "00000000-0000-4000-8000-000000000015";
const context = {
	tenant: { organizationId },
	credentials: { get, revealSecret, revealVersioned },
	prisma: { vmafJob: { findUnique }, encodingJob: { findUnique } },
};
vi.mock("@/lib/server/context", () => ({ getServerContext: () => context }));
vi.mock("@/lib/server/feature-flags", () => ({
	requireQcVmafEnabled: () => null,
}));

const id = "00000000-0000-4000-8000-000000000011";
const resultId = "00000000-0000-4000-8000-000000000012";
const credentialId = "00000000-0000-4000-8000-000000000013";
const identity = { size: 10, etag: '"e1"', versionId: "blob-version" };
const updatedAt = new Date(1000);
const original = {
	provider: "AZURE_BLOB",
	config: { accountName: "alpha" },
	updatedAt,
	organizationId,
};
const output = {
	key: "origin",
	kind: "AZURE",
	credentialId,
	container: "videos",
};
function fixture(
	outputs: unknown[] = [{ ...output, expectedAccountName: "alpha" }],
) {
	const plan = encodingPlanSchema.parse({
		...JSON.parse(
			readFileSync(
				resolve(
					process.cwd(),
					"../../packages/core/src/plan/__fixtures__/fixed-bitrate-hls-on-aws.plan.json",
				),
				"utf8",
			),
		),
		outputs,
		qc: { vmaf: true, banding: true },
	});
	const target = enumerateQcTargets(plan)[0];
	if (!target) throw new Error("Missing fixture target");
	return {
		id,
		mode: "VOD",
		params: { reference: { fps: 24 }, banding: true },
		encodingJob: { plan },
		results: [
			{
				id: resultId,
				renditionRef: { renditionKey: target.renditionKey },
				provenance: {
					distorted: {
						bucket: output.container,
						key: target.distorted.path,
						pinned: true,
						bytes: identity.size,
						identity,
					},
				},
			},
		],
	};
}
const call = (query = "") =>
	GET(
		new Request(
			`http://test/api/vmaf-jobs/${id}/preview?resultId=${resultId}${query || "&metric=vmaf2"}`,
			{ headers: { range: "bytes=1-3" } },
		),
		{ params: Promise.resolve({ id }) },
	);
beforeEach(() => {
	vi.resetAllMocks();
	findUnique.mockResolvedValue(fixture());
	get.mockResolvedValue(original);
	revealVersioned.mockResolvedValue({ ...original, secret: "{}" });
	revealSecret.mockResolvedValue("{}");
	createBrowser.mockReturnValue({ getObject, dispose });
	getObject.mockImplementation(() => Readable.from([Buffer.from("abc")]));
});

describe("saved Azure output account", () => {
	it.each([
		"",
		"&metric=banding",
	])("rejects rotation even after a successful range read for %s", async (query) => {
		const before = await call(query);
		expect(before.status).toBe(206);
		expect(await before.text()).toBe("abc");
		expect(get).toHaveBeenCalledWith(credentialId);
		expect(getObject).toHaveBeenCalledWith(
			expect.objectContaining({
				bucket: "videos",
				expect: identity,
				range: { start: 1, end: 3 },
			}),
		);
		expect(dispose).toHaveBeenCalledOnce();
		get.mockResolvedValue({ ...original, config: { accountName: "bravo" } });
		const after = await call(query);
		expect(after.status).toBe(409);
		expect(after.headers.get("cache-control")).toBe("private, no-store");
		expect(await after.text()).not.toMatch(/videos|alpha|bravo|blob-version/);
		expect(revealVersioned).toHaveBeenCalledOnce();
		expect(revealSecret).not.toHaveBeenCalled();
		expect(createBrowser).toHaveBeenCalledOnce();
		expect(getObject).toHaveBeenCalledOnce();
	});

	it.each([
		null,
		{ ...original, provider: "AWS_S3" },
		{ ...original, config: {} },
		{ ...original, organizationId: "another" },
	])("rejects missing, foreign or incompatible credentials before decryption %#", async (credential) => {
		get.mockResolvedValue(credential);
		expect((await call()).status).toBe(409);
		expect(revealSecret).not.toHaveBeenCalled();
		expect(revealVersioned).not.toHaveBeenCalled();
		expect(createBrowser).not.toHaveBeenCalled();
	});

	it.each([
		{ updatedAt: new Date(1001) },
		{ provider: "AWS_S3" },
	])("rejects credential changes between metadata read and decryption %#", async (change) => {
		revealVersioned.mockResolvedValue({ ...original, ...change, secret: "{}" });
		expect((await call()).status).toBe(409);
		expect(revealVersioned).toHaveBeenCalledOnce();
		expect(createBrowser).not.toHaveBeenCalled();
	});

	it("keeps the single unpinned legacy path only when the container is unambiguous", async () => {
		findUnique.mockResolvedValueOnce(
			fixture([output, { ...output, key: "other", credentialId: id }]),
		);
		expect((await call()).status).toBe(409);
		expect(get).not.toHaveBeenCalled();
		findUnique.mockResolvedValueOnce(fixture([output]));
		expect((await call()).status).toBe(206);
		expect(getObject).toHaveBeenCalledOnce();
	});

	it("uses the measured output's pin when two accounts share a container name", async () => {
		findUnique.mockResolvedValue(
			fixture([
				{
					...output,
					key: "other",
					credentialId: id,
					expectedAccountName: "bravo",
				},
				{ ...output, expectedAccountName: "alpha" },
			]),
		);
		expect((await call()).status).toBe(206);
		expect(get).toHaveBeenCalledWith(credentialId);
		get.mockResolvedValue({ ...original, config: { accountName: "bravo" } });
		expect((await call()).status).toBe(409);
		expect(getObject).toHaveBeenCalledOnce();
	});

	it("checks the account before attributing a declared CDN or probing bucket CORS", async () => {
		const { plan } = fixture().encodingJob;
		findUnique.mockResolvedValue({ plan });
		const check = () =>
			playbackCorsForManifest(context as unknown as ServerContext, {
				id,
				scope: "vod",
				manifestKey: plan.manifests[0]?.key ?? "",
				origin: "https://example.org",
			});
		const config = { publicBaseUrls: { videos: "https://cdn.example.org" } };
		findUnique.mockResolvedValueOnce(
			fixture([output, { ...output, key: "other", credentialId: id }])
				.encodingJob,
		);
		expect(await check()).toMatchObject({
			supported: false,
			reason: "NOT_FOUND",
		});
		expect(get).not.toHaveBeenCalled();
		get.mockResolvedValueOnce({
			...original,
			config: { ...config, accountName: "bravo" },
		});
		expect(await check()).toMatchObject({
			supported: false,
			reason: "NOT_FOUND",
		});
		get.mockResolvedValueOnce({
			...original,
			config: { ...config, accountName: "alpha" },
		});
		expect(await check()).toMatchObject({
			supported: false,
			reason: "DECLARED_BASE",
		});
		expect(revealSecret).not.toHaveBeenCalled();
		expect(revealVersioned).not.toHaveBeenCalled();
		expect(createBrowser).not.toHaveBeenCalled();
	});
});
