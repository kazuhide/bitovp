import { isDeepStrictEqual } from "node:util";
import {
	type ClipMethodSetting,
	hashEditingEvidence,
	VOD_CLIP_SETTING,
	type VodClipBinding,
	type VodClipWorkspaceView,
} from "@bitovp/core";
import type { Prisma } from "@bitovp/db";
import { expect, it, vi } from "vitest";
import { getServerContext, type ServerContext } from "./context";
import { enqueueVodClipTask, listVodClips } from "./vod-clipping";

vi.mock("@bitovp/core", async (original) => ({
	...(await original<typeof import("@bitovp/core")>()),
	vodClipEnabled: () => true,
}));

vi.mock("./context", async (original) => ({
	...(await original<typeof import("./context")>()),
	getServerContext: vi.fn(),
}));

it("reuses the unresolved provider intent after reload and retains the second receipt after completion", async () => {
	const settingsVersion = "00000000-0000-4000-8000-000000000001";
	const data: Prisma.VodClipOperationUncheckedCreateInput = {
		contentId: "content",
		contentRevisionId: "revision",
		settingsVersion,
		kind: "CLIP",
		outputCredentialId: "00000000-0000-4000-8000-000000000015",
		binding: {},
		requestKey: "00000000-0000-4000-8000-000000000002",
		requestHash: "0".repeat(64),
	};
	const pending = { id: "original", requestHash: data.requestHash };
	const receipts = new Map<
		string,
		{ requestSha256: string; resourceId: string }
	>();
	let originalState = "RUNNING";
	const findTask = vi.fn(
		async ({
			where,
		}: {
			where: {
				requestKey?: string;
				id?: string;
				requestHash?: string;
				state?: { in: string[] };
			};
		}) =>
			where.id === pending.id ||
			(where.requestHash === pending.requestHash &&
				(!where.state || where.state.in.includes(originalState)))
				? pending
				: null,
	);
	const createTask = vi.fn();
	const tx = {
		appSetting: {
			findMany: async () => [
				{
					key: VOD_CLIP_SETTING,
					value: { method: "LOCAL", version: settingsVersion },
				},
			],
		},
		contentRevision: {
			findFirst: async () => ({
				revision: 1,
				content: { revision: 1, archived: false },
			}),
		},
		vodClipOperation: { findFirst: findTask, create: createTask },
		createRequest: {
			findFirst: async ({ where }: { where: { requestKey: string } }) =>
				receipts.get(where.requestKey) ?? null,
			create: async ({
				data: alias,
			}: {
				data: { requestKey: string; requestSha256: string; resourceId: string };
			}) => receipts.set(alias.requestKey, alias),
		},
	};
	const ctx = {
		prisma: {
			$transaction: (action: (client: typeof tx) => unknown) => action(tx),
		},
	} as unknown as ServerContext;

	await expect(enqueueVodClipTask(ctx, data, settingsVersion)).resolves.toBe(
		pending,
	);
	originalState = "FINISHED";
	await expect(enqueueVodClipTask(ctx, data, settingsVersion)).resolves.toBe(
		pending,
	);
	await expect(
		enqueueVodClipTask(
			ctx,
			{ ...data, requestKey: "00000000-0000-4000-8000-000000000003" },
			settingsVersion,
		),
	).resolves.toBe(pending);
	await expect(
		enqueueVodClipTask(
			ctx,
			{ ...data, requestHash: "1".repeat(64) },
			settingsVersion,
		),
	).rejects.toMatchObject({ status: 409 });
	await expect(
		enqueueVodClipTask(
			ctx,
			{ ...data, contentId: null, contentRevisionId: null },
			settingsVersion,
		),
	).rejects.toMatchObject({ status: 409, code: "CONTENT_REVISION_CHANGED" });
	expect(createTask).not.toHaveBeenCalled();
});

