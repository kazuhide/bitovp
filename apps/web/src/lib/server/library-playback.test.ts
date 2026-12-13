import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { encodingPlanSchema } from "@bitovp/core";
import type { AppPrismaClient } from "@bitovp/db";
import { expect, it, vi } from "vitest";

vi.mock("./context", () => ({ getServerContext: vi.fn() }));
const browser = vi.hoisted(() => vi.fn());
vi.mock("./storage", () => ({ browserForCredentialId: browser }));
vi.mock("./library-editing-feature", () => ({
	isClipEditingAvailable: async () => false,
}));

import { GET as readFile } from "@/app/api/library/sources/[id]/media/route";
import { getServerContext, type ServerContext } from "./context";
import { listContents, sourceView } from "./library";
import {
	editingEligibility,
	requestEditingMedia,
} from "./library-editing-media";
import {
	enrichLibraryPlayback,
	libraryFileOutputsForSource,
} from "./library-playback";

const plan = encodingPlanSchema.parse(
	JSON.parse(
		readFileSync(
			join(
				__dirname,
				"../../../../../packages/core/src/plan/__fixtures__/fixed-bitrate-hls-on-aws.plan.json",
			),
			"utf8",
		),
	),
);
plan.muxings = [
	{
		key: "mp4",
		kind: "MP4",
		streamKey: "v360",
		filename: "video.mp4",
		destination: {
			outputKey: "origin",
			path: "output/",
			acl: "PUBLIC_READ",
		},
	},
];
plan.manifests = [];
const planHash = createHash("sha256")
	.update(JSON.stringify(plan))
	.digest("hex");
