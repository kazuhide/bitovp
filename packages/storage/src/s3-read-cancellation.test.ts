import { createServer } from "node:http";
import { expect, it, vi } from "vitest";
import { createS3Browser } from "./s3";

const credentials = { accessKeyId: "fixture", secretAccessKey: "fixture" };
const loadCredentials = vi.hoisted(() =>
	vi.fn<() => Promise<typeof credentials>>(),
);

vi.mock("@aws-sdk/client-s3", async (importOriginal) => {
	const sdk = await importOriginal<typeof import("@aws-sdk/client-s3")>();
	return {
		...sdk,
		S3Client: class extends sdk.S3Client {
			constructor(config: import("@aws-sdk/client-s3").S3ClientConfig) {
				super({ ...config, credentials: loadCredentials });
			}
		},
	};
});

it.each([
	"listObjects",
	"headObject",
	"getObject",
] as const)("never connects when %s is canceled while the SDK is resolving credentials", async (method) => {
	let started!: () => void;
	let release!: () => void;
	const resolving = new Promise<void>((resolve) => {
		started = resolve;
	});
	const waitForCredentials = new Promise<void>((resolve) => {
		release = resolve;
	});
	loadCredentials.mockImplementation(async () => {
		started();
		await waitForCredentials;
		return credentials;
	});

	let connections = 0;
	const server = createServer((request, response) => {
		response
			.writeHead(200, { "content-length": 1 })
			.end(request.method === "GET" ? "x" : undefined);
	}).on("connection", () => {
		connections++;
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject).listen(0, "127.0.0.1", resolve);
	});
	const browser = createS3Browser({
		region: "us-east-1",
		endpoint: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
		credentials,
		readTimeoutMs: 1000,
	});
	const cancel = new AbortController();
	try {
		const input = {
			bucket: "fixture",
			key: "sample.mov",
			signal: cancel.signal,
		};
		const request = browser[method]?.(input);
		if (!request) throw new Error("Missing S3 read");
		const outcome = request.then(
			(value) => {
				if ("destroy" in value && typeof value.destroy === "function")
					value.destroy();
				return null;
			},
			(error: unknown) => error,
		);
		await resolving;
		cancel.abort();
		browser.dispose?.();
		release();
		const result = await outcome;
		expect(connections).toBe(0);
		expect(result).toMatchObject({ name: "AbortError" });
	} finally {
		release();
		browser.dispose?.();
		await new Promise<void>((resolve) => {
			server.close(() => resolve());
			server.closeAllConnections();
		});
	}
});
