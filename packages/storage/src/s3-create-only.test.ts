import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { S3ClientConfig } from "@aws-sdk/client-s3";
import { MAX_VOD_INPUT_PREPARATION_BYTES } from "@bitovp/core/vod-input-timeline";
import { afterEach, expect, it, vi } from "vitest";
import { createS3Browser } from "./s3";
import { ObjectCreateConflictError, UnsupportedBrowseError } from "./types";

const transport = vi.hoisted(() => ({ port: 0 }));

vi.mock("@aws-sdk/client-s3", async (importOriginal) => {
	const sdk = await importOriginal<typeof import("@aws-sdk/client-s3")>();
	return {
		...sdk,
		S3Client: class extends sdk.S3Client {
			constructor(config: S3ClientConfig) {
				super(config);
				// Route the actual SDK request to loopback after endpoint resolution.
				this.middlewareStack.add(
					(next) => async (args) => {
						if (!transport.port)
							throw new Error("Fixture server is unavailable");
						const request = args.request as {
							protocol: string;
							hostname: string;
							port?: number;
						};
						request.protocol = "http:";
						request.hostname = "127.0.0.1";
						request.port = transport.port;
						return next(args);
					},
					{ step: "finalizeRequest", priority: "low", name: "loopbackFixture" },
				);
			}
		},
	};
});

const cleanup: (() => Promise<void>)[] = [];
const credentials = { accessKeyId: "fixture", secretAccessKey: "fixture" };
const fileContent = Buffer.from("prepared fixture media");

afterEach(async () => {
	try {
		for (const dispose of cleanup.splice(0).reverse()) await dispose();
	} finally {
		transport.port = 0;
		vi.unstubAllEnvs();
	}
});

type RequestEvidence = {
	method: string | undefined;
	url: string;
	headers: IncomingHttpHeaders;
	body: Buffer;
};