const stored = {
	key: "old",
	kind: "HLS" as const,
	label: "Retained",
	url: "https://old.example/a.m3u8",
	path: "a.m3u8",
	via: "derived",
};
const sourceId = "a1111111-1111-4111-8111-111111111111";
const source = { sourceId, jobId: "job-1", planHash, playbackLinks: [stored] };
const fileOutputs = [
	{
		key: "mp4:mp4",
		kind: "MP4" as const,
		credentialId: "00000000-0000-4000-8000-000000000002",
		bucket: "sample-output-bucket",
		path: "output/video.mp4",
	},
];
const mediaUrl = `/api/library/sources/${sourceId}/media?key=mp4%3Amp4&expectedOrganizationId=00000000-0000-4000-8000-000000000001`;
function progressiveWebmPlan() {
	return encodingPlanSchema.parse({
		...plan,
		renditions: [
			{
				key: "v360",
				codec: "VP9",
				ingestKey: "video",
				height: 360,
				bitrate: 600000,
			},
			{
				key: "a96",
				codec: "OPUS",
				ingestKey: "video",
				rate: 48000,
				bitrate: 96000,
			},
		],
		muxings: [
			{
				key: "webm",
				kind: "PROGRESSIVE_WEBM",
				streamKey: "v360",
				additionalStreamKeys: ["a96"],
				filename: "sequence.webm",
				destination: { outputKey: "origin", path: "output/", acl: "PRIVATE" },
			},
		],
	});
}
function database(jobs = [{ id: "job-1", plan }]) {
	const db = {
		$transaction: vi.fn(async function <T>(
			this: AppPrismaClient,
			callback: (tx: AppPrismaClient) => Promise<T>,
		) {
			return callback(this);
		}),
		encodingJob: { findMany: vi.fn(async () => jobs) },
		credential: {
			findMany: vi.fn(async () => [
				{
					id: plan.outputs[0]?.credentialId,
					provider: "AWS_S3",
					config: { region: "ap-northeast-1", privateExtra: "never-expose" },
				},
			]),
		},
	};
	return { db, prisma: db as unknown as AppPrismaClient };
}
function catalogQueries(items: Record<string, unknown>[]) {
	return vi.fn(async (sql: TemplateStringsArray, ...values: unknown[]) => {
		if (sql.join("").includes("AS candidates"))
			return [
				{
					candidates: items,
					scanned: items.length,
					cursorId: items.at(-1)?.id,
					cursorUpdatedAt: new Date(0),
				},
			];
		const ids = values[0] as string[];
		const fields = [
			"id",
			"title",
			"description",
			"tags",
			"locale",
			"revision",
			"archived",
			"updatedAt",
			"analysisSummary",
		];
		return [
			{
				items: items
					.filter((item) => ids.includes(item.id as string))
					.map((item) =>
						Object.fromEntries(fields.map((key) => [key, item[key]])),
					),
			},
		];
	});
}
it("adds legacy MP4 links in batches while preserving stored manifests and narrowing credential reads", async () => {
	const { db, prisma } = database();
	const result = await enrichLibraryPlayback(
		prisma,
		[source, source],
		"00000000-0000-4000-8000-000000000001",
	);
	expect(result[0]).toEqual([
		stored,
		expect.objectContaining({
			kind: "MP4",
			url: mediaUrl,
		}),
	]);
	expect(result[1]).toEqual(result[0]);
	expect(db.encodingJob.findMany).toHaveBeenCalledTimes(1);
	expect(db.encodingJob.findMany).toHaveBeenCalledWith({
		where: { id: { in: ["job-1"] } },
		select: { id: true, plan: true },
	});
	expect(db.credential.findMany).toHaveBeenCalledTimes(1);
	expect(db.credential.findMany).toHaveBeenCalledWith({
		where: { id: { in: [plan.outputs[0]?.credentialId] } },
		select: { id: true, provider: true, config: true },
	});
	expect(JSON.stringify(result)).not.toContain("never-expose");
	expect(source.playbackLinks).toEqual([stored]);
});
it("recovers an empty Progressive WebM capture only from its identical retained plan without modifying history", async () => {
	const webm = progressiveWebmPlan();
	const { prisma } = database([{ id: "job-1", plan: webm }]);
	const input = {
		...source,
		planHash: createHash("sha256").update(JSON.stringify(webm)).digest("hex"),
		fileOutputs: [],
		playbackLinks: [],
	};
	const before = structuredClone(input);
	expect(await libraryFileOutputsForSource(prisma, input)).toEqual([
		expect.objectContaining({
			kind: "WEBM",
			key: "webm:webm",
			path: "output/sequence.webm",
		}),
	]);
	const [links] = await enrichLibraryPlayback(
		prisma,
		[input],
		"00000000-0000-4000-8000-000000000001",
	);
	expect(links).toEqual([
		expect.objectContaining({
			kind: "WEBM",
			url: `/api/library/sources/${sourceId}/media?key=webm%3Awebm&expectedOrganizationId=00000000-0000-4000-8000-000000000001`,
		}),
	]);
	expect(input).toEqual(before);
	for (const changed of [
		{ ...input, planHash: "changed" },
		{ ...input, jobId: null },
	]) {
		expect(await libraryFileOutputsForSource(prisma, changed)).toEqual([]);
		expect(
			await enrichLibraryPlayback(
				prisma,
				[changed],
				"00000000-0000-4000-8000-000000000001",
			),
		).toEqual([[]]);
	}
	expect(
		await enrichLibraryPlayback(
			database([]).prisma,
			[input],
			"00000000-0000-4000-8000-000000000001",
		),
	).toEqual([[]]);
});
it("does not use an empty file capture as general authority for MP4 or unreadable WebM credentials", async () => {
	const empty = { ...source, fileOutputs: [], playbackLinks: [] };
	expect(await libraryFileOutputsForSource(database().prisma, empty)).toEqual(
		[],
	);
	expect(
		await enrichLibraryPlayback(
			database().prisma,
			[empty],
			"00000000-0000-4000-8000-000000000001",
		),
	).toEqual([[]]);
	const webm = progressiveWebmPlan();
	const { db, prisma } = database([{ id: "job-1", plan: webm }]);
	db.credential.findMany.mockResolvedValue([]);
	const input = {
		...empty,
		planHash: createHash("sha256").update(JSON.stringify(webm)).digest("hex"),
	};
	expect(await libraryFileOutputsForSource(prisma, input)).toEqual([]);
	const [links] = await enrichLibraryPlayback(
		prisma,
		[input],
		"00000000-0000-4000-8000-000000000001",
	);
	expect(links?.[0]).toMatchObject({
		kind: "WEBM",
		url: null,
		reason: { code: "NO_CREDENTIAL" },
	});
});
it("classifies an already-captured empty Progressive WebM as private playback before catalog filtering", async () => {
	const webm = progressiveWebmPlan();
	const { db } = database([{ id: "job-1", plan: webm }]);
	const item = {
		id: "content-webm",
		title: "WebM",
		description: "",
		tags: [],
		locale: "und",
		revision: 1,
		archived: false,
		updatedAt: "2026-11-13",
		playbackLinks: [],
		fileOutputs: [],
		analysisSummary: null,
		sourceJobId: "job-1",
		sourceId,
		planHash: createHash("sha256").update(JSON.stringify(webm)).digest("hex"),
	};
	const prisma = {
		...db,
		$queryRaw: catalogQueries([item]),
	} as unknown as AppPrismaClient;
	const result = await listContents(
		prisma,
		{ q: "", archived: "false", offset: 0, playback: "playback" },
		"00000000-0000-4000-8000-000000000001",
	);
	expect(result.counts).toEqual({ all: 1, playback: 1, metadata: 0 });
	expect(result.items[0]?.catalogMetadata.formats).toEqual(["WEBM"]);
	expect(result.items[0]?.catalogPreview?.url).toContain(
		"/api/library/sources/",
	);
});
it("does not invent outputs for a deleted job or changed plan", async () => {
	const { db, prisma } = database();
	expect(
		await enrichLibraryPlayback(
			prisma,
			[{ ...source, jobId: null }],
			"00000000-0000-4000-8000-000000000001",
		),
	).toEqual([[stored]]);
	expect(db.encodingJob.findMany).not.toHaveBeenCalled();
	expect(
		await enrichLibraryPlayback(
			prisma,
			[{ ...source, planHash: "changed" }],
			"00000000-0000-4000-8000-000000000001",
		),
	).toEqual([[stored]]);
	expect(db.credential.findMany).not.toHaveBeenCalled();
	const missing = database([]);
	expect(
		await enrichLibraryPlayback(
			missing.prisma,
			[source],
			"00000000-0000-4000-8000-000000000001",
		),
	).toEqual([[stored]]);
});
it("keeps already captured MP4 URLs and does not read live job data", async () => {
	const { db, prisma } = database();
	const playbackLinks = [
		{
			...stored,
			kind: "MP4" as const,
			url: "https://retained.example/video.mp4",
		},
	];
	expect(
		await enrichLibraryPlayback(
			prisma,
			[{ ...source, playbackLinks }],
			"00000000-0000-4000-8000-000000000001",
		),
	).toEqual([playbackLinks]);
	expect(db.encodingJob.findMany).not.toHaveBeenCalled();
	expect(db.credential.findMany).not.toHaveBeenCalled();
});
it("projects legacy MP4 on source detail without modifying the retained snapshot", async () => {
	const { db } = database();
	const snapshot = {
		schemaVersion: 1,
		kind: "VOD_JOB",
		name: "Old asset",
		planHash,
		identity: "UNVERIFIED",
		inputs: [],
		playbackLinks: [],
		qcVerdict: null,
		qcOverriddenAt: null,
	};
	const before = JSON.stringify(snapshot);
	const prisma = {
		...db,
		librarySource: {
			findUnique: vi.fn(async () => ({
				id: sourceId,
				jobId: "job-1",
				originalJobId: "job-1",
				state: "READY",
				error: null,
				locales: [],
				snapshot,
			})),
		},
		contentRevision: { findMany: vi.fn(async () => []) },
	} as unknown as AppPrismaClient;
	const view = await sourceView(
		prisma,
		sourceId,
		"00000000-0000-4000-8000-000000000001",
	);
	expect(view.snapshot.playbackLinks).toEqual([
		expect.objectContaining({ kind: "MP4" }),
	]);
	expect(JSON.stringify(snapshot)).toBe(before);
	expect(JSON.stringify(view)).not.toContain("never-expose");
});
it("projects legacy MP4 catalog previews in one batch and strips internal projection data", async () => {
	const { db } = database();
	const item = {
		id: "content-1",
		title: "Old asset",
		description: "",
		tags: [],
		locale: "und",
		revision: 1,
		archived: false,
		updatedAt: "2026-09-30",
		playbackLinks: [],
		analysisSummary: null,
		sourceJobId: "job-1",
		sourceId,
		planHash,
	};
	const prisma = {
		...db,
		$queryRaw: catalogQueries([item, { ...item, id: "content-2" }]),
	} as unknown as AppPrismaClient;
	const result = await listContents(
		prisma,
		{
			q: "",
			archived: "false",
			offset: 0,
		},
		"00000000-0000-4000-8000-000000000001",
	);
	expect(result.items.map((entry) => entry.catalogPreview?.kind)).toEqual([
		"MP4",
		"MP4",
	]);
	expect(db.encodingJob.findMany).toHaveBeenCalledTimes(1);
	expect(db.credential.findMany).toHaveBeenCalledTimes(1);
	expect(result.items[0]).not.toHaveProperty("sourceJobId");
	expect(result.items[0]).not.toHaveProperty("sourceId");
	expect(result.items[0]).not.toHaveProperty("planHash");
	expect(result.items[0]).not.toHaveProperty("playbackLinks");
	expect(JSON.stringify(result)).not.toContain("never-expose");
});
it.each([
	"MP4",
	"WEBM",
] as const)("retains exact stored %s locators after deletion and checks only public credential metadata", async (kind) => {
	const { db, prisma } = database();
	const files = fileOutputs.map((file) => ({
		...file,
		kind,
		key: `${kind.toLowerCase()}:mp4`,
		path: `output/video.${kind.toLowerCase()}`,
	}));
	const input = {
		...source,
		jobId: null,
		fileOutputs: files,
		playbackLinks: [
			{
				...stored,
				key: files[0]?.key ?? "",
				kind,
				url: null,
				reason: { code: "NOT_PUBLIC" },
			},
		],
	};
	expect(await libraryFileOutputsForSource(prisma, input)).toEqual(files);
	const [links] = await enrichLibraryPlayback(
		prisma,
		[input],
		"00000000-0000-4000-8000-000000000001",
	);
	expect(links?.[0]).toMatchObject({
		url: `/api/library/sources/${sourceId}/media?key=${encodeURIComponent(files[0]?.key ?? "")}&expectedOrganizationId=00000000-0000-4000-8000-000000000001`,
		kind,
	});
	expect(links?.[0]).not.toHaveProperty("reason");
	expect(db.encodingJob.findMany).not.toHaveBeenCalled();
	expect(db.credential.findMany).toHaveBeenCalledTimes(2);
	expect(db.credential.findMany).toHaveBeenCalledWith({
		where: { id: { in: [files[0]?.credentialId] } },
		select: { id: true, provider: true, config: true },
	});
	db.credential.findMany.mockResolvedValue([]);
	expect(await libraryFileOutputsForSource(prisma, input)).toEqual([]);
	const publicUrl = `https://media.example.org/video.${kind.toLowerCase()}`;
	const [privateOnly, publicOnly] = await enrichLibraryPlayback(
		prisma,
		[
			input,
			{
				...input,
				playbackLinks: input.playbackLinks.map((link) => ({
					...link,
					url: publicUrl,
					reason: undefined,
				})),
			},
		],
		"00000000-0000-4000-8000-000000000001",
	);
	expect(privateOnly?.[0]).toMatchObject({
		kind,
		url: null,
		reason: { code: "NO_CREDENTIAL" },
	});
	expect(publicOnly?.[0]?.url).toBe(publicUrl);
});
it("projects a legacy concat QC WebM without direct-ingest or normal-MP4 assumptions", async () => {
	const qc = encodingPlanSchema.parse({
		...plan,
		qc: { vmaf: true, only: true },
		renditions: [
			{
				key: "v360",
				codec: "VP9",
				mode: "STANDARD",
				ingestKey: "clip",
				width: 640,
				height: 360,
				bitrate: 350000,
				rate: 24,
			},
		],
		trimmingStreams: [
			{
				key: "piece",
				kind: "TIME_BASED",
				sourceKey: "video",
				offset: 0,
				duration: 2,
			},
		],
		concatenationStreams: [
			{
				key: "clip",
				sources: [{ sourceKey: "piece", position: 0, isMain: true }],
			},
		],
		muxings: [
			{
				key: "segmented",
				kind: "WEBM",
				streamKey: "v360",
				destination: { outputKey: "origin", path: "output/", acl: "PRIVATE" },
			},
		],
	});
	const { db, prisma } = database([{ id: "job-1", plan: qc }]);
	const input = {
		...source,
		planHash: createHash("sha256").update(JSON.stringify(qc)).digest("hex"),
		playbackLinks: [],
	};
	const [links] = await enrichLibraryPlayback(
		prisma,
		[input],
		"00000000-0000-4000-8000-000000000001",
	);
	expect(links?.[0]).toMatchObject({
		kind: "WEBM",
		key: "qc-webm:v360",
		url: `/api/library/sources/${sourceId}/media?key=qc-webm%3Av360&expectedOrganizationId=00000000-0000-4000-8000-000000000001`,
	});
	expect(db.credential.findMany).toHaveBeenCalledWith(
		expect.objectContaining({
			where: { id: { in: [qc.outputs[0]?.credentialId] } },
		}),
	);
});

