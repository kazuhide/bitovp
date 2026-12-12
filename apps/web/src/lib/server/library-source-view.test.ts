import { createHash } from "node:crypto";
import { MAX_SCENE_ANALYSIS_BYTES, normalizeSceneAnalysis } from "@bitovp/core";
import type { AppPrismaClient } from "@bitovp/db";
import { describe, expect, it, vi } from "vitest";
import storagePlan from "../../../../../packages/core/src/plan/__fixtures__/ai-scene-analysis-passthrough-test.plan.json";

vi.mock("server-only", () => ({}));
vi.mock("./context", () => ({ getServerContext: vi.fn() }));

import { sourceView } from "./library";

const raw = {
	metadata: { version: "1.0" },
	duration: 10,
	inputLanguageCodes: ["ja"],
	ratings: [{ region: "TEST", rating: "A", system: "Example" }],
	futureAnalysis: { zero: 0, disabled: false, absent: null, empty: "" },
	credits: {
		persons: [{ name: "Person A", role: "Director", department: "Production" }],
		songs: [{ name: "Song A", artist: "Artist A" }],
		copyright: "Example",
	},
	scenes: [
		{
			id: "a1111111-1111-4111-8111-111111111111",
			startInSeconds: 0,
			endInSeconds: 10,
			content: {
				dynamics: { tension: "High", pacing: "Fast" },
				settings: [
					{ location: { name: "Garden" }, atmosphere: { mood: "Quiet" } },
				],
			},
			shots: [
				{
					startInSeconds: 5,
					endInSeconds: 10,
					mainSubjects: [
						{
							classification: "person",
							description: "Out-of-range observation",
							appearanceTimeInSeconds: 9,
							centerX: 50,
							centerY: 50,
						},
					],
				},
			],
		},
	],
	privateProviderPayload: {
		token: "private-secret",
		url: "https://private.example",
	},
};
const stored = normalizeSceneAnalysis({ metadata: raw.metadata, duration: 10 });

function database(
	retainedRaw: unknown,
	document: unknown = stored,
	sourceOverrides: Record<string, unknown> = {},
) {
	const row: Record<string, unknown> = {
		id: "analysis-1",
		locale: "en",
		createdAt: new Date("2026-09-15"),
		raw: retainedRaw,
		document,
	};
	const findFirst = vi.fn(
		async ({
			select,
			where,
		}: {
			select: Record<string, boolean>;
			where: { locale: string };
		}) =>
			where.locale === row.locale
				? Object.fromEntries(Object.entries(row).filter(([key]) => select[key]))
				: null,
	);
	const db = {
		librarySource: {
			findUnique: vi.fn(async () => ({
				id: "source-1",
				jobId: null,
				originalJobId: "job-1",
				state: "READY",
				error: null,
				locales: ["en"],
				snapshot: {
					schemaVersion: 1,
					kind: "VOD_JOB",
					name: "Asset",
					planHash: "hash",
					identity: "UNVERIFIED",
					inputs: [],
					playbackLinks: [],
					qcVerdict: null,
					qcOverriddenAt: null,
				},
				...sourceOverrides,
			})),
		},
		sceneAnalysisRevision: { findFirst },
		contentRevision: { findMany: vi.fn(async () => []) },
	};
	return { db: db as unknown as AppPrismaClient, row };
}

