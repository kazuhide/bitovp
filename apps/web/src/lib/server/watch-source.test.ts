import { afterEach, expect, it, vi } from "vitest";
import { inspectWatchSource, watchSourceConflict } from "./watch-source";

const { open } = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("@bitovp/storage", async (original) => ({
	...(await original<typeof import("@bitovp/storage")>()),
	createBrowserForCredential: open,
}));

function setup() {
	const credential = {
		provider: "AZURE_BLOB" as const,
		updatedAt: new Date(10),
	};
	const link = { id: "receipt", watchRuleId: "rule" };
	const source = {
		...link,
		objectKey: "in/movie.mp4",
		contentId: "100:11",
		size: 100n,
		mtimeMs: 11,
		s3Event: null,
		createdAt: new Date(20),
		watchRule: {
			triggerMode: "POLL" as const,
			credentialId: "cred",
			bucket: "assets",
			prefix: "in/",
			extensions: ["mp4"],
			azureAccountName: "original",
			credential,
		},
	};
	const get = vi.fn().mockResolvedValue({
		...credential,
		organizationId: "org",
		config: { accountName: "original" },
	});
	const revealVersioned = vi
		.fn()
		.mockResolvedValue({ ...credential, secret: "{}" });
	const findFirst = vi.fn().mockResolvedValue(source);
	const ctx = {
		tenant: { organizationId: "org" },
		prisma: { watchedObject: { findFirst } },
		credentials: { get, revealVersioned },
	} as unknown as Parameters<typeof inspectWatchSource>[0];
	const headObject = vi
		.fn()
		.mockResolvedValue({ size: 100, lastModified: new Date(11).toISOString() });
	const dispose = vi.fn();
	open.mockReturnValue({ headObject, dispose });
	const replacement = vi.fn().mockResolvedValue(null);
	const tx = {
		watchedObject: { findFirst: replacement },
	} as unknown as Parameters<typeof watchSourceConflict>[0];
	return {
		ctx,
		tx,
		source,
		findFirst,
		headObject,
		dispose,
		get,
		revealVersioned,
		credential,
		replacement,
		inspect: () => inspectWatchSource(ctx, link, "job"),
	};
}
afterEach(() => {
	vi.useRealTimers();
	vi.resetAllMocks();
});

it("bounds HEAD on the exact Azure account and invalidates a changed snapshot after locking", async () => {
	const f = setup();
	const proof = await f.inspect();
	expect(proof).toEqual(f.source);
	expect(f.headObject).toHaveBeenCalledWith({
		bucket: "assets",
		key: f.source.objectKey,
		signal: expect.any(AbortSignal),
	});
	expect(f.dispose).toHaveBeenCalledOnce();
	expect(await watchSourceConflict(f.tx, f.source, proof)).toBeNull();
	const changed = structuredClone(f.source);
	changed.watchRule.credential.updatedAt = new Date(15);
	expect(await watchSourceConflict(f.tx, changed, proof)).toBe(
		"WATCH_SOURCE_CHANGED",
	);
	f.replacement.mockResolvedValue({ id: "newer" });
	expect(await watchSourceConflict(f.tx, f.source, proof)).toBe(
		"WATCH_SOURCE_CHANGED",
	);
});
it.each([
	"account",
	"revision",
	"secret",
	"timestamp",
	"allowlist",
] as const)("fails closed before storage access on invalid %s", async (kind) => {
	const f = setup();
	if (kind === "timestamp") f.source.mtimeMs = 0;
	if (kind === "allowlist") f.source.watchRule.extensions = ["mov"];
	if (kind === "revision" || kind === "account")
		f.get.mockResolvedValue({
			...f.credential,
			organizationId: "org",
			config: { accountName: kind === "account" ? "moved" : "original" },
			updatedAt: new Date(kind === "revision" ? 11 : 10),
		});
	if (kind === "secret")
		f.revealVersioned.mockResolvedValue({
			...f.credential,
			updatedAt: new Date(20),
			secret: "{}",
		});
	expect(await f.inspect()).toBe("WATCH_SOURCE_UNVERIFIED");
	expect(open).not.toHaveBeenCalled();
	if (kind !== "secret") expect(f.revealVersioned).not.toHaveBeenCalled();
});

it("checks the Azure event account and Blob version before accepting the original reference", async () => {
	const f = setup();
	const source = {
		...f.source,
		watchRule: {
			...f.source.watchRule,
			triggerMode: "AZURE_EVENT_GRID" as const,
		},
		s3Event: {
			provider: "AZURE_BLOB",
			accountName: "original",
			etag: "0xabc",
			versionId: "v1",
		},
	};
	f.findFirst.mockResolvedValue(source);
	f.headObject.mockResolvedValue({
		size: 100,
		etag: '"0xabc"',
		versionId: "v1",
	});
	const proof = await inspectWatchSource(f.ctx, source, "job", "RETRY_QC");
	expect(proof).toEqual(source);
	expect(await watchSourceConflict(f.tx, source, proof)).toBeNull();
	const changed = {
		...source,
		s3Event: { ...source.s3Event, versionId: "v2" },
	};
	expect(await watchSourceConflict(f.tx, changed, proof)).toBe(
		"WATCH_SOURCE_CHANGED",
	);
	f.findFirst.mockResolvedValue({
		...source,
		s3Event: { ...source.s3Event, accountName: "rotated" },
	});
	expect(await f.inspect()).toBe("WATCH_SOURCE_CHANGED");
	expect(f.headObject).toHaveBeenCalledOnce();
	f.findFirst.mockResolvedValue({
		...source,
		s3Event: { ...source.s3Event, versionId: undefined },
	});
	expect(await f.inspect()).toMatchObject({ id: source.id });
});

