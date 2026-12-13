import { afterEach, expect, it, vi } from "vitest";
import { inspectPollSource, pollSourceConflict } from "./watch-poll-source";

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
	} as unknown as Parameters<typeof inspectPollSource>[0];
	const headObject = vi
		.fn()
		.mockResolvedValue({ size: 100, lastModified: new Date(11).toISOString() });
	const dispose = vi.fn();
	open.mockReturnValue({ headObject, dispose });
	const replacement = vi.fn().mockResolvedValue(null);
	const tx = {
		watchedObject: { findFirst: replacement },
	} as unknown as Parameters<typeof pollSourceConflict>[0];
	return {
		ctx,
		tx,
		source,
		headObject,
		dispose,
		get,
		revealVersioned,
		credential,
		replacement,
		inspect: () => inspectPollSource(ctx, link, "job"),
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
	expect(await pollSourceConflict(f.tx, f.source, proof)).toBeNull();
	const changed = structuredClone(f.source);
	changed.watchRule.credential.updatedAt = new Date(15);
	expect(await pollSourceConflict(f.tx, changed, proof)).toBe(
		"WATCH_SOURCE_CHANGED",
	);
	f.replacement.mockResolvedValue({ id: "newer" });
	expect(await pollSourceConflict(f.tx, f.source, proof)).toBe(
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