it("classifies legacy private MP4 beyond the first page with one batched plan and credential read", async () => {
	const { db } = database();
	const items = Array.from({ length: 30 }, (_, index) => ({
		id: `content-${index}`,
		title: "Retained asset",
		description: "",
		tags: [],
		locale: "und",
		revision: 1,
		archived: false,
		updatedAt: "2026-10-04",
		playbackLinks: [],
		analysisSummary: null,
		sourceJobId: index >= 28 ? "job-1" : null,
		sourceId,
		planHash,
	}));
	const prisma = {
		...db,
		$queryRaw: catalogQueries(items),
	} as unknown as AppPrismaClient;
	const result = await listContents(
		prisma,
		{
			q: "",
			archived: "false",
			offset: 0,
			playback: "playback",
		},
		"00000000-0000-4000-8000-000000000001",
	);
	expect(result.counts).toEqual({ all: 30, playback: 2, metadata: 28 });
	expect(result.total).toBe(2);
	expect(result.items.map((item) => item.id)).toEqual([
		"content-28",
		"content-29",
	]);
	expect(result.items.map((item) => item.catalogMetadata.formats)).toEqual([
		["MP4"],
		["MP4"],
	]);
	expect(db.encodingJob.findMany).toHaveBeenCalledOnce();
	expect(db.credential.findMany).toHaveBeenCalledOnce();
});
it("resolves legacy media locators only from the identical retained job plan", async () => {
	const { prisma } = database();
	expect(await libraryFileOutputsForSource(prisma, source)).toEqual(
		fileOutputs,
	);
	expect(
		await libraryFileOutputsForSource(prisma, {
			...source,
			planHash: "different",
		}),
	).toEqual([]);
	expect(
		await libraryFileOutputsForSource(prisma, { ...source, jobId: null }),
	).toEqual([]);
});
it("does not expose private file coordinates in source detail after job deletion", async () => {
	const { db } = database();
	const snapshot = {
		schemaVersion: 1,
		kind: "VOD_JOB",
		name: "Private asset",
		planHash,
		identity: "UNVERIFIED",
		inputs: [],
		fileOutputs,
		playbackLinks: [
			{
				...stored,
				key: "mp4:mp4",
				kind: "MP4",
				url: null,
				reason: { code: "NOT_PUBLIC" },
			},
		],
		qcVerdict: null,
		qcOverriddenAt: null,
	};
	const prisma = {
		...db,
		librarySource: {
			findUnique: vi.fn(async () => ({
				id: sourceId,
				jobId: null,
				originalJobId: "job-1",
				state: "READY",
				error: null,
				locales: [],
				snapshot,
			})),
		},
		contentRevision: { findMany: vi.fn(async () => []) },
	} as unknown as AppPrismaClient;
	const view = await sourceView(
		prisma,
		sourceId,
		"00000000-0000-4000-8000-000000000001",
	);
	expect(view.snapshot.playbackLinks[0]?.url).toBe(mediaUrl);
	expect(view.snapshot).not.toHaveProperty("fileOutputs");
	expect(JSON.stringify(view)).not.toContain("sample-output-bucket");
	expect(JSON.stringify(view)).not.toContain(fileOutputs[0]?.credentialId);
	expect(db.encodingJob.findMany).not.toHaveBeenCalled();
	db.credential.findMany.mockResolvedValue([]);
	const unavailable = await sourceView(
		prisma,
		sourceId,
		"00000000-0000-4000-8000-000000000001",
	);
	expect(unavailable.snapshot.playbackLinks[0]).toMatchObject({
		kind: "MP4",
		url: null,
		reason: { code: "NO_CREDENTIAL" },
	});
	expect(JSON.stringify(unavailable)).not.toContain("/api/library/sources/");
	expect(snapshot.playbackLinks[0]?.reason?.code).toBe("NOT_PUBLIC");
});

