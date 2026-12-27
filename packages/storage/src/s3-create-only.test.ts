import { createHash } from "node:crypto";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { S3ClientConfig } from "@aws-sdk/client-s3";
import { MAX_VOD_INPUT_PREPARATION_BYTES } from "@bitovp/core/vod-input-timeline";
import { afterEach, expect, it, vi } from "vitest";
import { createBrowserForCredential } from "./factory";
import { createS3Browser } from "./s3";
import {
	ObjectCreateConflictError,
	ObjectCreateSizeLimitError,
	ObjectVersionMismatchError,
	S3PublicationDestinationOccupiedError,
	UnsupportedBrowseError,
} from "./types";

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
const expectedBucketOwner = "123456789012";
const ownerJobId = "00000000-0000-4000-8000-000000000001";
const sha256 = createHash("sha256").update(fileContent).digest("hex");
const base64Sha256 = Buffer.from(sha256, "hex").toString("base64");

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
		publication?: {
			headStatus?: number;
			deleteMarker?: boolean;
			checksumType?: string;
			checksum?: string;
			metadataOwner?: string | null;
			missingMeta?: number;
			length?: number;
			publicPolicy?: boolean;
		};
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
			if (options.publication && req.method === "HEAD") {
				const {
					headStatus = 200,
					checksumType = "FULL_OBJECT",
					checksum = base64Sha256,
					metadataOwner = ownerJobId,
					missingMeta,
					length = fileContent.length,
				} = options.publication;
				res
					.writeHead(headStatus, {
						etag: '"fixture-created"',
						...(options.publication.deleteMarker
							? { "x-amz-delete-marker": "true" }
							: {}),
						"x-amz-version-id": options.versionId ?? "fixture-v1",
						...(metadataOwner === null
							? {}
							: { "x-amz-meta-bitovp-file-qc-job": metadataOwner }),
						...(missingMeta === undefined
							? {}
							: { "x-amz-missing-meta": String(missingMeta) }),
						"x-amz-checksum-type": checksumType,
						"x-amz-checksum-sha256": checksum,
						"content-length": String(length),
					})
					.end();
				return;
			}
			if (options.publication && req.method === "GET") {
				const query = new URL(request.url, "http://127.0.0.1").searchParams;
				const xml = query.has("versioning")
					? "<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>"
					: query.has("ownershipControls")
						? "<OwnershipControls><Rule><ObjectOwnership>BucketOwnerEnforced</ObjectOwnership></Rule></OwnershipControls>"
						: query.has("publicAccessBlock")
							? "<PublicAccessBlockConfiguration><BlockPublicAcls>true</BlockPublicAcls><IgnorePublicAcls>true</IgnorePublicAcls><BlockPublicPolicy>true</BlockPublicPolicy><RestrictPublicBuckets>true</RestrictPublicBuckets></PublicAccessBlockConfiguration>"
							: query.has("policyStatus")
								? `<PolicyStatus><IsPublic>${options.publication.publicPolicy ?? false}</IsPublic></PolicyStatus>`
								: null;
				if (xml)
					res.writeHead(200, { "content-type": "application/xml" }).end(xml);
				else if (
					query.get("versionId") === "fixture-v1" &&
					req.headers["if-match"] === '"fixture-created"'
				) {
					res
						.writeHead(200, {
							etag: '"fixture-created"',
							"x-amz-version-id": "fixture-v1",
							"content-length": fileContent.length,
						})
						.end(fileContent);
				} else res.writeHead(400).end();
				return;
			}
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
	const browser = createS3Browser({
		credentials,
		region: "us-east-1",
		requireNativeEndpoint: options.publication !== undefined,
	});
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

function publicationInput(bucket: string) {
	return {
		bucket,
		key: "approved/fixture.mp4",
		expectedBucketOwner,
		ownerJobId,
		sha256,
		byteCount: fileContent.length,
	};
}