describe("Library source detail retained-raw projection", () => {
	it("withholds legacy signed storage paths with and without HDR input provenance after the job was deleted", async () => {
		const inputs = [
			{ name: "Ordinary", path: "media/take?2.mxf", pathKind: "OBJECT_KEY" },
			{
				name: "Version",
				path: "media/take.mxf?version=2",
				pathKind: "OBJECT_KEY",
			},
			{ name: "Annotation", path: "reels/Scene#2?auth=review" },
			{ name: "Flag", path: "reels/take.mxf?key", pathKind: "OBJECT_KEY" },
			{
				name: "Storage",
				path: "reels/take.mxf?auth=review",
				pathKind: "OBJECT_KEY",
			},
			{
				name: "Network",
				path: "reels/take.mxf?ticket=LIBRARY_SIGNATURE",
				pathKind: "HTTPS_PATH",
			},
			{ name: "Unidentified", path: "reels/take.mxf?opaque=LIBRARY_SIGNATURE" },
			{
				name: "Archive reel",
				path: "///reels@day/take.mxf",
				pathKind: "OBJECT_KEY",
			},
			{
				name: "Normalized authority",
				path: "h\tttps://fixture:LIBRARY_CREDENTIAL@fixture.invalid/take.mxf",
			},
			{
				name: "Source",
				path: "https:////fixture:LIBRARY_CREDENTIAL@fixture.invalid/media",
			},
			{
				name: "Relative authority",
				path: "////fixture:LIBRARY_CREDENTIAL@fixture.invalid/media",
			},
			{
				name: "Relative auth",
				path: "/private/take.mov?auth=LIBRARY_SIGNATURE",
			},
			{
				name: "Relative token",
				path: "assets/clip.mxf?hdnts=LIBRARY_SIGNATURE",
			},
			{
				name: "Private origin",
				path: "assets/clip.mxf?origin-param=exp%3D23~hmac%3DLIBRARY_SIGNATURE",
			},
			{ name: "Archive", path: "reels:day/Scene&key=take#2.mxf" },
			{ name: "Query", path: "other.mxf?format=vod&key=LIBRARY_SIGNATURE" },
			{
				name: "Old capture",
				path: "//fixture:LIBRARY_CREDENTIAL@fixture.invalid/picture.mxf",
			},
			{
				name: "Extra separators",
				path: "///fixture.invalid/take.mxf?ticket=LIBRARY_SIGNATURE",
			},
			{
				name: "Username-only authority",
				path: "///LIBRARY_CREDENTIAL@fixture.invalid/picture.mxf",
			},
			{
				name: "Bound HDR",
				path: "assets/scene.json?token=LIBRARY_SIGNATURE",
				hdr10Plus: { streamKey: "hdr", inputKey: "main", role: "METADATA" },
			},
		];
		const { db } = database(raw, stored, {
			snapshot: {
				schemaVersion: 1,
				kind: "VOD_JOB",
				name: "Asset",
				planHash: "hash",
				identity: "UNVERIFIED",
				inputs,
				playbackLinks: [],
				qcVerdict: null,
				qcOverriddenAt: null,
			},
		});
		const result = await sourceView(
			db,
			"source-1",
			"00000000-0000-4000-8000-000000000001",
		);
		expect(JSON.stringify(result)).not.toMatch(
			/LIBRARY_CREDENTIAL|LIBRARY_SIGNATURE/,
		);
		expect(result?.snapshot.inputs.map((i) => i.path)).toEqual([
			"media/take?2.mxf",
			"media/take.mxf?version=2",
			"reels/Scene#2?auth=review",
			"reels/take.mxf?key",
			"reels/take.mxf?auth=review",
			"",
			"",
			"///reels@day/take.mxf",
			"",
			"",
			"",
			"",
			"",
			"",
			"reels:day/Scene&key=take#2.mxf",
			"",
			"",
			"",
			"",
			"",
		]);
	});
	it("uses confirmed object provenance for ambiguous stored paths, including a retained matching job", async () => {
		const path = "///reels:scene@day/take.mxf";
		const plan = {
			...storagePlan,
			ingest: storagePlan.ingest.map((row) => ({ ...row, inputPath: path })),
		};
		const digest = createHash("sha256")
			.update(JSON.stringify(plan))
			.digest("hex");
		async function visible(
			storedKind: boolean,
			jobId: string | null,
			planHash: string,
		) {
			const { db } = database(raw, stored, {
				jobId,
				snapshot: {
					schemaVersion: 1,
					kind: "VOD_JOB",
					name: "Asset",
					planHash,
					identity: "UNVERIFIED",
					inputs: [
						{
							name: plan.inputs[0]?.name,
							path,
							...(storedKind ? { pathKind: "OBJECT_KEY" } : {}),
						},
						{ name: "Historic network input", path },
						{
							name: "Unknown endpoint",
							path: "///private-account@fixture.invalid/take",
						},
						{
							name: "Historical network query",
							path: "///fixture.invalid/take?ticket=LIBRARY_PRIVATE",
						},
						{
							name: "Explicit storage with network authority",
							pathKind: "OBJECT_KEY",
							path: "//test:LIBRARY_PRIVATE@fixture.invalid/take",
						},
						{
							name: "Untrusted source",
							path: "\u0001//test:LIBRARY_PRIVATE@fixture.invalid/media",
						},
						{
							name: "Earlier network source",
							path: "///test@example.test:LIBRARY_PRIVATE@fixture.invalid/media",
						},
					],
					fileOutputs: [],
					playbackLinks: [],
					qcVerdict: null,
					qcOverriddenAt: null,
				},
			});
			Object.assign(db, {
				encodingJob: { findMany: vi.fn(async () => [{ id: "job-1", plan }]) },
				credential: { findMany: vi.fn(async () => []) },
			});
			const out = await sourceView(
				db,
				"source-1",
				"00000000-0000-4000-8000-000000000001",
			);
			expect(JSON.stringify(out)).not.toContain("LIBRARY_PRIVATE");
			expect(out.snapshot.inputs[0]).not.toHaveProperty("pathKind");
			return out.snapshot.inputs.map((input) => input.path);
		}
		expect(await visible(true, null, digest)).toEqual([
			path,
			"",
			"",
			"",
			"",
			"",
			"",
		]);
		expect(await visible(false, "job-1", digest)).toEqual([
			path,
			"",
			"",
			"",
			"",
			"",
			"",
		]);
		expect(await visible(false, "job-1", "changed")).toEqual([
			"",
			"",
			"",
			"",
			"",
			"",
			"",
		]);
		expect(await visible(false, null, digest)).toEqual([
			"",
			"",
			"",
			"",
			"",
			"",
			"",
		]);
	});
	it("includes default English on legacy sources without inventing its analysis or import success", async () => {
		const { db, row } = database(raw, stored, { locales: ["ja"] });
		row.locale = "ja";
		const view = await sourceView(
			db,
			"source-1",
			"00000000-0000-4000-8000-000000000001",
		);
		expect(view.locales).toEqual(["ja", "en"]);
		expect(view.analyses.map((analysis) => analysis.locale)).toEqual(["ja"]);
		expect(view.state).toBe("ERROR");
	});
	it("returns retained default English on a legacy source even if its locale list omitted it", async () => {
		const { db } = database(raw, stored, { locales: ["ja"] });
		const view = await sourceView(
			db,
			"source-1",
			"00000000-0000-4000-8000-000000000001",
		);
		expect(view.locales).toEqual(["ja", "en"]);
		expect(view.analyses.map((analysis) => analysis.locale)).toEqual(["en"]);
	});
	it("keeps non-AISA sources free of invented English analysis", async () => {
		const { db } = database(raw, stored, { locales: [] });
		const view = await sourceView(
			db,
			"source-1",
			"00000000-0000-4000-8000-000000000001",
		);
		expect(view.locales).toEqual([]);
		expect(view.analyses).toEqual([]);
		expect(view.state).toBe("READY");
	});
	it("returns retained QC scores without exposing internal native score reuse records", async () => {
		const qcEvidence = [
			{
				id: "measurement",
				results: [
					{
						id: "fresh",
						pooled: { mean: 90 },
						provenance: {
							localExecution: { requestedDecode: "auto" },
							verifiedNativeScore: { receiptSha256: "a".repeat(64) },
						},
					},
					{
						id: "reused",
						pooled: { mean: 91 },
						provenance: {
							localExecution: { reusedVerifiedResult: true },
							reusedNativeScore: { receiptSha256: "b".repeat(64) },
						},
					},
					{ id: "legacy", pooled: { mean: 89 }, provenance: null },
				],
			},
		];
		const { db } = database(raw, stored, {
			snapshot: {
				schemaVersion: 1,
				kind: "VOD_JOB",
				name: "Asset",
				planHash: "hash",
				identity: "UNVERIFIED",
				inputs: [],
				playbackLinks: [],
				qcVerdict: null,
				qcOverriddenAt: null,
				qcEvidence,
			},
		});
		const before = structuredClone(qcEvidence);
		const view = await sourceView(
			db,
			"source-1",
			"00000000-0000-4000-8000-000000000001",
		);
		expect(view.snapshot.qcEvidence).toEqual([
			{
				id: "measurement",
				results: [
					{
						id: "fresh",
						pooled: { mean: 90 },
						provenance: { localExecution: { requestedDecode: "auto" } },
					},
					{
						id: "reused",
						pooled: { mean: 91 },
						provenance: { localExecution: { reusedVerifiedResult: true } },
					},
					{ id: "legacy", pooled: { mean: 89 }, provenance: null },
				],
			},
		]);
		expect(qcEvidence).toEqual(before);
	});
	it("recovers scene context and sanitized provider fields without changing history", async () => {
		const { db, row } = database(raw);
		const before = JSON.stringify(row);
		const view = await sourceView(
			db,
			"source-1",
			"00000000-0000-4000-8000-000000000001",
		);
		expect(view.analyses[0]?.document.scenes[0]?.content).toMatchObject({
			dynamics: { tension: "High", pacing: "Fast" },
			settings: [
				{ location: { name: "Garden" }, atmosphere: { mood: "Quiet" } },
			],
		});
		expect(view.analyses[0]?.document.omittedSubjectCount).toBe(1);
		expect(view.analyses[0]?.document).toMatchObject({
			credits: raw.credits,
			inputLanguageCodes: raw.inputLanguageCodes,
			ratings: raw.ratings,
		});
		expect(JSON.stringify(view)).not.toMatch(/private-secret|"raw"/);
		expect(view.analyses[0]?.providerAnalysis).toMatchObject({
			source: "PROVIDER",
			data: {
				inputLanguageCodes: raw.inputLanguageCodes,
				ratings: raw.ratings,
				futureAnalysis: raw.futureAnalysis,
				credits: raw.credits,
				privateProviderPayload: {
					token: "[REDACTED]",
					url: "https://private.example",
				},
			},
		});
		expect(JSON.stringify(row)).toBe(before);
	});
	it.each([
		null,
		{ metadata: { version: "" } },
		{ ...raw, duration: -1 },
	])("falls back to validated stored data when retained raw is unavailable or invalid: %#", async (retainedRaw) => {
		const fallback = {
			...stored,
			omittedSubjectCount: 3,
			credits: raw.credits,
			token: "private-secret",
		};
		const { db } = database(retainedRaw, fallback);
		const view = await sourceView(
			db,
			"source-1",
			"00000000-0000-4000-8000-000000000001",
		);
		expect(view.analyses[0]?.document).toEqual({
			...stored,
			omittedSubjectCount: 3,
			credits: raw.credits,
		});
		expect(JSON.stringify(view)).not.toContain("private-secret");
		expect(view.analyses[0]?.providerAnalysis).toMatchObject({
			source: "NORMALIZED",
			data: { credits: raw.credits },
		});
	});
	it("refuses an invalid stored fallback instead of returning unvalidated metadata", async () => {
		const { db } = database(null, { duration: -1, token: "private-secret" });
		await expect(
			sourceView(db, "source-1", "00000000-0000-4000-8000-000000000001"),
		).rejects.toThrow();
	});
});

