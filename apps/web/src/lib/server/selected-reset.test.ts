import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AesGcmCipher } from "@bitovp/core";
import type { AppPrismaClient, ResetCleanupPayload } from "@bitovp/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	RESET_CATALOG,
	RESET_CATEGORIES,
	RESET_PROTECTED_EDITING_MODELS,
	requiredResetCategories,
} from "@/lib/reset-selection";
import { collectEncoderPointers, ENCODER_POINTER_RECORD_LIMIT } from "./reset";
import {
	countResetCategories,
	deleteSelectedData,
	SelectedResetBlocked,
	SelectedResetFileQcActive,
} from "./selected-reset";

const state = vi.hoisted(() => ({ active: false }));
const moqCleanup = vi.hoisted(() => ({ snapshot: vi.fn(), cleanup: vi.fn() }));
vi.mock("./moq-archive-cleanup", () => ({
	snapshotMoqArchiveCleanup: moqCleanup.snapshot,
	cleanupDeletedMoqArchives: moqCleanup.cleanup,
}));
const editingModels = [
	"libraryAnalysisBinding",
	"libraryMediaVersion",
	"editProject",
	"editRevision",
	"renderRun",
	"renderArtifact",
	"contentDerivation",
	"vodClipOperation",
] as const;
vi.mock("./reset", async (original) => ({
	...(await original<typeof import("./reset")>()),
	findActiveWork: async () => ({
		encodingJobs: state.active ? [{ id: "racing" }] : [],
		liveChannels: [],
		feederSessions: [],
		vmafJobs: [],
		verificationIntents: [],
		unstoppedEncoders: [],
	}),
}));

function fixture() {
	const events: string[] = [];
	const tables = Object.fromEntries(
		[
			...new Set([
				...RESET_CATALOG.flatMap((entry) => [...entry.models]),
				...editingModels,
			]),
		].map((model) => [
			model,
			{
				upsert: vi.fn(async () => null),
				count: vi.fn(async (_args?: unknown) => 0),
				findMany: vi.fn(async (_args?: unknown): Promise<unknown[]> => []),
				findUnique: vi.fn(async () => null),
				deleteMany: vi.fn(async (_args?: unknown) => {
					events.push(`delete:${model}`);
					return { count: 1 };
				}),
				updateMany: vi.fn(async (_args?: unknown) => {
					events.push(`update:${model}`);
					return { count: 1 };
				}),
			},
		]),
	);
	const prisma = {
		...tables,
		resetCleanupTask: {
			create: vi.fn(
				async ({
					data,
				}: {
					data: { id: string; encryptedPayload: string };
				}) => {
					events.push("receipt");
					return data;
				},
			),
		},
		$queryRaw: vi.fn(async (query: TemplateStringsArray) => {
			if (query.join("").includes("clock_timestamp()"))
				return [{ cutoff: new Date("2026-12-17T01:00:04.350Z") }];
			events.push(query[0] ?? "lock");
			if (query.join("").includes("bitovp_reset_saved_accounts")) {
				const accountTable = tables.bitmovinAccount;
				if (!accountTable) throw new Error("Missing Bitmovin account fixture.");
				const { count } = await accountTable.deleteMany();
				return [{ deleted: count, cmaf_blocked: false }];
			}
			return [];
		}),
		$transaction: vi.fn(
			async (callback: (tx: unknown) => Promise<unknown>, _options?: unknown) =>
				callback(prisma),
		),
	};
	return {
		client: prisma as unknown as AppPrismaClient,
		tables,
		events,
		transaction: prisma.$transaction,
		receipt: prisma.resetCleanupTask.create,
	};
}

beforeEach(() => {
	state.active = false;
	moqCleanup.snapshot.mockReset().mockResolvedValue([]);
	moqCleanup.cleanup.mockReset();
});

