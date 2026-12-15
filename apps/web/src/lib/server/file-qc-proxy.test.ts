import { createHash } from "node:crypto";
import { PassThrough, Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ServerContext } from "./context";
import type { PlaybackSource } from "./file-qc-playback";

const mocks = vi.hoisted(() => ({
	storage: vi.fn(),
	getObject: vi.fn(),
	headObject: vi.fn(),
	dispose: vi.fn(),
	close: vi.fn(),
	render: vi.fn(),
	open: vi.fn(),
}));
vi.mock("./storage", () => ({ fileQcBrowserForCredentialId: mocks.storage }));
vi.mock("./file-qc-playback", () => ({
	fileQcPlaybackViewer: (tenant: { actor?: string }) => ({
		organizationId: "org",
		session: [tenant.actor ?? "viewer"],
		expiresAt: Date.now() + 60_000,
	}),
}));
vi.mock("./file-qc-proxy-media", async (original) => ({
	...(await original<typeof import("./file-qc-proxy-media")>()),
	anonymousReviewFile: mocks.open,
	renderReviewMedia: mocks.render,
}));

import { prepareReviewGroup } from "./file-qc-preview-response";
import {
	prepareReviewProxy,
	serveReviewAudition,
	serveReviewProxy,
} from "./file-qc-proxy";

const bytes = Buffer.from("verified");
const storage = {
	provider: "GENERIC_S3",
	namespaceId: "https://objects.invalid",
};
const ctx = { tenant: {} } as ServerContext;
const source = (key: string) =>
	({
		storage,
		target: {
			credentialId: "cred",
			bucket: "bucket",
			key,
			size: bytes.length,
			expect: { etag: "etag" },
		},
		proof: {
			orgId: "org",
			key,
			sha256: createHash("sha256").update(bytes).digest("hex"),
		},
		video: {
			durationSec: 3,
			tracks: [{ index: 1, channels: 2 }],
			audioStream: 1,
		},
		proxy: false,
	}) as unknown as PlaybackSource;
function audition(key: string, controller: AbortController) {
	return serveReviewAudition(
		ctx,
		source(key),
		{ audioStream: 1, channel: 0, atMs: 1500 },
		{ signal: controller.signal } as Request,
	);
}

beforeEach(() => {
	vi.resetAllMocks();
	mocks.headObject.mockResolvedValue({ size: bytes.length, etag: "etag" });
	mocks.storage.mockResolvedValue({
		...storage,
		browser: {
			getObject: mocks.getObject,
			headObject: mocks.headObject,
			dispose: mocks.dispose,
		},
	});
	mocks.open.mockResolvedValue({
		close: mocks.close,
		write: async (chunk: Buffer) => ({ bytesWritten: chunk.length }),
	});
});
afterEach(() => {
	vi.restoreAllMocks();
});

it("cancels a pending GET, closes the scratch file and discards a late response without consuming it", async () => {
	const pending = Promise.withResolvers<Readable>();
	const started = Promise.withResolvers<AbortSignal>();
	mocks.getObject.mockImplementation(({ signal }) => {
		started.resolve(signal);
		return pending.promise;
	});
	const controller = new AbortController();
	const response = audition("waiting", controller);
	const download = await started.promise;
	controller.abort();
	const canceled = await response;
	expect(canceled.status).toBe(408);
	expect(download.aborted).toBe(true);
	expect(mocks.close).toHaveBeenCalledOnce();
	expect(mocks.dispose).toHaveBeenCalledTimes(2);
	const late = new PassThrough();
	pending.resolve(late);
	await vi.waitFor(() => expect(late.destroyed).toBe(true));
	expect(mocks.render).not.toHaveBeenCalled();
}, 5000);

it("interrupts a stalled body and immediately frees each of more than four successive reservations", async () => {
	for (let i = 0; i < 6; i++) {
		const controller = new AbortController();
		const body = new PassThrough();
		const reading = Promise.withResolvers<void>();
		mocks.open.mockResolvedValueOnce({
			close: mocks.close,
			write: async (chunk: Buffer) => {
				reading.resolve();
				return { bytesWritten: chunk.length };
			},
		});
		mocks.getObject.mockResolvedValueOnce(body);
		const response = audition(`aborted-${i}`, controller);
		body.write(bytes.subarray(0, 2));
		await reading.promise;
		expect(mocks.getObject).toHaveBeenCalledTimes(i + 1);
		controller.abort();
		expect((await response).status).toBe(408);
		expect(body.destroyed).toBe(true);
		expect(mocks.close).toHaveBeenCalledTimes(i + 1);
	}
	expect(mocks.render).not.toHaveBeenCalled();
}, 5000);

