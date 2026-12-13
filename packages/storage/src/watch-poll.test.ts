import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";
import { createS3Browser } from "./s3";
import { compareWatchPoll, readWatchObject } from "./watch-poll";

const key = "in/a+file.mp4";
const bucket = "test-bucket";
const lastModified = "2026-08-13T12:00:00.327Z";
const second = "2026-08-13T12:00:00.000Z";
const poll = { size: 42n, mtimeMs: Date.parse(lastModified) };
const head = {
	size: 42,
	lastModified: second,
	etag: '"current"',
	versionId: "version",
};
const listed = { key, size: 42, lastModified, etag: '"current"' };
const request = {
	provider: "GENERIC_S3",
	bucket,
	key,
	poll,
	signal: new AbortController().signal,
};

it("checks ListObjectsV2 millisecond precision against a whole-second HTTP Last-Modified using the real S3 driver", async () => {
	const calls: string[] = [];
	let mtime = lastModified;
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		if (
			req.method === "HEAD" &&
			decodeURIComponent(url.pathname) === `/${bucket}/${key}`
		) {
			calls.push("HEAD");
			res.writeHead(200, {
				"Content-Length": 42,
				"Last-Modified": new Date(mtime).toUTCString(),
				ETag: head.etag,
				"x-amz-version-id": head.versionId,
			});
			res.end();
			return;
		}
		if (
			req.method === "GET" &&
			url.pathname === `/${bucket}/` &&
			url.searchParams.get("list-type") === "2"
		) {
			calls.push(
				`LIST ${url.searchParams.get("prefix")} ${url.searchParams.get("max-keys")}`,
			);
			res.writeHead(200, { "Content-Type": "application/xml" });
			res.end(`<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
				<Contents><Key>${key}</Key><Size>42</Size><LastModified>${mtime}</LastModified><ETag>"current"</ETag></Contents>
				<IsTruncated>false</IsTruncated></ListBucketResult>`);
			return;
		}
		res.writeHead(404);
		res.end();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const browser = createS3Browser({
		credentials: { accessKeyId: "synthetic", secretAccessKey: "synthetic" },
		region: "us-east-1",
		endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		readTimeoutMs: 1000,
	});
	try {
		const current = await readWatchObject(browser, request);
		expect(current).toEqual({ ...head, pollListing: listed });
		expect(compareWatchPoll(poll, key, current)).toBe("match");
		mtime = "2026-08-13T12:00:00.328Z";
		expect(
			compareWatchPoll(poll, key, await readWatchObject(browser, request)),
		).toBe("changed");
		expect(calls).toEqual(["HEAD", `LIST ${key} 2`, "HEAD", `LIST ${key} 2`]);
	} finally {
		browser.dispose?.();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

it.each([
	"GENERIC_S3",
	"AWS_S3",
	"GCS_HMAC",
	"OCI_OBJECT_STORAGE",
	"AKAMAI_OBJECT_STORAGE",
])("uses one exact-key cancellation-bound read for %s, even when discovery was on the second", async (provider) => {
	const browser = {
		headObject: vi.fn(async () => head),
		listObjects: vi.fn(async () => ({
			objects: [{ ...listed, key: `${key}.backup` }, listed],
			prefixes: [],
			nextCursor: "more",
		})),
	};
	const observed = { ...poll, mtimeMs: Date.parse(second) };
	const current = await readWatchObject(browser, {
		...request,
		provider,
		poll: observed,
	});
	expect(compareWatchPoll(observed, key, current)).toBe("changed");
	expect(browser.listObjects).toHaveBeenCalledExactlyOnceWith({
		bucket,
		prefix: key,
		recursive: true,
		limit: 2,
		signal: request.signal,
		includeEtag: true,
	});
});

it.each([
	{ objects: [], expected: "unverified" },
	{ objects: [{ ...listed, key: `${key}.bak` }], expected: "unverified" },
	{ objects: [listed, listed], expected: "unverified" },
	{ objects: [{ ...listed, lastModified: undefined }], expected: "unverified" },
	{ objects: [{ ...listed, lastModified: second }], expected: "changed" },
	{ objects: [{ ...listed, size: 43 }], expected: "changed" },
	{ objects: [{ ...listed, etag: '"different"' }], expected: "changed" },
	{ objects: [{ ...listed, etag: "current" }], expected: "match" },
])("requires one exact and consistent LIST observation ($expected, %#)", async ({
	objects,
	expected,
}) => {
	const observed = await readWatchObject(
		{
			headObject: async () => head,
			listObjects: async () => ({ objects, prefixes: [] }),
		},
		request,
	);
	expect(compareWatchPoll(poll, key, observed)).toBe(expected);
});

it("does not authorize an incompatible HEAD with a matching LIST or broaden event reads", async () => {
	const listObjects = vi.fn(async () => ({ objects: [listed], prefixes: [] }));
	for (const [different, expected] of [
		[{ size: 43 }, "changed"],
		[{ lastModified: "2026-08-13T12:00:01.000Z" }, "changed"],
		[{ lastModified: "2026-08-13T12:00:00.326Z" }, "changed"],
		[{ lastModified: undefined }, "unverified"],
		[{ lastModified }, "match"],
	] as const) {
		const current = await readWatchObject(
			{ headObject: async () => ({ ...head, ...different }), listObjects },
			request,
		);
		expect(compareWatchPoll(poll, key, current)).toBe(expected);
	}
	const browser = { headObject: async () => head, listObjects };
	for (const provider of ["GCS_SERVICE_ACCOUNT", "AZURE_BLOB"]) {
		expect(
			compareWatchPoll(
				poll,
				key,
				await readWatchObject(browser, { ...request, provider }),
			),
		).toBe("changed");
	}
	expect(
		await readWatchObject(browser, { ...request, poll: undefined }),
	).toEqual(head);
	expect(listObjects).not.toHaveBeenCalled();
});
