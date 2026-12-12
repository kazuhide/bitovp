import { PassThrough, Readable } from "node:stream";
import {
	InvalidObjectRangeResponseError,
	type ObjectStorageBrowser,
	ObjectVersionMismatchError,
} from "@bitovp/storage";
import { describe, expect, it, vi } from "vitest";
import { createVodRangeBridge } from "./range-bridge";

const source = {
	key: "source-a",
	credentialId: "00000000-0000-4000-8000-000000000001",
	bucket: "media",
	objectKey: "private/source.mp4",
};
const identity = { size: 10, etag: '"pinned"' };
const fixture = (get: ObjectStorageBrowser["getObject"]) => ({
	listBuckets: async () => [],
	listObjects: async () => ({ objects: [], prefixes: [] }),
	getObject: get,
});

describe("private pinned storage Range bridge", () => {
	it("requires its random path token and serves only capped conditional ranges", async () => {
		const get = vi.fn(async ({ range }) =>
			Readable.from([
				Buffer.from("0123456789").subarray(range.start, range.end + 1),
			]),
		);
		const bridge = await createVodRangeBridge({
			sources: [{ source, identity }],
			browserFor: async () => fixture(get),
			maxRequestBytes: 4,
		});
		try {
			const url = bridge.urlFor(source.key);
			expect(new URL(url).hostname).toBe("127.0.0.1");
			expect((await fetch(new URL("/wrong/0", url))).status).toBe(404);
			expect((await fetch(url, { method: "POST" })).status).toBe(405);
			expect((await fetch(url)).status).toBe(416);
			const head = await fetch(url, { method: "HEAD" });
			expect(head.headers.get("content-length")).toBe("10");
			const response = await fetch(url, { headers: { Range: "bytes=3-" } });
			expect(response.status).toBe(206);
			expect(response.headers.get("content-range")).toBe("bytes 3-6/10");
			expect(await response.text()).toBe("3456");
			expect(get).toHaveBeenCalledWith({
				bucket: "media",
				key: "private/source.mp4",
				range: { start: 3, end: 6 },
				expect: identity,
				signal: expect.any(AbortSignal),
			});
			expect(bridge.bytesRead).toBe(4);
		} finally {
			await bridge.close();
		}
	});
	it("refuses identity-less sources before creating a listener", async () => {
		await expect(
			createVodRangeBridge({
				sources: [{ source, identity: { size: 10 } }],
				browserFor: async () => fixture(vi.fn()),
			}),
		).rejects.toMatchObject({ code: "SOURCE_UNVERIFIED" });
	});
	it.each([
		{
			failure: new ObjectVersionMismatchError(
				"media",
				"private/source.mp4",
				identity,
			),
			code: "SOURCE_CHANGED",
			status: 409,
		},
		{
			failure: new InvalidObjectRangeResponseError(),
			code: "SOURCE_RANGE_INVALID",
			status: 502,
		},
	])("rejects $code without fallback or response bytes", async ({
		failure,
		code,
		status,
	}) => {
		const get = vi.fn(async () => {
			throw failure;
		});
		const bridge = await createVodRangeBridge({
			sources: [{ source, identity }],
			browserFor: async () => fixture(get),
			verifyRangeResponse: true,
		});
		try {
			const response = await fetch(bridge.urlFor(source.key), {
				headers: { Range: "bytes=0-2" },
			});
			expect(response.status).toBe(status);
			expect(await response.text()).toBe("");
			expect(() => bridge.throwIfFailed()).toThrow(
				expect.objectContaining({ code }),
			);
			expect(get).toHaveBeenCalledExactlyOnceWith({
				bucket: "media",
				key: "private/source.mp4",
				expect: identity,
				expectSize: 10,
				range: { start: 0, end: 2 },
				signal: expect.any(AbortSignal),
			});
		} finally {
			await bridge.close();
		}
	});
	it("bounds aggregate reads and destroys a stream that ignores its range", async () => {
		const stream = Readable.from([Buffer.from("0123456789")]);
		const bridge = await createVodRangeBridge({
			sources: [{ source, identity }],
			browserFor: async () => fixture(async () => stream),
			maxRequestBytes: 4,
			maxBytes: 4,
		});
		try {
			await fetch(bridge.urlFor(source.key), {
				headers: { Range: "bytes=0-3" },
			})
				.then((r) => r.arrayBuffer())
				.catch(() => undefined);
			expect(() => bridge.throwIfFailed()).toThrow(
				expect.objectContaining({ code: "SOURCE_RANGE_INVALID" }),
			);
			expect(stream.destroyed).toBe(true);
		} finally {
			await bridge.close();
		}
	});
	it("reserves remaining verified bytes across concurrent seeks", async () => {
		let markStarted: () => void = () => {};
		let releaseFirst: () => void = () => {};
		const firstStarted = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		const release = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		const get: NonNullable<ObjectStorageBrowser["getObject"]> = vi.fn(
			async (input) => {
				const range = input.range;
				if (!range || range.end === undefined)
					throw new Error("Fixture needs a bounded range");
				if (range.start === 0) {
					markStarted();
					await release;
				}
				return Readable.from([
					Buffer.from("0123456789").subarray(range.start, range.end + 1),
				]);
			},
		);
		const bridge = await createVodRangeBridge({
			sources: [{ source, identity }],
			browserFor: async () => fixture(get),
			maxRequestBytes: 6,
			maxBytes: 8,
			verifyRangeResponse: true,
		});
		try {
			const url = bridge.urlFor(source.key);
			const first = fetch(url, { headers: { Range: "bytes=0-5" } });
			await firstStarted;
			const second = await fetch(url, { headers: { Range: "bytes=6-9" } });
			expect(second.headers.get("content-range")).toBe("bytes 6-7/10");
			expect(await second.text()).toBe("67");
			releaseFirst();
			expect(await (await first).text()).toBe("012345");
			expect(get).toHaveBeenNthCalledWith(2, {
				bucket: "media",
				key: "private/source.mp4",
				range: { start: 6, end: 7 },
				expect: identity,
				expectSize: 10,
				signal: expect.any(AbortSignal),
			});
			expect(bridge.bytesRead).toBe(8);
			expect(bridge.requestCount).toBe(2);
			bridge.throwIfFailed();
		} finally {
			releaseFirst();
			await bridge.close();
		}
	});
	it("charges a verified seek even when the decoder closes its response early", async () => {
		const first = new PassThrough();
		first.write("0");
		const closed = new Promise<void>((resolve) => first.once("close", resolve));
		const get: NonNullable<ObjectStorageBrowser["getObject"]> = vi.fn(
			async ({ range }) =>
				range?.start === 0 ? first : Readable.from([Buffer.from("67")]),
		);
		const bridge = await createVodRangeBridge({
			sources: [{ source, identity }],
			browserFor: async () => fixture(get),
			maxRequestBytes: 6,
			maxBytes: 8,
			verifyRangeResponse: true,
		});
		try {
			const url = bridge.urlFor(source.key);
			const response = await fetch(url, { headers: { Range: "bytes=0-5" } });
			expect(response.status).toBe(206);
			await response.body?.cancel();
			await closed;
			const second = await fetch(url, { headers: { Range: "bytes=6-9" } });
			expect(second.headers.get("content-range")).toBe("bytes 6-7/10");
			expect(await second.text()).toBe("67");
			expect(bridge.bytesRead).toBe(3);
			expect(bridge.requestCount).toBe(2);
			bridge.throwIfFailed();
		} finally {
			await bridge.close();
		}
	});
	it("can close while a storage promise never resolves", async () => {
		let markStarted: (signal: AbortSignal | undefined) => void = () => {};
		const started = new Promise<AbortSignal | undefined>((resolve) => {
			markStarted = resolve;
		});
		const bridge = await createVodRangeBridge({
			sources: [{ source, identity }],
			browserFor: async () =>
				fixture(({ signal }) => {
					markStarted(signal);
					return new Promise(() => {});
				}),
		});
		const request = fetch(bridge.urlFor(source.key), {
			headers: { Range: "bytes=0-3" },
		}).catch(() => undefined);
		const signal = await started;
		expect(signal?.aborted).toBe(false);
		await bridge.close();
		expect(signal?.aborted).toBe(true);
		await request;
	});
});