it("admits one new analysis only when the same input's latest attempt is known to have failed", async () => {
	const settingsVersion = "00000000-0000-4000-8000-000000000001";
	const prior = { id: "failed-analysis", state: "UNCERTAIN" };
	const data: Prisma.VodClipOperationUncheckedCreateInput = {
		contentId: "content",
		contentRevisionId: "revision",
		settingsVersion,
		kind: "ANALYSIS",
		outputCredentialId: "00000000-0000-4000-8000-000000000015",
		binding: {},
		requestKey: "second-attempt",
		requestHash: "0".repeat(64),
	};
	const next = { id: "new-analysis", ...data };
	let admitted = false;
	const create = vi.fn(async () => {
		admitted = true;
		return next;
	});
	const tx = {
		appSetting: {
			findMany: async () => [
				{
					key: VOD_CLIP_SETTING,
					value: { method: "LOCAL", version: settingsVersion },
				},
			],
		},
		contentRevision: {
			findFirst: async () => ({
				revision: 1,
				content: { revision: 1, archived: false },
			}),
		},
		vodClipOperation: {
			findFirst: async ({
				where,
			}: {
				where: { requestKey?: string; requestHash?: string };
			}) =>
				where.requestKey
					? admitted
						? next
						: null
					: where.requestHash === data.requestHash
						? prior
						: null,
			create,
		},
	};
	const ctx = {
		prisma: {
			$transaction: (action: (client: typeof tx) => unknown) => action(tx),
		},
	} as unknown as ServerContext;

	await expect(
		enqueueVodClipTask(ctx, data, settingsVersion, prior.id),
	).rejects.toMatchObject({ status: 409 });
	expect(create).not.toHaveBeenCalled();
	prior.state = "FAILED";
	await expect(
		enqueueVodClipTask(ctx, data, settingsVersion, "old-failed-analysis"),
	).rejects.toMatchObject({ status: 409 });
	expect(create).not.toHaveBeenCalled();
	await expect(
		enqueueVodClipTask(ctx, data, settingsVersion, prior.id),
	).resolves.toBe(next);
	await expect(
		enqueueVodClipTask(ctx, data, settingsVersion, prior.id),
	).resolves.toBe(next);
	expect(create).toHaveBeenCalledOnce();
});