describe("selected reset", () => {
	it("deletes selected File QC reports in dependency order", async () => {
		const f = fixture();
		const result = await deleteSelectedData(f.client, ["fileQcReports"]);
		expect(f.events.filter((event) => event.startsWith("delete:"))).toEqual([
			"delete:remediationJob",
			"delete:fileQcFinding",
			"delete:fileQcTimeSeries",
			"delete:fileQcShadowPayload",
			"delete:fileQcShadowRun",
			"delete:fileQcJob",
		]);
		expect(result.deletedCounts).toEqual([
			{ category: "fileQcReports", count: 6 },
		]);
	});
	it("leaves evidence on the read-only Web volume for Worker cleanup", async () => {
		const root = await mkdtemp(join(tmpdir(), "file-qc-reset-"));
		const organizationId = "00000000-0000-4000-8000-0000000000aa";
		const id = "00000000-0000-4000-8000-0000000000bb";
		const siblingId = "00000000-0000-4000-8000-0000000000cc";
		const deleted = join(root, "file-qc", organizationId, id);
		const retained = join(root, "file-qc", organizationId, siblingId);
		const f = fixture();
		vi.stubEnv("VOD_INPUT_PREVIEW_DIR", root);
		try {
			for (const directory of [deleted, retained]) {
				await mkdir(join(directory, "lease"), { recursive: true });
				await writeFile(join(directory, "lease", "evidence.jpg"), "evidence");
			}
			f.tables.fileQcJob?.deleteMany.mockRejectedValueOnce(
				new Error("database delete failed"),
			);
			await expect(
				deleteSelectedData(f.client, ["fileQcReports"]),
			).rejects.toThrow("database delete failed");
			await expect(stat(deleted)).resolves.toBeDefined();
			await deleteSelectedData(f.client, ["fileQcReports"]);
			expect(f.tables.fileQcJob?.findMany).not.toHaveBeenCalled();
			await expect(
				stat(join(deleted, "lease", "evidence.jpg")),
			).resolves.toBeDefined();
			await expect(
				stat(join(retained, "lease", "evidence.jpg")),
			).resolves.toBeDefined();
		} finally {
			vi.unstubAllEnvs();
			await rm(root, { force: true, recursive: true });
		}
	});
	it.each([
		"fileQcJob",
		"remediationJob",
	])("blocks reset while %s is active or leased", async (model) => {
		const f = fixture();
		f.tables[model]?.count.mockResolvedValue(1);
		await expect(
			deleteSelectedData(f.client, ["fileQcReports", "auditHistory"]),
		).rejects.toBeInstanceOf(SelectedResetFileQcActive);
		expect(f.tables[model]?.count).toHaveBeenCalledWith({
			where: {
				OR: [
					{ status: { notIn: ["FINISHED", "ERROR", "CANCELED"] } },
					{ leaseUntil: { gt: expect.any(Date) } },
				],
			},
		});
		expect(f.events).toEqual([]);
		expect(f.receipt).not.toHaveBeenCalled();
	});
	it("rejects a File QC promotion that begins before reset acquires the encoding lock", async () => {
		const f = fixture();
		f.tables.encodingJob?.count
			.mockResolvedValueOnce(0)
			.mockResolvedValueOnce(1);
		await expect(
			deleteSelectedData(f.client, ["fileQcReports"]),
		).rejects.toBeInstanceOf(SelectedResetFileQcActive);
		expect(f.events).toEqual([
			'SELECT id FROM "EncodingJob" ORDER BY id FOR UPDATE',
		]);
		expect(f.tables.encodingJob?.count).toHaveBeenLastCalledWith({
			where: {
				fileQcPublicationPhase: {
					in: ["ADMITTED", "AWAITING_FILE_QC", "PROMOTING"],
				},
			},
		});
	});
	it.each([
		"ADMITTED",
		"AWAITING_FILE_QC",
		"PROMOTING",
	])("retains File QC evidence while an encoding publication is %s", async (phase) => {
		const f = fixture();
		f.tables.encodingJob?.count.mockImplementation(async (args) => {
			const query = args as {
				where: {
					fileQcPublicationPhase?: { in: string[] };
				};
			};
			return query.where.fileQcPublicationPhase?.in.includes(phase) ? 1 : 0;
		});
		await expect(
			deleteSelectedData(f.client, ["fileQcReports"]),
		).rejects.toBeInstanceOf(SelectedResetFileQcActive);
		expect(f.tables.fileQcJob?.deleteMany).not.toHaveBeenCalled();
	});
	it("cleans only selected Live archives after a committed deletion and preserves files after a failed transaction", async () => {
		const f = fixture(),
			proof = [{ runId: "owned-run" }];
		moqCleanup.snapshot.mockResolvedValue(proof);
		moqCleanup.cleanup.mockImplementationOnce(async () => {
			expect(f.events).toContain("delete:liveChannelRun");
		});
		await deleteSelectedData(
			f.client,
			requiredResetCategories(["liveChannels"]),
			new AesGcmCipher(randomBytes(32)),
		);
		expect(moqCleanup.cleanup).toHaveBeenCalledWith(proof);
		moqCleanup.cleanup.mockClear();
		const failed = fixture();
		failed.transaction.mockRejectedValueOnce(new Error("DB deletion failed"));
		await expect(
			deleteSelectedData(
				failed.client,
				requiredResetCategories(["liveChannels"]),
				new AesGcmCipher(randomBytes(32)),
			),
		).rejects.toThrow("DB deletion failed");
		expect(moqCleanup.cleanup).not.toHaveBeenCalled();
	});
	it.each(
		editingModels,
	)("protects %s before any deletion or cleanup handoff", async (model) => {
		const f = fixture();
		f.tables[model]?.count.mockResolvedValue(2);
		await expect(
			deleteSelectedData(f.client, ["contentLibrary"]),
		).rejects.toMatchObject({
			code: "RESET_LIBRARY_EDITING_REFERENCES",
			protectedCount: 2,
		});
		expect(
			f.events.filter(
				(event) => event.startsWith("delete:") || event.startsWith("update:"),
			),
		).toEqual([]);
		expect(f.receipt).not.toHaveBeenCalled();
	});
	it("includes retained editing records in the preview without calling them deleted", async () => {
		const f = fixture();
		f.tables.libraryMediaVersion?.count.mockResolvedValue(2);
		f.tables.editProject?.count.mockResolvedValue(3);
		f.tables.libraryAnalysisBinding?.count.mockResolvedValue(4);
		expect(
			(await countResetCategories(f.client)).find(
				(row) => row.category === "contentLibrary",
			),
		).toEqual({ category: "contentLibrary", count: 9, protectedCount: 9 });
	});
	it.each([
		{ code: "P2003" },
		{ code: "P2010", meta: { code: "23503" } },
	])("reports raced editing FK ownership with the same refusal %j", async (error) => {
		const f = fixture();
		f.transaction.mockRejectedValueOnce(error);
		f.tables.editProject?.count.mockResolvedValue(1);
		await expect(
			deleteSelectedData(f.client, ["contentLibrary"]),
		).rejects.toMatchObject({
			code: "RESET_LIBRARY_EDITING_REFERENCES",
			protectedCount: 1,
		});
		expect(f.receipt).not.toHaveBeenCalled();
	});
	it("does not conflate an unrelated foreign-key failure with editing references", async () => {
		const f = fixture();
		const error = { code: "P2003" };
		f.transaction.mockRejectedValueOnce(error);
		await expect(deleteSelectedData(f.client, ["auditHistory"])).rejects.toBe(
			error,
		);
	});
	it("protects retained verification-key, canonical-key and direct provider references when adoption never recorded localId", async () => {
		const f = fixture();
		const cipher = new AesGcmCipher(randomBytes(32));
		f.tables.encodingJob?.findMany.mockResolvedValue([
			{
				id: "by-key",
				verificationKey: "verify:retained",
				bitmovinAccountId: "account",
				bitmovinEncodingId: null,
				stepLog: [],
			},
			{
				id: "by-canonical",
				verificationKey: null,
				bitmovinAccountId: "account",
				bitmovinEncodingId: null,
				stepLog: [],
			},
			{
				id: "by-step",
				verificationKey: null,
				bitmovinAccountId: "account",
				bitmovinEncodingId: "direct",
				stepLog: [{ kind: "CREATE_ENCODING", resourceId: "sibling" }],
			},
		]);
		f.tables.liveChannelRun?.findMany.mockResolvedValue([
			{
				id: "retained-run",
				previousProviderEncodingIds: ["rtmp-older"],
				liveChannel: { bitmovinAccountId: "account" },
				stepLog: [],
			},
		]);
		const intent = (id: string, providerIds: string[], extra = {}) => ({
			id,
			kind: "VOD_JOB",
			localId: null,
			providerId: null,
			providerIds,
			possiblyCreatedKeys: [],
			verificationKey: `verify:${id}`,
			verificationRun: { bitmovinAccountId: "account" },
			...extra,
		});
		f.tables.verificationResourceIntent?.findMany.mockResolvedValue([
			intent("retained", ["key-owned"]),
			intent("canonical", ["canonical-owned"], {
				possiblyCreatedKeys: ["local:VOD_JOB:by-canonical"],
			}),
			intent("direct", ["direct", "sibling", "rtmp-older"]),
			intent("orphan", [], {
				possiblyCreatedKeys: ["provider:BITMOVIN_ENCODING:orphan-canonical"],
			}),
		]);
		await deleteSelectedData(f.client, ["verificationHistory"], cipher);
		const data = f.receipt.mock.calls[0]?.[0].data;
		if (!data) throw new Error("Missing receipt");
		const saved = JSON.parse(
			await cipher.decrypt(data.encryptedPayload, `reset-cleanup:${data.id}`),
		) as ResetCleanupPayload;
		expect(saved.encodings).toEqual([
			{
				entityKey: "encodingJob:verification-intent:orphan",
				accountId: "account",
				encodingId: "orphan-canonical",
				verificationOwnerCheck: true,
			},
		]);
		expect(saved.verificationIntents).toHaveLength(4);
	});
	it("recovers verification provider IDs for erased or orphan parents while leaving retained parents alone", async () => {
		const f = fixture();
		const cipher = new AesGcmCipher(randomBytes(32));
		f.tables.encodingJob?.findMany.mockResolvedValue([{ id: "retained" }]);
		f.tables.verificationResourceIntent?.findMany.mockResolvedValue([
			{
				id: "intent-retained",
				verificationKey: "fixture:retained",
				kind: "VOD_JOB",
				localId: "retained",
				providerId: "retained-provider",
				providerIds: [],
				verificationRun: { bitmovinAccountId: "account" },
			},
			{
				id: "intent-orphan",
				verificationKey: "fixture:orphan",
				kind: "VOD_JOB",
				localId: "orphan",
				providerId: "orphan-provider",
				providerIds: ["orphan-sibling"],
				verificationRun: { bitmovinAccountId: "account" },
			},
			{
				id: "intent-ambiguous",
				verificationKey: "fixture:ambiguous",
				kind: "VOD_JOB",
				localId: null,
				providerId: "unbound-provider",
				providerIds: [],
				verificationRun: { bitmovinAccountId: "account" },
			},
		]);
		await deleteSelectedData(f.client, ["verificationHistory"], cipher);
		const data = f.receipt.mock.calls[0]?.[0].data;
		if (!data) throw new Error("Missing receipt");
		const saved = JSON.parse(
			await cipher.decrypt(data.encryptedPayload, `reset-cleanup:${data.id}`),
		) as ResetCleanupPayload;
		expect(saved.encodings.map((row) => row.encodingId).sort()).toEqual([
			"orphan-provider",
			"orphan-sibling",
			"unbound-provider",
		]);
		expect(saved.verificationIntents).toHaveLength(3);
	});
	it("preserves dispatched restart ownership and a claimed DELETED webhook until their exact owners acknowledge", async () => {
		const f = fixture();
		const cipher = new AesGcmCipher(randomBytes(32));
		const claimedUntil = new Date();
		f.tables.liveEffectClaim?.findMany.mockResolvedValue([
			{
				id: "restart",
				token: "effect-token",
				state: "DISPATCHING",
				providerEncodingId: "encoding",
				liveChannel: { bitmovinAccountId: "account" },
			},
		]);
		f.tables.webhookRegistration?.findMany.mockResolvedValue([
			{
				id: "hook",
				scope: "j",
				encodingId: "encoding",
				bitmovinAccountId: "account",
				kind: "finished",
				status: "DELETED",
				liveChannelRun: {
					stepLog: [
						{
							kind: "RESOLVE_AISA_LIVE_ENCODING",
							status: "DONE",
							resourceId: "encoding",
							resourceAccount: { id: "account", version: "original" },
						},
					],
				},
				providerWebhookId: null,
				url: null,
				tokenHash: null,
				configuration: {},
				claimedUntil,
			},
		]);
		await deleteSelectedData(
			f.client,
			requiredResetCategories(["liveChannels", "webhookRegistrations"]),
			cipher,
		);
		const data = f.receipt.mock.calls[0]?.[0].data;
		if (!data) throw new Error("Missing receipt");
		const saved = JSON.parse(
			await cipher.decrypt(data.encryptedPayload, `reset-cleanup:${data.id}`),
		) as ResetCleanupPayload;
		expect(saved.pendingEntities).toEqual(
			expect.arrayContaining([
				{
					entityKey: "liveEffectClaim:restart",
					ownerToken: "effect-token",
					status: "DISPATCHING",
					accountId: "account",
				},
				{
					entityKey: "webhookRegistration:hook",
					ownerToken: claimedUntil.toISOString(),
					status: "DELETED",
					accountId: "account",
				},
			]),
		);
		expect(saved.webhooks[0]?.resourceAccount).toEqual({
			id: "account",
			version: "original",
		});
		expect(saved.webhooks[0]).not.toHaveProperty("liveChannelRun");
		expect(f.tables.webhookRegistration?.findMany).toHaveBeenCalledWith({
			include: {
				encodingJob: { select: { stepLog: true } },
				liveChannelRun: { select: { stepLog: true } },
			},
			where: {
				OR: [{ status: { not: "DELETED" } }, { claimedUntil: { not: null } }],
			},
		});
	});
	it("saves every provider identity before deletion, beyond the customer report cap", async () => {
		const f = fixture();
		const cipher = new AesGcmCipher(randomBytes(32));
		f.tables.encodingJob?.findMany.mockResolvedValue(
			Array.from({ length: ENCODER_POINTER_RECORD_LIMIT + 1 }, (_, i) => ({
				id: `job-${i}`,
				name: "job",
				status: "RUNNING",
				bitmovinEncodingId: `encoder-${i}`,
				bitmovinAccountId: "account",
				attemptClaimedAt: i === 0 ? new Date() : null,
				stepLog: [{ kind: "CREATE_ENCODING", resourceId: `sibling-${i}` }],
			})),
		);
		f.tables.bitmovinAccount?.findMany.mockResolvedValue([
			{
				id: "account",
				encryptedApiKey: await cipher.encrypt(
					"private-key",
					"bitmovin-account:account",
				),
				tenantOrgId: null,
			},
		]);
		const result = await deleteSelectedData(f.client, ["vodJobs"], cipher);
		const data = f.receipt.mock.calls[0]?.[0].data;
		if (!data) throw new Error("Cleanup receipt missing");
		const saved = JSON.parse(
			await cipher.decrypt(data.encryptedPayload, `reset-cleanup:${data.id}`),
		) as ResetCleanupPayload;
		expect(saved.encodings).toHaveLength(
			(ENCODER_POINTER_RECORD_LIMIT + 1) * 2,
		);
		expect(saved.accounts).toHaveLength(1);
		expect(saved.pendingEntities).toHaveLength(2);
		expect(saved.pendingEntities).toContainEqual({
			entityKey: "encodingJob:job-0",
			accountId: "account",
			status: "UNCONFIRMED_PRIOR_OWNER",
			ownerToken: "unconfirmed-prior-owner",
		});
		expect(result.encoders.truncated).toBe(true);
		expect(f.events.indexOf("receipt")).toBeLessThan(
			f.events.indexOf("delete:encodingJob"),
		);
	});
	it.each([
		{ code: "P2034" },
		{ code: "P2010", meta: { code: "40001" } },
	])("automatically retries a serializable conflict %j", async (error) => {
		const f = fixture();
		f.transaction.mockRejectedValueOnce(error);
		await deleteSelectedData(f.client, ["auditHistory"]);
		expect(f.transaction).toHaveBeenCalledTimes(2);
		expect(f.tables.auditLog?.deleteMany).toHaveBeenCalledTimes(1);
	});
	it("deletes only the requested library, suppressing automatic recreation before deletion under locks", async () => {
		const f = fixture();
		const result = await deleteSelectedData(f.client, ["contentLibrary"]);
		expect(f.events.slice(0, 3)).toEqual([
			'SELECT id FROM "EncodingJob" ORDER BY id FOR UPDATE',
			'SELECT id FROM "LibrarySource" ORDER BY id FOR UPDATE',
			"update:encodingJob",
		]);
		expect(f.events.filter((event) => event.startsWith("delete:"))).toEqual([
			"delete:contentRevision",
			"delete:content",
			"delete:sceneAnalysisRevision",
			"delete:librarySource",
		]);
		expect(f.tables.encodingJob?.updateMany).toHaveBeenCalledWith({
			where: {},
			data: { libraryCaptureSuppressed: true },
		});
		expect(result.deletedCounts).toEqual([
			{ category: "contentLibrary", count: 4 },
		]);
		expect(result.disarmed).toEqual([]);
		expect(result.encoders.pointers).toEqual([]);
		expect(f.transaction).toHaveBeenCalledWith(
			expect.any(Function),
			expect.objectContaining({ isolationLevel: "Serializable" }),
		);
	});
	it("deletes every organization category child-first, including disjoint rule halves", async () => {
		const f = fixture();
		const result = await deleteSelectedData(f.client, RESET_CATEGORIES);
		expect(f.events.filter((event) => event.startsWith("delete:"))).toEqual([
			"delete:appSetting", // Import ownership is canceled before any snapshot delete.
			...RESET_CATALOG.flatMap((entry) =>
				entry.models
					.filter(
						(model) =>
							!new Set<string>(RESET_PROTECTED_EDITING_MODELS).has(model) &&
							model !== "vmafComputeCredential" &&
							model !== "vmafExecutionProfile",
					)
					.map((model) => `delete:${model}`),
			),
		]);
		expect(f.tables.alertRule?.deleteMany.mock.calls).toEqual([
			[{ where: { liveChannelId: { not: null } } }],
			[{ where: { liveChannelId: null } }],
		]);
		expect(result.deletedCounts).toHaveLength(26);
		expect(result.requiresSetup).toBe(false);
		expect(f.tables.encodingJob?.updateMany).not.toHaveBeenCalled();
		expect(f.tables.watchRule?.updateMany).not.toHaveBeenCalled();
	});
	it("removes selected cloud profiles and retires credentials without losing cleanup material", async () => {
		const f = fixture();
		let visible = 2;
		let visibleProfiles = 1;
		f.tables.vmafExecutionProfile?.count.mockImplementation(
			async (args?: unknown) => {
				expect(args).toEqual({ where: { resetAt: null } });
				return visibleProfiles;
			},
		);
		f.tables.vmafExecutionProfile?.updateMany.mockImplementation(
			async (args?: unknown) => {
				expect(args).toEqual({
					where: { resetAt: null },
					data: {
						enabled: false,
						resetAt: expect.any(Date),
						version: { increment: 1 },
					},
				});
				const count = visibleProfiles;
				visibleProfiles = 0;
				return { count };
			},
		);
		f.tables.vmafComputeCredential?.count.mockImplementation(
			async (args?: unknown) => {
				expect(args).toEqual({ where: { disabledAt: null } });
				return visible;
			},
		);
		f.tables.vmafComputeCredential?.updateMany.mockImplementation(
			async (args?: unknown) => {
				expect(args).toEqual({
					where: { disabledAt: null },
					data: { disabledAt: expect.any(Date) },
				});
				const count = visible;
				visible = 0;
				return { count };
			},
		);
		const before = await countResetCategories(f.client);
		expect(
			before.find((entry) => entry.category === "credentials")?.count,
		).toBe(2);
		const result = await deleteSelectedData(
			f.client,
			requiredResetCategories(["credentials", "applicationSettings"]),
		);
		expect(f.tables.vmafExecutionProfile?.deleteMany).not.toHaveBeenCalled();
		expect(result.counts.vmafExecutionProfile).toBe(1);
		expect(f.tables.vmafComputeCredential?.deleteMany).not.toHaveBeenCalled();
		expect(result.counts.vmafComputeCredential).toBe(2);
		const after = await countResetCategories(f.client);
		expect(after.find((entry) => entry.category === "credentials")?.count).toBe(
			0,
		);
		expect(
			after.find((entry) => entry.category === "applicationSettings")?.count,
		).toBe(0);
	});
	it("rejects missing dependent selections before opening a transaction", async () => {
		const f = fixture();
		await expect(
			deleteSelectedData(f.client, ["credentials"]),
		).rejects.toBeInstanceOf(SelectedResetBlocked);
		expect(f.transaction).not.toHaveBeenCalled();
	});
	it("deletes selected rows despite active work and uncaptured AISA", async () => {
		const f = fixture();
		state.active = true;
		await expect(
			deleteSelectedData(f.client, ["vodJobs"]),
		).resolves.toMatchObject({ requiresSetup: false });
		expect(f.tables.encodingJob?.deleteMany).toHaveBeenCalled();
	});
	it.each([
		["contentLibrary", "librarySource"],
		["webhookRegistrations", "webhookRegistration"],
		["verificationHistory", "verificationRun"],
		["storageChecks", "storageInspection"],
		["liveSchedules", "slateNormalization"],
		["liveSchedules", "liveSchedule"],
	] as const)("deletes selected %s even when work remains", async (category, model) => {
		const f = fixture();
		f.tables[model]?.count.mockResolvedValue(1);
		await deleteSelectedData(f.client, [category]);
		expect(f.tables[model]?.deleteMany).toHaveBeenCalled();
	});
	it("only disarms retained watch folders when their detection history is erased", async () => {
		const f = fixture();
		f.tables.watchRule?.findMany.mockResolvedValue([
			{ id: "watch", name: "Source" },
		]);
		const result = await deleteSelectedData(f.client, ["watchFolderHistory"]);
		expect(result.disarmed).toEqual([{ id: "watch", name: "Source" }]);
		expect(f.events.indexOf("update:watchRule")).toBeLessThan(
			f.events.indexOf("delete:watchedObject"),
		);
		const removed = fixture();
		await deleteSelectedData(
			removed.client,
			requiredResetCategories(["watchFolders"]),
		);
		expect(removed.tables.watchRule?.updateMany).not.toHaveBeenCalled();
	});
	it("counts all choices with separate alert rule predicates", async () => {
		const f = fixture();
		expect(await countResetCategories(f.client)).toHaveLength(26);
		expect(f.tables.alertRule?.count.mock.calls).toEqual([
			[{ where: { liveChannelId: { not: null } } }],
			[{ where: { liveChannelId: null } }],
		]);
	});
	it("filters pointer families before truncation, never releasing keys for retained channels", async () => {
		const f = fixture();
		f.tables.encodingJob?.findMany.mockResolvedValue([
			{
				id: "job",
				name: "VOD",
				status: "FINISHED",
				bitmovinEncodingId: "vod",
				bitmovinAccountId: "account",
			},
		]);
		f.tables.liveChannel?.findMany.mockResolvedValue(
			Array.from({ length: ENCODER_POINTER_RECORD_LIMIT + 1 }, (_, i) => ({
				id: `channel-${i}`,
				name: "Live",
				status: "STOPPED",
				bitmovinEncodingId: `live-${i}`,
			})),
		);
		const result = await collectEncoderPointers(f.client, {
			vodJobs: true,
			liveChannels: false,
		});
		expect(
			result.pointers.map((pointer) => pointer.bitmovinEncodingId),
		).toEqual(["vod"]);
		expect(result.liveProviderIdentityTotal).toBe(0);
		expect(f.tables.liveChannel?.findMany).not.toHaveBeenCalled();
		expect(f.tables.liveChannelRun?.findMany).not.toHaveBeenCalled();
	});
});
