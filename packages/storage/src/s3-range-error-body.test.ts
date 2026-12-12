import { once } from "node:events";
import { PassThrough, Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TransferSizeLimitError } from "./digest";
import { createS3Browser } from "./s3";
import { ObjectVersionMismatchError } from "./types";

const dispatch = vi.hoisted(() => vi.fn());
vi.mock("@aws-sdk/client-s3", async (importOriginal) => {
	const sdk = await importOriginal<typeof import("@aws-sdk/client-s3")>();
	return {
		...sdk,
		S3Client: class extends sdk.S3Client {
			constructor(config: import("@aws-sdk/client-s3").S3ClientConfig) {
				super(config);
				this.config.requestHandler.handle = dispatch;
			}
		},
	};
});

const limit = 64 * 1024;
const selectors = { etag: '"fixture"', versionId: "v1" };
const source = { bucket: "fixture", key: "sample.mp4", expect: selectors };
const strict = { ...source, range: { start: 0, end: 2 }, expectSize: 42 };
let browser: ReturnType<typeof createS3Browser>;
beforeEach(() => {
	dispatch.mockReset();
	browser = createS3Browser({
		credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
		region: "us-east-1",
		endpoint: "https://storage.example.invalid",
		readTimeoutMs: 1000,
	});
});
afterEach(() => browser.dispose?.());

function reply(
	statusCode: number,
	body: Readable,
	headers: Record<string, string> = {},
) {
	dispatch.mockResolvedValueOnce({ response: { statusCode, body, headers } });
}

it.each([
	"advertised",
	"chunked",
])("caps a verified Range error body (%s length)", async (kind) => {
	const fixture = Readable.from([
		Buffer.alloc(limit / 2, 32),
		Buffer.alloc(limit / 2, 32),
		Buffer.from("x"),
	]);
	reply(
		400,
		fixture,
		kind === "advertised" ? { "content-length": String(limit + 1) } : {},
	);
	await expect(browser.getObject?.(strict)).rejects.toBeInstanceOf(
		TransferSizeLimitError,
	);
	expect(fixture.destroyed).toBe(true);
	expect(fixture.readableDidRead).toBe(kind === "chunked");
	expect(dispatch).toHaveBeenCalledOnce();
});

it("closes a partially read error stream on request cancellation", async () => {
	const fixture = new PassThrough();
	const resumed = once(fixture, "resume");
	const close = new Promise<void>((resolve) => fixture.once("close", resolve));
	const controller = new AbortController();
	reply(403, fixture);
	try {
		const outcome = expect(
			browser.getObject?.({ ...strict, signal: controller.signal }),
		).rejects.toMatchObject({ name: "AbortError" });
		await resumed;
		fixture.write("<Error>");
		controller.abort();
		await outcome;
		await close;
		expect(fixture.destroyed).toBe(true);
		expect(fixture.readableDidRead).toBe(true);
	} finally {
		fixture.destroy();
	}
});

it("keeps a genuine 412 without reading its response body", async () => {
	const fixture = Readable.from([
		Buffer.from("<Error><Code>PreconditionFailed</Code></Error>"),
	]);
	reply(412, fixture, { "content-length": String(limit + 1) });
	await expect(browser.getObject?.(strict)).rejects.toBeInstanceOf(
		ObjectVersionMismatchError,
	);
	expect(fixture.readableDidRead).toBe(false);
	expect(fixture.destroyed).toBe(true);
});

it("gives a bounded error body back to the SDK's normal classifier", async () => {
	reply(
		403,
		Readable.from([
			Buffer.from(
				"<Error><Code>AccessDenied</Code><Message>Fixture error</Message></Error>",
			),
		]),
	);
	await expect(browser.getObject?.(strict)).rejects.toMatchObject({
		name: "AccessDenied",
		message: "Fixture error",
		$metadata: { httpStatusCode: 403 },
	});
	reply(
		404,
		Readable.from([Buffer.from("<Error><Code>NoSuchVersion</Code></Error>")]),
	);
	await expect(browser.getObject?.(strict)).rejects.toBeInstanceOf(
		ObjectVersionMismatchError,
	);
});

it("keeps successful verified ranges as streams", async () => {
	const body = Readable.from([Buffer.from("abc")]);
	reply(206, body, {
		"content-length": "3",
		"content-range": "bytes 0-2/42",
		etag: selectors.etag,
		"x-amz-version-id": selectors.versionId,
	});
	const result = await browser.getObject?.(strict);
	expect(result).toBe(body);
	expect(body.readableDidRead).toBe(false);
	expect(await text(body)).toBe("abc");
});

it.each([
	source,
	{ ...source, expectSize: 42 },
	{ ...source, range: strict.range },
])("leaves ordinary S3 error decoding unchanged (%j)", async (input) => {
	reply(
		403,
		Readable.from([
			Buffer.from(
				"<Error><Code>AccessDenied</Code><Message>Fixture error</Message><Detail>",
			),
			Buffer.alloc(limit, 32),
			Buffer.from("</Detail></Error>"),
		]),
	);
	await expect(browser.getObject?.(input)).rejects.toMatchObject({
		name: "AccessDenied",
		message: "Fixture error",
		$metadata: { httpStatusCode: 403 },
	});
});