it("retains literal provider field names through read-time redaction without changing history", async () => {
	const extras = JSON.parse(
		'{"__proto__":{"token":"private-secret","value":"kept"}}',
	);
	const { db, row } = database({ ...raw, extras });
	const before = JSON.stringify(row);
	const view = await sourceView(
		db,
		"source-1",
		"00000000-0000-4000-8000-000000000001",
	);
	const analysis = view.analyses[0]?.providerAnalysis;
	expect(analysis?.source).toBe("PROVIDER");
	expect(JSON.stringify(analysis?.data)).toContain(
		'"__proto__":{"token":"[REDACTED]","value":"kept"}',
	);
	expect(JSON.stringify(view)).not.toContain("private-secret");
	expect(JSON.stringify(row)).toBe(before);
	expect(Object.hasOwn(Object.prototype, "value")).toBe(false);
});

it("keeps valid stored analysis when secret masking expands provider display beyond 8 MiB", async () => {
	const large = {
		...raw,
		extra: Array.from({ length: 500_000 }, () => ({ token: "x" })),
	};
	expect(Buffer.byteLength(JSON.stringify(large))).toBeLessThan(
		MAX_SCENE_ANALYSIS_BYTES,
	);
	const { db, row } = database(large);
	const view = await sourceView(
		db,
		"source-1",
		"00000000-0000-4000-8000-000000000001",
	);
	expect(view.analyses[0]?.providerAnalysis?.source).toBe("NORMALIZED");
	expect(view.analyses[0]?.document).toEqual(stored);
	expect(
		Buffer.byteLength(JSON.stringify(view.analyses[0]?.providerAnalysis?.data)),
	).toBeLessThanOrEqual(MAX_SCENE_ANALYSIS_BYTES);
	expect(row.raw).toBe(large);
});