it("binds returned native URLs to each authenticated organization without rewriting stored metadata", async () => {
	const { prisma } = database([]);
	const input = {
		...source,
		jobId: null,
		fileOutputs,
		playbackLinks: [
			{
				...stored,
				key: fileOutputs[0]?.key ?? "",
				kind: "MP4" as const,
				url: null,
			},
		],
	};
	const original = structuredClone(input);
	for (const organizationId of [
		"00000000-0000-4000-8000-000000000001",
		"00000000-0000-4000-8000-000000000002",
	]) {
		const [links] = await enrichLibraryPlayback(
			prisma,
			[input],
			organizationId,
		);
		const url = new URL(links?.[0]?.url ?? "", "http://localhost:3100");
		expect(url.searchParams.get("expectedOrganizationId")).toBe(organizationId);
		expect(url.searchParams.get("key")).toBe(fileOutputs[0]?.key);
	}
	expect(input).toEqual(original);
});

function capturedAzure(pinned: boolean, shared = true) {
	const file = fileOutputs[0];
	if (!file) throw new Error("Missing captured file fixture");
	const organizationId = "00000000-0000-4000-8000-000000000001";
	const output = {
		key: "origin",
		kind: "AZURE",
		credentialId: file.credentialId,
		container: file.bucket,
	};
	const saved = encodingPlanSchema.parse({
		...plan,
		outputs: [
			{ ...output, ...(pinned && { expectedAccountName: "original" }) },
			...(shared
				? [
						{
							...output,
							key: "other",
							credentialId: sourceId,
							...(pinned && { expectedAccountName: "second" }),
						},
					]
				: []),
		],
	});
	const input = {
		...source,
		planHash: createHash("sha256").update(JSON.stringify(saved)).digest("hex"),
		fileOutputs: [{ ...file }],
		playbackLinks: [
			{
				...stored,
				key: file.key,
				kind: file.kind,
				path: file.path,
				url: "https://old.example/video.mp4",
			},
		],
	};
	const credential = {
		id: file.credentialId,
		provider: "AZURE_BLOB",
		config: { accountName: "original" },
	};
	const credentials = vi.fn(async () => [credential]);
	const { db } = database([{ id: source.jobId, plan: saved }]);
	const prisma = {
		...db,
		credential: { findMany: credentials },
	} as unknown as AppPrismaClient;
	return { input, organizationId, prisma, db, credentials, credential, file };
}