it("rejects VMAF-only reads when the driver cannot pin a matching original object", async () => {
	const f = setup();
	expect(await f.inspect()).toEqual(f.source);
	expect(await inspectWatchSource(f.ctx, f.source, "job", "RETRY_QC")).toBe(
		"WATCH_SOURCE_UNVERIFIED",
	);
	const credential = {
		provider: "GCS_SERVICE_ACCOUNT",
		updatedAt: new Date(10),
	};
	const generation = "123456789012345678";
	const source = {
		...f.source,
		watchRule: {
			...f.source.watchRule,
			triggerMode: "GCS_PUBSUB",
			azureAccountName: null,
			credential,
		},
		s3Event: { provider: credential.provider, generation },
	};
	f.findFirst.mockResolvedValue(source);
	f.get.mockResolvedValue({ ...credential, organizationId: "org", config: {} });
	f.revealVersioned.mockResolvedValue({ ...credential, secret: "{}" });
	f.headObject.mockResolvedValue({ size: 100, generation });
	expect(await f.inspect()).toEqual(source);
	expect(await inspectWatchSource(f.ctx, source, "job", "MEASURE")).toBe(
		"WATCH_SOURCE_UNVERIFIED",
	);
});
it.each([
	[100, 12, "WATCH_SOURCE_CHANGED"],
	[101, 11, "WATCH_SOURCE_CHANGED"],
	[100, undefined, "WATCH_SOURCE_UNVERIFIED"],
] as const)("refuses replacement or unverifiable metadata (%s, %s)", async (size, mtime, code) => {
	const f = setup();
	f.headObject.mockResolvedValue({
		size,
		lastModified: mtime ? new Date(mtime).toISOString() : undefined,
	});
	expect(await f.inspect()).toBe(code);
	expect(f.dispose).toHaveBeenCalledOnce();
});
it("aborts and disposes a stalled metadata request even when the driver ignores cancellation", async () => {
	vi.useFakeTimers();
	const f = setup();
	f.headObject.mockReturnValue(new Promise(() => {}));
	const pending = f.inspect();
	await vi.advanceTimersByTimeAsync(3000);
	expect(await pending).toBe("WATCH_SOURCE_UNVERIFIED");
	expect(f.headObject.mock.calls[0]?.[0].signal.aborted).toBe(true);
	expect(f.dispose).toHaveBeenCalledOnce();
});

function compatibleFixture() {
	const f = setup();
	const lastModified = "2026-08-13T12:00:00.327Z";
	const mtimeMs = Date.parse(lastModified);
	const credential = {
		provider: "GENERIC_S3" as const,
		updatedAt: new Date(10),
	};
	const source = {
		...f.source,
		mtimeMs,
		contentId: `100:${mtimeMs}`,
		watchRule: { ...f.source.watchRule, credential, azureAccountName: null },
	};
	f.findFirst.mockResolvedValue(source);
	f.get.mockResolvedValue({ ...credential, organizationId: "org", config: {} });
	f.revealVersioned.mockResolvedValue({ ...credential, secret: "{}" });
	const current = {
		size: 100,
		lastModified: "2026-08-13T12:00:00Z",
		etag: '"v1"',
	};
	f.headObject.mockResolvedValue(current);
	const exact = { key: source.objectKey, size: 100, lastModified };
	const listObjects = vi
		.fn()
		.mockResolvedValue({ objects: [exact], prefixes: [] });
	open.mockReturnValue({
		headObject: f.headObject,
		listObjects,
		dispose: f.dispose,
	});
	return { ...f, source, current, exact, listObjects };
}

it.each([
	"REARM",
	"ENCODE",
	"MEASURE",
	"RETRY_QC",
] as const)("confirms the original POLL listing before %s without accepting same-second replacement", async (mode) => {
	const f = compatibleFixture();
	const verify = () =>
		mode === "REARM"
			? inspectWatchSource(f.ctx, f.source)
			: inspectWatchSource(f.ctx, f.source, "job", mode);
	const proof = await verify();
	expect(proof).toEqual(f.source);
	expect(await watchSourceConflict(f.tx, f.source, proof)).toBeNull();
	expect(f.listObjects).toHaveBeenCalledWith(
		expect.objectContaining({
			bucket: f.source.watchRule.bucket,
			prefix: f.source.objectKey,
			signal: f.headObject.mock.calls[0]?.[0].signal,
		}),
	);
	f.listObjects.mockResolvedValueOnce({
		objects: [{ ...f.exact, lastModified: "2026-08-13T12:00:00.328Z" }],
		prefixes: [],
	});
	expect(await verify()).toBe("WATCH_SOURCE_CHANGED");
	f.listObjects.mockResolvedValueOnce({
		objects: [{ ...f.exact, key: `${f.source.objectKey}.other` }],
		prefixes: [],
	});
	expect(await verify()).toBe("WATCH_SOURCE_UNVERIFIED");
	if (mode === "MEASURE" || mode === "RETRY_QC") {
		f.headObject.mockResolvedValueOnce({ ...f.current, etag: undefined });
		expect(await verify()).toBe("WATCH_SOURCE_UNVERIFIED");
	}
});

it("bounds a stalled exact-key listing in the same deadline as HEAD", async () => {
	vi.useFakeTimers();
	const f = compatibleFixture();
	f.listObjects.mockReturnValue(new Promise(() => {}));
	const pending = f.inspect();
	await vi.advanceTimersByTimeAsync(3000);
	expect(await pending).toBe("WATCH_SOURCE_UNVERIFIED");
	expect(f.listObjects.mock.calls[0]?.[0].signal.aborted).toBe(true);
	expect(f.dispose).toHaveBeenCalledOnce();
});
