import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { AppPrismaClient } from "@bitovp/db";
import {
	createBrowserForCredential,
	type ObjectIdentity,
} from "@bitovp/storage";
import { expect, it, vi } from "vitest";
import { defaultVmafDownload } from "./download";
import { bindWatchReference } from "./watch-reference";

// A test must always use a synthetic HEAD or fail before opening a browser.
vi.mock("@bitovp/storage", async (original) => ({
	...(await original<typeof import("@bitovp/storage")>()),
	createBrowserForCredential: vi.fn(() => {
		throw new Error("Unexpected Watch storage browser in test");
	}),
}));

const providers = [
	{
		provider: "AWS_S3",
		triggerMode: "AWS_S3_EVENT",
		event: { etag: "same", versionId: "v1" },
		current: { etag: '"same"', versionId: "v1", size: 42 },
		changed: { versionId: "v2" },
	},
	{
		provider: "GCS_SERVICE_ACCOUNT",
		triggerMode: "GCS_PUBSUB",
		event: { provider: "GCS_SERVICE_ACCOUNT", generation: "123456789" },
		current: { generation: "123456789", size: 42 },
		changed: { generation: "123456790" },
	},
	{
		provider: "AZURE_BLOB",
		triggerMode: "AZURE_EVENT_GRID",
		event: {
			provider: "AZURE_BLOB",
			accountName: "sourceaccount",
			etag: "0xabc",
			versionId: "original",
		},
		current: { etag: '"0xabc"', versionId: "original", size: 42 },
		changed: { versionId: "new" },
	},
] as const;

function fixture({
	provider,
	triggerMode,
	event,
	current,
}: {
	provider: string;
	triggerMode: string;
	event: unknown;
	current: ObjectIdentity;
}) {
	const location = {
		bucket: "bucket",
		key: "in/test.mp4",
		credentialId: "cred",
	};
	const source = {
		...location,
		credential: {
			provider,
			config: { accountName: "sourceaccount" },
			secret: {},
		},
	};
	const row = {
		id: "received",
		state: "SUBMITTED",
		size: 42n,
		objectKey: location.key,
		s3Event: event,
		watchRule: {
			triggerMode,
			credential: { provider },
			bucket: location.bucket,
			credentialId: location.credentialId,
			azureAccountName: "sourceaccount",
			prefix: "in/",
			extensions: ["mp4"],
		},
	};
	const link = {
		encodingJobId: "job",
		generation: 4,
		receipts: [{ id: row.id }],
	};
	const findMany = vi.fn(async () => [row]);
	const prisma = { watchedObject: { findMany } } as unknown as AppPrismaClient;
	const head = vi.fn(async (): Promise<ObjectIdentity> => current);
	const signal = new AbortController().signal;
	const bind = () => bindWatchReference(prisma, link, source, signal, head);
	return { bind, link, head, source, findMany };
}

it.each(
	providers,
)("checks $provider event identity on Watch retries before and after transfer", async (test) => {
	const { bind, head, source } = fixture(test);
	const changed = { ...test.current, ...test.changed };
	head.mockResolvedValueOnce(changed);
	await expect(bind()).rejects.toThrow(/changed since this upload/);
	const proof = await bind();
	expect(proof.identity).toEqual(test.current);
	expect(head).toHaveBeenCalledWith(source, expect.any(AbortSignal));
	const received = {
		...source,
		pinned: true,
		identity: test.current,
		bytes: 42,
		sha256: "a".repeat(64),
	};
	await proof.verify(received);
	for (const diff of [
		{ key: "in/replaced.mp4" },
		{ bucket: "other" },
		{ bytes: 41 },
		{ sha256: "" },
		{ pinned: false },
		{ identity: undefined },
		{ identity: changed },
	]) {
		await expect(proof.verify({ ...received, ...diff })).rejects.toThrow(
			/Cannot verify/,
		);
	}
	head.mockResolvedValue(changed);
	await expect(proof.verify(received)).rejects.toThrow(
		/changed since this upload/,
	);
});