it.each([
	"shared without a pin",
	"account rotated",
	"credential missing",
	"hash changed",
	"path changed",
	"credential changed",
	"container changed",
	"conflicting pin",
	"duplicate key",
	"job deleted",
	"current",
] as const)("binds the media route and editor to a pre-upgrade snapshot (%s)", async (change) => {
	const { input, prisma, organizationId, credentials, credential, file } =
		capturedAzure(change !== "shared without a pin");
	if (change === "account rotated") credential.config.accountName = "other";
	if (change === "credential missing") credentials.mockResolvedValue([]);
	if (change === "hash changed") input.planHash = "changed";
	if (change === "path changed")
		input.fileOutputs = [{ ...file, path: "different.mp4" }];
	if (change === "credential changed") {
		credential.id = sourceId;
		input.fileOutputs = [{ ...file, credentialId: sourceId }];
	}
	if (change === "container changed")
		input.fileOutputs = [{ ...file, bucket: "other-bucket" }];
	if (change === "conflicting pin")
		Object.assign(input.fileOutputs[0] ?? {}, { expectedAccountName: "other" });
	if (change === "duplicate key") input.fileOutputs.push(file);
	const row = {
		id: sourceId,
		jobId: change === "job deleted" ? null : input.jobId,
		organizationId,
		sourceKind: "VOD_JOB",
		encodingId: null,
		state: "READY",
		locales: [],
		snapshot: {
			...input,
			kind: "VOD_JOB",
			schemaVersion: 1,
			name: "Test",
			identity: "UNVERIFIED",
			inputs: [],
			qcVerdict: null,
			qcOverriddenAt: null,
		},
	};
	const before = structuredClone(row);
	const create = vi.fn(async ({ data }) => ({
		...data,
		id: sourceId,
		state: "PENDING",
		durationUs: null,
	}));
	const context = {
		tenant: { organizationId },
		prisma: {
			...prisma,
			librarySource: { findUnique: async () => row },
			libraryMediaVersion: { findMany: async () => [], create },
			sceneAnalysisRevision: { findMany: async () => [] },
			contentRevision: { findMany: async () => [] },
			watchRule: { findMany: async () => [] },
		},
	} as unknown as ServerContext;
	vi.mocked(getServerContext).mockResolvedValue(context);
	browser.mockReset().mockResolvedValue({
		headObject: async () => ({ size: 3, etag: '"abc"' }),
		getObject: async () => Readable.from([Buffer.from("abc")]),
		putObject: vi.fn(),
	});
	const detail = await sourceView(context.prisma, sourceId, organizationId);
	const eligibility = await editingEligibility(sourceId);
	const response = await readFile(new Request(`http://test${mediaUrl}`), {
		params: Promise.resolve({ id: sourceId }),
	});
	const prepare = () =>
		requestEditingMedia(sourceId, {
			fileKey: file.key,
			output: { credentialId: organizationId, bucket: "edits", prefix: "safe" },
		});
	if (change === "current") {
		expect(detail.snapshot.playbackLinks[0]?.url).toBe(mediaUrl);
		expect(eligibility.files).toMatchObject([{ key: file.key }]);
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("abc");
		await prepare();
		expect(
			create.mock.calls[0]?.[0].data.storage.source.expectedAccountName,
		).toBe("original");
		const reads = browser.mock.calls.filter(
			(args) => args[1] === file.credentialId,
		);
		expect(reads).toHaveLength(3);
		expect(
			reads.every((args) => args[3].expectedAccountName === "original"),
		).toBe(true);
	} else {
		expect(detail.snapshot.playbackLinks[0]?.url).toBeNull();
		expect(eligibility.files).toEqual([]);
		expect(response.status).toBe(404);
		await expect(prepare()).rejects.toMatchObject({ code: "NO_EDITABLE_MP4" });
		expect(browser).not.toHaveBeenCalled();
		expect(create).not.toHaveBeenCalled();
	}
	expect(JSON.stringify(detail)).not.toMatch(
		/expectedAccountName|credentialId|sample-output-bucket/,
	);
	expect(row).toEqual(before);
});