it.each([
	10, 40, 55,
])("returns one active analysis receipt alongside %i recent clip jobs", async (historyCount) => {
	const id = (n: number) =>
		`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
	const organizationId = id(1);
	const contentId = id(2);
	const contentRevisionId = id(3);
	const settings = {
		method: "BITMOVIN",
		version: id(4),
		accountId: id(5),
		scopeVersion: id(6),
		destination: {
			id: "existing-output",
			kind: "S3",
			prefix: "library-clips",
			bucket: "clips",
			credentialId: id(7),
		},
	} satisfies ClipMethodSetting;
	const binding: VodClipBinding = {
		accountId: settings.accountId,
		scopeVersion: settings.scopeVersion,
		contentRevisionId,
		destination: settings.destination,
		source: {
			id: id(8),
			receiptId: id(10),
			proofHash: "0".repeat(64),
			gatewayOrigin: "https://capture.example.test",
		},
	};
	const active = {
		id: id(20),
		contentId,
		contentRevisionId,
		analysisTaskId: null,
		kind: "ANALYSIS",
		state: "READY",
		createdAt: new Date(20_000),
		providerId: "existing-analysis",
		preparedSource: {
			key: "clips/prepared.mp4",
			identity: { etag: "fixture", size: 10 },
		},
		binding,
		requestHash: hashEditingEvidence(binding),
		renders: [],
	};
	const analysis = (n: number, changes: Partial<VodClipBinding>) => {
		const analysisBinding = { ...binding, ...changes };
		return {
			...active,
			id: id(n),
			createdAt: new Date(n * 1000),
			binding: analysisBinding,
			requestHash: hashEditingEvidence(analysisBinding),
		};
	};
	const latest = analysis(29, {
		destination: {
			...settings.destination,
			id: "editor-output",
			credentialId: id(9),
			prefix: "editor-clips",
		},
	});
	const clips = Array.from({ length: historyCount }, (_, index) => ({
		...active,
		id: id(100 + index),
		analysisTaskId: active.id,
		kind: "CLIP",
		state: "FINISHED",
		createdAt: new Date((100 + index) * 1000),
	}));
	const rows = [
		...clips.toReversed(),
		latest,
		analysis(28, { scopeVersion: id(9) }),
		analysis(27, { accountId: id(9) }),
		{ ...analysis(26, { contentRevisionId: id(9) }), contentRevisionId: id(9) },
		analysis(25, { contentRevisionId: id(9) }),
		{ ...analysis(24, {}), contentId: id(9) },
		{
			...analysis(23, {}),
			binding: { ...binding, source: null },
			requestHash: "1".repeat(64),
		},
		active,
		analysis(19, {}),
		{ ...analysis(18, {}), state: "FAILED" },
	];
	const matchingRows = (where?: Prisma.VodClipOperationWhereInput) => {
		const constraints = Array.isArray(where?.AND) ? where.AND : [];
		return rows.filter(
			(row) =>
				row.contentId === where?.contentId &&
				(!where.kind || row.kind === where.kind) &&
				(!where.id || row.id === where.id) &&
				(!where.requestHash || row.requestHash === where.requestHash) &&
				(!where.contentRevisionId ||
					row.contentRevisionId === where.contentRevisionId) &&
				constraints.every(({ binding: filter }) => {
					if (!filter || !("path" in filter) || !Array.isArray(filter.path))
						return false;
					const path: readonly string[] = filter.path;
					const selected = path.reduce<unknown>(
						(part, key) =>
							part && typeof part === "object"
								? Reflect.get(part, key)
								: undefined,
						row.binding,
					);
					return isDeepStrictEqual(selected, filter.equals);
				}),
		);
	};
	const findMany = vi.fn(
		async ({
			where,
			take,
			cursor,
			skip = 0,
		}: Prisma.VodClipOperationFindManyArgs) => {
			const matching = matchingRows(where);
			const start = cursor?.id
				? matching.findIndex((row) => row.id === cursor.id) + skip
				: 0;
			return matching.slice(
				start,
				take === undefined ? undefined : start + take,
			);
		},
	);
	const context = {
		tenant: { organizationId },
		bitmovinAccounts: {
			get: async (accountId: string) =>
				accountId === settings.accountId
					? { resourceScopeVersion: settings.scopeVersion }
					: null,
		},
		prisma: {
			appSetting: {
				findMany: async () => [{ key: VOD_CLIP_SETTING, value: settings }],
			},
			content: {
				findUnique: async () => ({
					id: contentId,
					revision: 2,
					archived: false,
				}),
			},
			contentRevision: {
				findFirst: async () => ({
					id: contentRevisionId,
					source: { accountId: settings.accountId },
				}),
			},
			vodClipOperation: {
				findMany,
				findFirst: async ({ where }: Prisma.VodClipOperationFindFirstArgs) =>
					matchingRows(where)[0] ?? null,
			},
		},
	} as unknown as ServerContext;

	const endpoint = `https://test.invalid/api/library/${contentId}/clip-analyses?expectedOrganizationId=${organizationId}`;
	async function readPage(before?: string, analysisId?: string) {
		const url = new URL(endpoint);
		if (before) url.searchParams.set("before", before);
		if (analysisId) url.searchParams.set("analysisId", analysisId);
		vi.mocked(getServerContext).mockResolvedValueOnce(context);
		return listVodClips(new Request(url), contentId);
	}
	const response = await readPage();
	expect(response.status).toBe(200);
	const workspace: VodClipWorkspaceView = await response.json();
	expect(workspace.currentAnalysisId).toBe(latest.id);
	expect(workspace.canPrepare).toBe(false);
	expect(workspace.canGenerate).toBe(true);
	expect(workspace.destination).toEqual({
		id: "editor-output",
		kind: "S3",
		prefix: "editor-clips",
		credentialId: id(9),
	});
	expect(findMany).toHaveBeenNthCalledWith(2, {
		where: {
			contentId,
			contentRevisionId,
			kind: "ANALYSIS",
			AND: [
				{ binding: { path: ["accountId"], equals: settings.accountId } },
				{ binding: { path: ["scopeVersion"], equals: settings.scopeVersion } },
			],
		},
		orderBy: [{ createdAt: "desc" }, { id: "desc" }],
	});
	expect(workspace.receipts.filter(({ id }) => id === latest.id)).toEqual([
		expect.objectContaining({ state: "READY" }),
	]);
	expect(
		workspace.receipts
			.filter(({ kind }) => kind === "CLIP")
			.map(({ id }) => id),
	).toEqual(
		clips
			.toReversed()
			.slice(0, 40)
			.map(({ id }) => id),
	);
	const pinned = await readPage(undefined, active.id);
	expect(pinned.status).toBe(200);
	expect(await pinned.json()).toMatchObject({
		currentAnalysisId: active.id,
		canGenerate: true,
		outputPath: settings.destination.prefix,
	});
	const wrongScope = await readPage(undefined, id(28));
	expect(wrongScope.status).toBe(200);
	expect(await wrongScope.json()).toMatchObject({
		currentAnalysisId: null,
		canGenerate: false,
	});
	const resumed = await readPage(undefined, id(18));
	expect(resumed.status).toBe(200);
	expect(await resumed.json()).toMatchObject({
		currentAnalysisId: active.id,
		canGenerate: true,
		outputPath: settings.destination.prefix,
	});
	if (historyCount <= 40) return;
	const cursor = clips.toReversed()[39]?.id;
	expect(workspace.nextCursor).toBe(cursor);
	const next = await readPage(cursor);
	expect(next.status).toBe(200);
	const older: VodClipWorkspaceView = await next.json();
	expect(
		older.receipts.filter(({ kind }) => kind === "CLIP").map(({ id }) => id),
	).toEqual(
		clips
			.toReversed()
			.slice(40)
			.map(({ id }) => id),
	);
	expect(older.nextCursor).toBeNull();
	expect((await readPage(id(24))).status).toBe(404);
});