it("does not start a transfer when the audition closes during a pending access check", async () => {
	const pending = Promise.withResolvers<unknown>();
	const started = Promise.withResolvers<void>();
	mocks.headObject.mockImplementation(() => {
		started.resolve();
		return pending.promise;
	});
	const controller = new AbortController();
	const response = audition("head", controller);
	await started.promise;
	controller.abort();
	expect((await response).status).toBe(408);
	expect(mocks.dispose).toHaveBeenCalledOnce();
	expect(mocks.getObject).not.toHaveBeenCalled();
	pending.resolve({ size: bytes.length, etag: "etag" });
}, 5000);

it("keeps an independently owned preview download and its lease alive when an overlapping listener closes", async () => {
	const pending = Promise.withResolvers<Readable>();
	const started = Promise.withResolvers<AbortSignal>();
	mocks.getObject.mockImplementation(({ signal }) => {
		started.resolve(signal);
		return pending.promise;
	});
	mocks.render.mockResolvedValue({ file: { close: vi.fn() }, size: 1024 });
	const video = source("shared");
	const prepared = prepareReviewProxy(ctx, video);
	const signal = await started.promise;
	const controller = new AbortController();
	const concurrent = await audition("shared", controller);
	expect(concurrent.ok).toBe(false);
	controller.abort();
	expect(signal.aborted).toBe(false);
	pending.resolve(Readable.from([bytes]));
	expect(await prepared).toBe(true);
	expect(await prepareReviewProxy(ctx, video)).toBe(true);
	expect(mocks.render).toHaveBeenCalledOnce();
	expect(mocks.getObject).toHaveBeenCalledOnce();
	expect(signal.aborted).toBe(false);
});

it("does not await a stalled provider iterator to release a canceled audition", async () => {
	const started = Promise.withResolvers<void>();
	const pending = Promise.withResolvers<IteratorResult<Buffer>>();
	const destroy = vi.fn();
	mocks.getObject.mockResolvedValue({
		destroy,
		[Symbol.asyncIterator]() {
			return {
				next() {
					started.resolve();
					return pending.promise;
				},
			};
		},
	});
	const controller = new AbortController();
	const response = audition("stalled", controller);
	await started.promise;
	controller.abort();
	expect((await response).status).toBe(408);
	expect(destroy).toHaveBeenCalledOnce();
	expect(mocks.close).toHaveBeenCalledOnce();
	expect(mocks.dispose).toHaveBeenCalledTimes(2);
	pending.resolve({ done: false, value: bytes });
	expect(mocks.render).not.toHaveBeenCalled();
}, 5000);

function cacheVideo(key: string, track = 1) {
	const result = source(key);
	result.video.audioStream = track;
	return result;
}
function cachedHead(video: PlaybackSource, user = ctx) {
	return serveReviewProxy(
		user,
		video,
		new Request("https://review.invalid", { method: "HEAD" }),
	);
}
function completedMedia() {
	const released = vi.fn();
	mocks.getObject.mockImplementation(async () => Readable.from([bytes]));
	mocks.render.mockImplementation(async () => ({
		file: { close: released },
		size: 1024,
	}));
	return released;
}

it.each([
	"cancel",
	"failure",
])("frees an unused verified source on Solo render %s", async (mode) => {
	mocks.getObject.mockImplementation(async () => Readable.from([bytes]));
	for (let i = 0; i < 6; i++) {
		const controller = new AbortController();
		let aborted: boolean | undefined;
		mocks.render.mockImplementationOnce(
			async (_file, _video, signal: AbortSignal) => {
				if (mode === "cancel") controller.abort();
				aborted = signal.aborted;
				throw new Error("interrupted conversion");
			},
		);
		const result = await audition(`${mode}-after-verify-${i}`, controller);
		expect(aborted).toBe(mode === "cancel");
		expect(result.status).toBe(mode === "cancel" ? 408 : 503);
		expect(mocks.render).toHaveBeenCalledTimes(i + 1);
	}
	completedMedia();
	expect(await prepareReviewProxy(ctx, cacheVideo(`after-${mode}`))).toBe(true);
});
it("switches a comparison to a third language by retiring the two least recently used completed variants", async () => {
	const released = completedMedia();
	const pair = (track: number) =>
		[cacheVideo("input", track), cacheVideo("output", track)] as const;
	for (const track of [1, 2])
		await Promise.all(pair(track).map((v) => prepareReviewProxy(ctx, v)));
	for (const v of pair(1)) expect((await cachedHead(v)).status).toBe(200);
	const other = { tenant: { actor: "other" } } as unknown as ServerContext;
	expect((await cachedHead(pair(1)[0], other)).status).toBe(409);
	expect(
		await Promise.all(pair(3).map((v) => prepareReviewProxy(ctx, v))),
	).toEqual([true, true]);
	for (const v of pair(2)) expect((await cachedHead(v)).status).toBe(409);
	for (const v of [...pair(1), ...pair(3)])
		expect((await cachedHead(v)).status).toBe(200);
	expect(released).toHaveBeenCalledTimes(2);
	expect(mocks.render).toHaveBeenCalledTimes(6);
});

