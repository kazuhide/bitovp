import type { AppPrismaClient } from "@bitovp/db";
import { afterEach, expect, it, vi } from "vitest";
import type { HeadWatchObject } from "./event-identity";
import { verifyLinkedWatchSource } from "./source-identity";

const modified = "2026-08-13T11:00:00.000Z";
const original = { size: 100, lastModified: modified };
const receipt = {
	id: "original",
	watchRuleId: "rule",
	objectKey: "in/a.mp4",
	size: 100n,
	state: "SUBMITTED",
	contentId: `100:${Date.parse(modified)}`,
	mtimeMs: Date.parse(modified),
	createdAt: new Date(modified),
	s3Event: null,
	watchRule: {
		id: "rule",
		triggerMode: "POLL",
		credential: { provider: "AWS_S3" },
		credentialId: "cred",
		bucket: "media",
		prefix: "in/",
		extensions: ["mp4"],
		azureAccountName: null,
	},
};

function fixture(records: unknown[] = [receipt]) {
	const findMany = vi.fn(async () => records);
	const findUnique = vi.fn(async () => receipt);
	const findFirst = vi.fn(async (): Promise<{ id: string } | null> => null);
	const prisma = {
		watchedObject: { findFirst, findMany, findUnique },
	} as unknown as AppPrismaClient;
	return {
		findFirst,
		findMany,
		findUnique,
		verify: (head: HeadWatchObject) =>
			verifyLinkedWatchSource(prisma, "job", 3, head),
	};
}

afterEach(() => {
	vi.useRealTimers();
});

it.each([
	"AWS_S3",
	"GENERIC_S3",
	"GCS_HMAC",
	"GCS_SERVICE_ACCOUNT",
	"AKAMAI_OBJECT_STORAGE",
	"OCI_OBJECT_STORAGE",
	"AZURE_BLOB",
])("checks the exact %s POLL object and attempt", async (provider) => {
	const source =
		provider === "AZURE_BLOB"
			? { provider, accountName: "sourceacct" }
			: { provider };
	const { verify, findMany } = fixture([
		{
			...receipt,
			watchRule: {
				...receipt.watchRule,
				credential: { provider },
				azureAccountName: "sourceacct",
			},
		},
	]);
	const head = vi.fn(async () => original);
	expect(await verify(head)).toBeNull();
	expect(head).toHaveBeenCalledExactlyOnceWith({
		bucket: "media",
		credentialId: "cred",
		key: "in/a.mp4",
		source,
		signal: expect.any(AbortSignal),
	});
	expect(findMany).toHaveBeenCalledWith(
		expect.objectContaining({
			where: {
				encodingJobId: "job",
				encodingJob: { is: { queueGeneration: 3 } },
			},
			take: 2,
		}),
	);
});

it.each([
	[],
	[receipt, receipt],
	[{ ...receipt, state: "STABLE" }],
	[{ ...receipt, mtimeMs: null }],
	[{ ...receipt, size: null }],
	[{ ...receipt, contentId: "200:123" }],
	[{ ...receipt, objectKey: "elsewhere/b.mp4" }],
	[
		{
			...receipt,
			watchRule: {
				...receipt.watchRule,
				credential: { provider: "AZURE_BLOB" },
			},
		},
	],
])("refuses an absent, ambiguous, or unbound Watch upload before HEAD (%#)", async (...records) => {
	const head = vi.fn(async () => original);
	expect(await fixture(records).verify(head)).toContain("cannot be verified");
	expect(head).not.toHaveBeenCalled();
});

it.each([
	{ size: 101, lastModified: modified },
	{ size: 100, lastModified: "2026-08-13T11:00:00.001Z" },
	{ size: 100 },
	{ size: 100, lastModified: "invalid" },
])("fails closed on a replaced or incomplete source (%#)", async (current) => {
	expect(await fixture().verify(async () => current)).toBeTruthy();
});

it("compares explicit re-arms to the original and catches a replacement during HEAD", async () => {
	const rearmed = {
		...receipt,
		id: "later",
		contentId: `${receipt.contentId}#rearm-1`,
		createdAt: new Date(2026, 8, 14),
	};
	const { verify, findFirst, findUnique } = fixture([rearmed]);
	findFirst
		.mockResolvedValueOnce(null)
		.mockResolvedValueOnce({ id: "replacement" });
	expect(await verify(async () => original)).toContain("replaced");
	expect(findUnique).toHaveBeenCalledOnce();
	expect(findFirst).toHaveBeenCalledTimes(2);
	expect(findFirst).toHaveBeenCalledWith(
		expect.objectContaining({
			where: expect.objectContaining({
				objectKey: receipt.objectKey,
				watchRuleId: receipt.watchRuleId,
				createdAt: { gte: receipt.createdAt },
			}),
		}),
	);
});

it("keeps transient failures retryable and bounds a stalled HEAD including credential acquisition", async () => {
	const { verify } = fixture();
	await expect(
		verify(async () => {
			throw { statusCode: 503 };
		}),
	).rejects.toMatchObject({ statusCode: 503 });
	expect(
		await verify(async () => {
			throw { statusCode: 404 };
		}),
	).toContain("no longer exists");
	vi.useFakeTimers();
	const abort = vi.fn();
	const result = expect(
		verify(async ({ signal }) => {
			signal?.addEventListener("abort", abort);
			return new Promise(() => {});
		}),
	).rejects.toThrow("timed out");
	await vi.advanceTimersByTimeAsync(15_000);
	await result;
	expect(abort).toHaveBeenCalledOnce();
	expect(vi.getTimerCount()).toBe(0);
});

it("retains the original event identity even for interrupted and manual deliveries", async () => {
	const { verify } = fixture([
		{
			...receipt,
			state: "ERROR",
			watchRule: { ...receipt.watchRule, triggerMode: "AWS_S3_EVENT" },
			s3Event: { etag: "first", versionId: "v1" },
		},
	]);
	expect(
		await verify(async () => ({ size: 100, etag: "first", versionId: "v1" })),
	).toBeNull();
	expect(
		await verify(async () => ({ size: 100, etag: "first", versionId: "v2" })),
	).toContain("changed");
});