it("creates one owner-bound MP4 and reads a full checksum for the exact stored version", async () => {
	const f = await fixture({ publication: {} });
	const {
		verifyS3PublicationBucket,
		createS3PublicationObject,
		readS3PublicationObject,
	} = f.browser;
	if (
		!verifyS3PublicationBucket ||
		!createS3PublicationObject ||
		!readS3PublicationObject
	)
		throw new Error("Native delivery operations unavailable");
	const input = publicationInput(f.input.bucket);
	await verifyS3PublicationBucket(input);
	const result = await createS3PublicationObject({
		...input,
		filePath: f.input.filePath,
	});
	expect(result.versionId).toBe("fixture-v1");
	await expect(
		readS3PublicationObject({ ...input, versionId: result.versionId }),
	).resolves.toEqual({
		versionId: "fixture-v1",
		etag: '"fixture-created"',
		size: fileContent.length,
		ownerJobId,
		sha256,
	});
	expect(f.requests.map(({ method }) => method)).toEqual([
		"GET",
		"GET",
		"GET",
		"GET",
		"PUT",
		"HEAD",
	]);
	expect(
		f.requests.every(
			({ headers }) =>
				headers["x-amz-expected-bucket-owner"] === expectedBucketOwner,
		),
	).toBe(true);
	const put = f.requests.find(({ method }) => method === "PUT");
	expect(put?.headers).toMatchObject({
		"if-none-match": "*",
		"content-type": "video/mp4",
		"x-amz-checksum-sha256": base64Sha256,
		"x-amz-meta-bitovp-file-qc-job": ownerJobId,
	});
	expect(put?.headers["x-amz-acl"]).toBeUndefined();
	expect(put?.body).toEqual(fileContent);
	const head = f.requests.at(-1);
	expect(head?.headers["x-amz-checksum-mode"]).toBe("ENABLED");
	expect(head?.url).toContain("versionId=fixture-v1");
});

it("refuses publication qualification when the bucket policy is public", async () => {
	const f = await fixture({ publication: { publicPolicy: true } });
	const verify = f.browser.verifyS3PublicationBucket;
	if (!verify) throw new Error("Native delivery operations unavailable");
	await expect(verify(publicationInput(f.input.bucket))).rejects.toBeInstanceOf(
		UnsupportedBrowseError,
	);
	expect(f.requests.map(({ method }) => method)).toEqual([
		"GET",
		"GET",
		"GET",
		"GET",
	]);
});

it("pins the expected stage owner, version, ETag, and byte count across HEAD and GET", async () => {
	const f = await fixture({ publication: {} });
	const { headS3PublicationSource, getS3PublicationSource } = f.browser;
	if (!headS3PublicationSource || !getS3PublicationSource)
		throw new Error("Native publication reads unavailable");
	const source = {
		bucket: f.input.bucket,
		key: "stage/fixture.mp4",
		expectedBucketOwner,
	};
	const { size, ...expectation } = await headS3PublicationSource(source);
	const read = await getS3PublicationSource({
		...source,
		expect: expectation,
		expectSize: size,
	});
	const chunks: Buffer[] = [];
	for await (const chunk of read) chunks.push(Buffer.from(chunk));
	expect(Buffer.concat(chunks)).toEqual(fileContent);
	expect(f.requests).toMatchObject([
		{
			method: "HEAD",
			headers: { "x-amz-expected-bucket-owner": expectedBucketOwner },
		},
		{
			method: "GET",
			headers: {
				"x-amz-expected-bucket-owner": expectedBucketOwner,
				"if-match": '"fixture-created"',
			},
		},
	]);
	expect(f.requests[1]?.url).toContain("versionId=fixture-v1");
});

it("identifies a staged publication beyond the supported write size from one HEAD", async () => {
	const f = await fixture({
		publication: { length: MAX_VOD_INPUT_PREPARATION_BYTES + 1 },
	});
	const head = f.browser.headS3PublicationSource;
	if (!head) throw new Error("Native publication source unavailable");
	await expect(
		head({
			bucket: f.input.bucket,
			key: "stage/oversized.mp4",
			expectedBucketOwner,
		}),
	).rejects.toBeInstanceOf(ObjectCreateSizeLimitError);
	expect(f.requests.map(({ method }) => method)).toEqual(["HEAD"]);
});

it.each([
	{ publication: { metadataOwner: "another-job" }, occupied: true },
	{ publication: { metadataOwner: null }, occupied: true },
	{ publication: { length: fileContent.length - 1 }, occupied: true },
	{
		publication: { checksum: Buffer.alloc(32, 42).toString("base64") },
		occupied: true,
	},
	{ publication: { checksumType: "COMPOSITE" }, occupied: false },
	{ publication: { checksum: "AA==" }, occupied: false },
	{ publication: { metadataOwner: null, missingMeta: 1 }, occupied: false },
])("classifies successful owner-pinned readback %j", async ({
	publication,
	occupied,
}) => {
	const f = await fixture({ publication });
	const read = f.browser.readS3PublicationObject;
	if (!read) throw new Error("Native delivery operations unavailable");
	const result = await read(publicationInput(f.input.bucket)).catch(
		(error: unknown) => error,
	);
	expect(result).toBeInstanceOf(ObjectVersionMismatchError);
	if (occupied) {
		expect(result).toBeInstanceOf(S3PublicationDestinationOccupiedError);
		expect(result).toMatchObject({
			bucket: f.input.bucket,
			observedVersionId: "fixture-v1",
		});
	} else {
		expect(result).not.toBeInstanceOf(S3PublicationDestinationOccupiedError);
	}
	expect(f.requests.map(({ method }) => method)).toEqual(["HEAD"]);
});