it("pins access checks and pending downloads under pressure, then reclaims an idle slot", async () => {
	completedMedia();
	const existing = cacheVideo("reading");
	await prepareReviewProxy(ctx, existing);
	const check = Promise.withResolvers<void>(),
		checking = Promise.withResolvers<void>();
	mocks.headObject.mockImplementationOnce(async () => {
		checking.resolve();
		await check.promise;
		return { size: bytes.length, etag: "etag" };
	});
	const reading = cachedHead(existing);
	await checking.promise;
	const gates = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
	const signals: AbortSignal[] = [];
	const downloading = Promise.withResolvers<void>();
	mocks.getObject.mockImplementation(async ({ signal }) => {
		const gate = gates[signals.length];
		signals.push(signal);
		if (signals.length === 3) downloading.resolve();
		await gate?.promise;
		return Readable.from([bytes]);
	});
	const waiting = gates.map((_, i) =>
		prepareReviewProxy(ctx, cacheVideo("download", i)),
	);
	await downloading.promise;
	try {
		await expect(prepareReviewProxy(ctx, cacheVideo("extra"))).rejects.toThrow(
			"capacity",
		);
		expect(signals.every((signal) => !signal.aborted)).toBe(true);
	} finally {
		check.resolve();
		for (const gate of gates) gate.resolve();
	}
	expect((await reading).status).toBe(200);
	expect(await Promise.all(waiting)).toEqual([true, true, true]);
	expect(await prepareReviewProxy(ctx, cacheVideo("extra"))).toBe(true);
});

it("holds the faster comparison side until the slower side is ready under LRU pressure", async () => {
	completedMedia();
	const fast = cacheVideo("pair-fast");
	const slow = cacheVideo("pair-slow");
	const release = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	await prepareReviewProxy(ctx, fast);
	mocks.getObject.mockImplementationOnce(async () => {
		started.resolve();
		await release.promise;
		return Readable.from([bytes]);
	});
	const pair = prepareReviewGroup(ctx, [fast, slow]);
	await started.promise;
	try {
		// Force the already rendered side to the front of the LRU while the
		// slower side still owns an active storage request.
		for (let i = 0; i < 4; i++) {
			expect(await prepareReviewProxy(ctx, cacheVideo("pressure", i))).toBe(
				true,
			);
		}
	} finally {
		release.resolve();
	}
	expect(await pair).toBe(true);
	expect((await cachedHead(fast)).status).toBe(200);
	expect((await cachedHead(slow)).status).toBe(200);
	// Once the descriptor is complete the two sides can both be reclaimed.
	for (let i = 0; i < 4; i++)
		await prepareReviewProxy(ctx, cacheVideo("released", i));
	expect((await cachedHead(fast)).status).toBe(409);
	expect((await cachedHead(slow)).status).toBe(409);
});

it("releases the other side's extra pin when paired preparation rejects", async () => {
	completedMedia();
	const fast = cacheVideo("rejected-fast");
	await prepareReviewProxy(ctx, fast);
	mocks.getObject.mockRejectedValueOnce(new Error("source unavailable"));
	await expect(
		prepareReviewGroup(ctx, [fast, cacheVideo("rejected-slow")]),
	).rejects.toThrow("source unavailable");
	for (let i = 0; i < 4; i++)
		await prepareReviewProxy(ctx, cacheVideo("after-rejection", i));
	expect((await cachedHead(fast)).status).toBe(409);
});