async function fixture(
	options: {
		response?: { status: number; code: string };
		versionId?: string;
		holdResponse?: boolean;
	} = {},
) {
	const root = await mkdtemp(join(tmpdir(), "bitovp-s3-create-"));
	cleanup.push(() => rm(root, { force: true, recursive: true }));
	const filePath = join(root, "source.mov");
	await writeFile(filePath, fileContent);
	const requests: RequestEvidence[] = [];
	const created = new Set<string>();
	let arrived!: () => void;
	const requested = new Promise<void>((resolve) => {
		arrived = resolve;
	});
	let ended!: () => void;
	const closed = new Promise<void>((resolve) => {
		ended = resolve;
	});
	const server = createServer((req, res) => {
		const request = {
			method: req.method,
			url: req.url ?? "",
			headers: req.headers,
			body: Buffer.alloc(0),
		};
		requests.push(request);
		res.once("close", ended);
		arrived();
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			request.body = Buffer.concat(chunks);
			if (options.holdResponse) return;
			const conflict =
				req.headers["if-none-match"] === "*" && created.has(request.url);
			const error =
				options.response ??
				(conflict ? { status: 412, code: "PreconditionFailed" } : null);
			if (error) {
				res.writeHead(error.status, { "content-type": "application/xml" });
				res.end(
					`<Error><Code>${error.code}</Code><Message>fixture</Message></Error>`,
				);
				return;
			}
			created.add(request.url);
			res.writeHead(200, {
				etag: '"fixture-created"',
				"x-amz-version-id": options.versionId ?? "fixture-v1",
				"content-length": "0",
			});
			res.end();
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanup.push(
		() =>
			new Promise<void>((resolve, reject) => {
				server.closeAllConnections();
				server.close((error) => (error ? reject(error) : resolve()));
			}),
	);
	const address = server.address();
	if (!address || typeof address === "string")
		throw new Error("Expected loopback address");
	transport.port = address.port;
	const browser = createS3Browser({ credentials, region: "us-east-1" });
	cleanup.push(async () => browser.dispose?.());
	if (!browser.putObjectIfAbsent)
		throw new Error("AWS create-only upload unavailable");
	return {
		browser,
		create: browser.putObjectIfAbsent,
		endpoint: `http://127.0.0.1:${address.port}`,
		input: {
			bucket: "fixture-bucket",
			key: "prepared.mov",
			filePath,
			contentType: "video/quicktime",
		},
		requests,
		requested,
		closed,
	};
}

it("signs a single PUT with If-None-Match and allows only one concurrent creator", async () => {
	const f = await fixture();
	const results = await Promise.allSettled([
		f.create(f.input),
		f.create(f.input),
	]);
	expect(results.filter((result) => result.status === "fulfilled")).toEqual([
		{
			status: "fulfilled",
			value: { etag: '"fixture-created"', versionId: "fixture-v1" },
		},
	]);
	const failure = results.find((result) => result.status === "rejected");
	expect(failure?.reason).toBeInstanceOf(ObjectCreateConflictError);
	expect(f.requests).toHaveLength(2);
	for (const req of f.requests) {
		expect(req.method).toBe("PUT");
		expect(req.headers["if-none-match"]).toBe("*");
		expect(req.headers.authorization).toMatch(
			/SignedHeaders=[^,]*if-none-match/,
		);
		expect(req.headers["content-type"]).toBe("video/quicktime");
		const length =
			req.headers["x-amz-decoded-content-length"] ??
			req.headers["content-length"];
		expect(Number(length)).toBe(fileContent.length);
		expect(req.body.includes(fileContent)).toBe(true);
	}
});

it.each([
	{ status: 409, code: "ConditionalRequestConflict" },
	{ status: 503, code: "SlowDown" },
])("sends one conditional attempt on $status without falling back", async (response) => {
	const f = await fixture({ response });
	const attempt = expect(f.create(f.input));
	if (response.status === 409) {
		await attempt.rejects.toBeInstanceOf(ObjectCreateConflictError);
	} else {
		await attempt.rejects.toMatchObject({ name: "SlowDown" });
	}
	expect(f.requests).toHaveLength(1);
	expect(f.requests[0]?.headers["if-none-match"]).toBe("*");
});

it("withholds create-only capability for configurable S3-compatible endpoints", async () => {
	const f = await fixture();
	const compatible = createS3Browser({
		credentials,
		region: "us-east-1",
		endpoint: f.endpoint,
	});
	cleanup.push(async () => compatible.dispose?.());
	expect(compatible.putObjectIfAbsent).toBeUndefined();
	await expect(compatible.putObject?.(f.input)).resolves.toBeUndefined();
	expect(f.requests).toHaveLength(1);
	expect(f.requests[0]?.headers["if-none-match"]).toBeUndefined();
});

it("rejects resolved endpoint overrides before sending the request", async () => {
	const f = await fixture();
	vi.stubEnv("AWS_IGNORE_CONFIGURED_ENDPOINT_URLS", "false");
	vi.stubEnv("AWS_ENDPOINT_URL_S3", f.endpoint);
	await expect(f.create(f.input)).rejects.toBeInstanceOf(
		UnsupportedBrowseError,
	);
	expect(f.requests).toHaveLength(0);
});

it("rejects S3 on Outposts aliases before sending the request", async () => {
	const f = await fixture();
	await expect(
		f.create({ ...f.input, bucket: "fixture--op-s3" }),
	).rejects.toBeInstanceOf(UnsupportedBrowseError);
	expect(f.requests).toHaveLength(0);
});

it("rejects files above the existing single-PUT limit before sending the request", async () => {
	const f = await fixture();
	await truncate(f.input.filePath, MAX_VOD_INPUT_PREPARATION_BYTES + 1);
	await expect(f.create(f.input)).rejects.toMatchObject({
		name: "ObjectCreateSizeLimitError",
	});
	expect(f.requests).toHaveLength(0);
});

it("treats the S3 null version marker consistently for create and readback", async () => {
	const f = await fixture({ versionId: "null" });
	const { filePath: _, contentType: __, ...address } = f.input;
	await expect(f.create(f.input)).resolves.toEqual({
		etag: '"fixture-created"',
	});
	await expect(f.browser.headObject?.(address)).resolves.toEqual({
		etag: '"fixture-created"',
		size: 0,
	});
	expect(f.requests.map(({ method }) => method)).toEqual(["PUT", "HEAD"]);
});

it("rejects SDK endpoint overrides before a native-only recovery read", async () => {
	const f = await fixture();
	vi.stubEnv("AWS_IGNORE_CONFIGURED_ENDPOINT_URLS", "false");
	vi.stubEnv("AWS_ENDPOINT_URL_S3", f.endpoint);
	const reader = createS3Browser({
		credentials,
		region: "us-east-1",
		requireNativeEndpoint: true,
	});
	cleanup.push(async () => reader.dispose?.());
	await expect(reader.headObject?.(f.input)).rejects.toBeInstanceOf(
		UnsupportedBrowseError,
	);
	await expect(reader.getObject?.(f.input)).rejects.toBeInstanceOf(
		UnsupportedBrowseError,
	);
	expect(f.requests).toHaveLength(0);
});

it("preserves cancellation and closes the conditional upload connection", async () => {
	const f = await fixture({ holdResponse: true });
	const controller = new AbortController();
	const upload = f.create({
		...f.input,
		signal: controller.signal,
		timeoutMs: 1000,
	});
	const rejected = expect(upload).rejects.toThrow();
	await f.requested;
	controller.abort();
	await rejected;
	await f.closed;
	await expect(
		f.create({ ...f.input, signal: controller.signal }),
	).rejects.toThrow();
	expect(f.requests).toHaveLength(1);
});

it("preserves the upload-specific deadline for conditional writes", async () => {
	const f = await fixture({ holdResponse: true });
	await expect(f.create({ ...f.input, timeoutMs: 250 })).rejects.toThrow();
	await f.closed;
	expect(f.requests).toHaveLength(1);
	expect(f.requests[0]?.headers["if-none-match"]).toBe("*");
});