it("reports absence during recovery while leaving a named version mandatory", async () => {
	const f = await fixture({ publication: { headStatus: 404 } });
	const read = f.browser.readS3PublicationObject;
	if (!read) throw new Error("Native delivery operations unavailable");
	const input = publicationInput(f.input.bucket);
	await expect(read(input)).resolves.toBeNull();
	await expect(
		read({ ...input, versionId: "fixture-v1" }),
	).rejects.toMatchObject({
		$metadata: { httpStatusCode: 404 },
	});
});

it("keeps a current delete marker distinct from a never-written destination", async () => {
	const f = await fixture({
		publication: { headStatus: 404, deleteMarker: true },
	});
	const read = f.browser.readS3PublicationObject;
	if (!read) throw new Error("Native delivery operation unavailable");
	const result = await read(publicationInput(f.input.bucket)).catch(
		(error: unknown) => error,
	);
	expect(result).toBeInstanceOf(ObjectVersionMismatchError);
	expect(result).not.toBeInstanceOf(S3PublicationDestinationOccupiedError);
	expect(f.requests.map(({ method }) => method)).toEqual(["HEAD"]);
});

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

it.each([
	{ status: 412, code: "PreconditionFailed", definite: true },
	{ status: 409, code: "ConditionalRequestConflict", definite: true },
	{ status: 503, code: "ConditionalRequestConflict", definite: false },
])("classifies one native publication write response $status", async ({
	status,
	code,
	definite,
}) => {
	const f = await fixture({ response: { status, code }, publication: {} });
	const create = f.browser.createS3PublicationObject;
	if (!create) throw new Error("Native delivery operations unavailable");
	const result = await create({
		...publicationInput(f.input.bucket),
		filePath: f.input.filePath,
	}).catch((error: unknown) => error);
	expect(result).toBeInstanceOf(Error);
	if (definite) expect(result).toBeInstanceOf(ObjectCreateConflictError);
	else expect(result).not.toBeInstanceOf(ObjectCreateConflictError);
	expect(f.requests.map(({ method }) => method)).toEqual(["PUT"]);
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

it.each([
	"AWS_ENDPOINT_URL",
	"AWS_ENDPOINT_URL_S3",
])("blocks %s for Live AWS listing, identity checks and downloads", async (variable) => {
	const f = await fixture();
	vi.stubEnv("AWS_IGNORE_CONFIGURED_ENDPOINT_URLS", "false");
	vi.stubEnv(variable, f.endpoint);
	const reader = createBrowserForCredential(
		{
			provider: "AWS_S3",
			config: { region: "us-east-1" },
			secret: credentials,
		},
		{ requireCredentialEndpoint: true },
	);
	cleanup.push(async () => reader.dispose?.());
	await expect(
		reader.listObjects({ bucket: f.input.bucket, prefix: "live/" }),
	).rejects.toBeInstanceOf(UnsupportedBrowseError);
	await expect(reader.headObject?.(f.input)).rejects.toBeInstanceOf(
		UnsupportedBrowseError,
	);
	await expect(reader.getObject?.(f.input)).rejects.toBeInstanceOf(
		UnsupportedBrowseError,
	);
	expect(f.requests).toHaveLength(0);
});
it("keeps a credential-defined S3 endpoint usable for Live reads", async () => {
	const f = await fixture();
	const endpoint = new URL(f.endpoint);
	const reader = createBrowserForCredential(
		{
			provider: "GENERIC_S3",
			config: {
				host: endpoint.hostname,
				port: Number(endpoint.port),
				ssl: false,
			},
			secret: credentials,
		},
		{ requireCredentialEndpoint: true, endpointAllowlist: [endpoint.hostname] },
	);
	cleanup.push(async () => reader.dispose?.());
	await expect(reader.headObject?.(f.input)).resolves.toMatchObject({
		etag: '"fixture-created"',
	});
	expect(f.requests).toHaveLength(1);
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