it("separates Azure snapshots by hash and locator within one catalog batch", async () => {
	const { input, db, credentials, credential, organizationId } =
		capturedAzure(true);
	const item = {
		...input,
		sourceJobId: input.jobId,
		id: "valid",
		title: "Test",
		description: "",
		tags: [],
		locale: "und",
		revision: 1,
		archived: false,
		updatedAt: "2026-12-13",
		analysisSummary: null,
	};
	const rows = [
		item,
		{ ...item, id: "changed", planHash: "changed" },
		{ ...item, id: "disconnected", sourceJobId: null },
	];
	const prisma = {
		...db,
		credential: { findMany: credentials },
		$queryRaw: catalogQueries(rows),
	} as unknown as AppPrismaClient;
	const catalog = () =>
		listContents(
			prisma,
			{ q: "", archived: "false", offset: 0, playback: "playback" },
			organizationId,
		);
	const result = await catalog();
	expect(result.counts).toEqual({ all: 3, playback: 1, metadata: 2 });
	expect(result.items.map((entry) => entry.id)).toEqual(["valid"]);
	expect(result.items[0]?.catalogPreview?.url).toBe(mediaUrl);
	expect(db.encodingJob.findMany).toHaveBeenCalledOnce();
	expect(credentials).toHaveBeenCalledOnce();
	credential.config.accountName = "rotated";
	expect((await catalog()).counts).toEqual({
		all: 3,
		playback: 0,
		metadata: 3,
	});
});

it("preserves an unambiguous legacy plan and independently pinned snapshots after deletion", async () => {
	const { input, prisma, file, credential } = capturedAzure(false, false);
	expect(await libraryFileOutputsForSource(prisma, input)).toEqual([file]);
	const detached = {
		...input,
		jobId: null,
		fileOutputs: [{ ...file, expectedAccountName: "original" }],
	};
	expect(await libraryFileOutputsForSource(prisma, detached)).toEqual(
		detached.fileOutputs,
	);
	credential.config.accountName = "rotated";
	expect(await libraryFileOutputsForSource(prisma, detached)).toEqual([]);
});