it("requires exactly one original receipt throughout the run", async () => {
	const test = providers[0];
	const { bind, link, head, findMany } = fixture(test);
	const proof = await bind();
	findMany.mockResolvedValueOnce([]);
	await expect(proof.revalidate()).rejects.toThrow(/cannot be verified/);
	link.receipts = [];
	await expect(bind()).rejects.toThrow(/Cannot verify/);
	link.receipts = [{ id: "other" }];
	await expect(bind()).rejects.toThrow(/cannot be verified/);
	link.receipts.push({ id: "received" });
	await expect(bind()).rejects.toThrow(/Cannot verify/);
	expect(head).toHaveBeenCalledTimes(1);
});

it("requires the exact reference location, credential, provider and Azure account before HEAD", async () => {
	const test = providers[2];
	for (const diff of [
		{ bucket: "other" },
		{ key: "in/different.mp4" },
		{ credentialId: "other" },
		{
			credential: {
				provider: "AZURE_BLOB",
				config: { accountName: "otheraccount" },
				secret: {},
			},
		},
		{
			credential: {
				provider: "AWS_S3",
				config: { accountName: "sourceaccount" },
				secret: {},
			},
		},
	]) {
		const { bind, source, head } = fixture(test);
		Object.assign(source, diff);
		await expect(bind()).rejects.toThrow(/could not be verified/);
		expect(head).not.toHaveBeenCalled();
	}
});

it("refuses an event generation the storage driver cannot select exactly", async () => {
	const test = providers[1];
	const generation = "9007199254740993";
	const { bind } = fixture({
		...test,
		event: { provider: "GCS_SERVICE_ACCOUNT", generation },
		current: { generation, size: 42 },
	});
	await expect(bind()).rejects.toThrow(/Cannot verify/);
});

it("pins the exact HEAD for GET and independently rechecks the original POLL milliseconds after download", async () => {
	const key = "in/clip.mp4";
	const lastModified = "2026-08-13T12:00:00.327Z";
	const mtimeMs = Date.parse(lastModified);
	const credential = { provider: "GENERIC_S3", config: {}, secret: {} };
	const source = { bucket: "assets", key, credentialId: "cred", credential };
	const row = {
		id: "receipt",
		state: "SUBMITTED",
		objectKey: key,
		watchRuleId: "rule",
		mtimeMs,
		size: 42n,
		s3Event: null,
		contentId: `42:${mtimeMs}`,
		createdAt: new Date(mtimeMs),
		watchRule: {
			id: "rule",
			triggerMode: "POLL",
			credential,
			credentialId: "cred",
			bucket: "assets",
			prefix: "in/",
			extensions: ["mp4"],
			azureAccountName: null,
		},
	};
	const prisma = {
		watchedObject: { findMany: async () => [row], findFirst: async () => null },
	} as unknown as AppPrismaClient;
	const current = {
		size: 42,
		etag: '"stable"',
		versionId: "v1",
		lastModified: "2026-08-13T12:00:00.000Z",
	};
	const item = { key, size: 42, lastModified };
	const browser = {
		listBuckets: vi.fn(),
		headObject: vi.fn(async () => current),
		listObjects: vi.fn(async () => ({ objects: [item], prefixes: [] })),
		getObject: vi.fn(async () => Readable.from([Buffer.alloc(42)])),
		dispose: vi.fn(),
	};
	const open = vi.mocked(createBrowserForCredential);
	for (let i = 0; i < 4; i++) open.mockReturnValueOnce(browser);
	const dir = await mkdtemp(join(tmpdir(), "watch-list-pin-"));
	try {
		const proof = await bindWatchReference(
			prisma,
			{ encodingJobId: "job", generation: 1, receipts: [{ id: row.id }] },
			source,
			new AbortController().signal,
		);
		expect(proof.identity).toEqual(current);
		const download = await defaultVmafDownload({
			...source,
			destPath: join(dir, "in.mp4"),
			watchIdentity: proof.identity,
		});
		expect(browser.getObject).toHaveBeenCalledExactlyOnceWith({
			bucket: "assets",
			key,
			expect: current,
		});
		expect(download).toMatchObject({
			identity: current,
			bytes: 42,
			pinned: true,
		});
		await proof.verify(download);
		expect(browser.listObjects).toHaveBeenCalledTimes(2);
		browser.listObjects.mockResolvedValueOnce({
			objects: [{ ...item, lastModified: new Date(mtimeMs + 1).toISOString() }],
			prefixes: [],
		});
		await expect(proof.revalidate()).rejects.toThrow(/replaced/);
		expect(browser.dispose).toHaveBeenCalledTimes(4);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
