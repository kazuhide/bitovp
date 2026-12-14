import { Readable } from "node:stream";
import {
	GetBucketOwnershipControlsCommand,
	GetBucketPolicyStatusCommand,
	GetBucketVersioningCommand,
	GetObjectCommand,
	GetPublicAccessBlockCommand,
	PutObjectCommand,
} from "@aws-sdk/client-s3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPackageStore, packageStoreSchema } from "./package-store";

const sdk = vi.hoisted(() => ({
	awsInit: vi.fn(),
	send: vi.fn(),
	googleInit: vi.fn(),
	bucket: vi.fn(),
	azureInit: vi.fn(),
	container: vi.fn(),
	awsConfig: { endpointProvider: (_params: unknown) => ({}) },
}));
vi.mock("@aws-sdk/client-s3", async (original) => ({
	...(await original<typeof import("@aws-sdk/client-s3")>()),
	S3Client: class {
		config = { endpointProvider: (_params: unknown) => ({}) };
		send = sdk.send;
		constructor(options: unknown) {
			sdk.awsInit(options);
			sdk.awsConfig = this.config;
		}
	},
}));
vi.mock("@google-cloud/storage", () => ({
	Storage: class {
		apiEndpoint = "https://storage.googleapis.com";
		baseUrl = "https://storage.googleapis.com/storage/v1";
		bucket = sdk.bucket;
		constructor(options: unknown) {
			sdk.googleInit(options);
		}
	},
}));
vi.mock("@azure/identity", () => ({ DefaultAzureCredential: class {} }));
vi.mock("@azure/storage-blob", () => ({
	BlobServiceClient: class {
		accountName = "testaccount";
		getContainerClient = sdk.container;
		constructor(endpoint: string) {
			sdk.azureInit(endpoint);
		}
	},
}));

const s3 = {
	provider: "s3",
	bucket: "package-delivery",
	region: "eu-west-1",
	expectedBucketOwner: "123456789012",
} as const;
const gcs = {
	provider: "gcs",
	bucket: "package-delivery",
	expectedProjectNumber: "123456789012",
} as const;
const azure = {
	provider: "azure",
	account: "testaccount",
	container: "delivery",
} as const;
const prefix = "bitovp-packages/cb261b94-23ca-4515-9eb2-c80746dfe12e/";
const key = `${prefix}v11-0.m4s`;
const type = "video/iso.segment";
const bytes = Buffer.from("verified segment");
const stream = () => Readable.from([bytes.subarray(0, 4), bytes.subarray(4)]);
const rejected = "Could not create and verify the package object";

beforeEach(() => {
	vi.resetAllMocks();
	for (const name of [
		"AWS_ENDPOINT_URL",
		"AWS_ENDPOINT_URL_S3",
		"STORAGE_EMULATOR_HOST",
	])
		vi.stubEnv(name, undefined);
});
afterEach(() => {
	vi.unstubAllEnvs();
});

it("only permits native storage identifiers, without endpoints or credentials", () => {
	for (const config of [s3, gcs, azure]) {
		expect(packageStoreSchema.parse(config)).toEqual(config);
		expect(
			packageStoreSchema.safeParse({
				...config,
				endpoint: "https://other.invalid",
			}).success,
		).toBe(false);
		expect(
			packageStoreSchema.safeParse({ ...config, secret: "fixture" }).success,
		).toBe(false);
	}
	for (const config of [
		{ ...s3, bucket: "directory--x-s3" },
		{ ...s3, bucket: "127.0.0.1" },
		{ ...s3, region: "region.invalid" },
		{ ...s3, expectedBucketOwner: "" },
		{ ...gcs, bucket: "gs://bucket" },
		{ ...gcs, expectedProjectNumber: 123 },
		{ ...azure, account: "sample.net" },
		{ ...azure, container: "../other" },
		{ ...azure, container: "$web" },
	])
		expect(packageStoreSchema.safeParse(config).success).toBe(false);
});

it("rejects endpoint overrides from the environment and AWS shared profiles", async () => {
	const store = await createPackageStore(s3);
	expect(() =>
		sdk.awsConfig.endpointProvider({ Endpoint: "https://custom.invalid" }),
	).toThrow();
	vi.stubEnv("AWS_ENDPOINT_URL_S3", "https://custom.invalid");
	vi.stubEnv("STORAGE_EMULATOR_HOST", "https://custom.invalid");
	await expect(createPackageStore(s3)).rejects.toThrow();
	await expect(createPackageStore(gcs)).rejects.toThrow();
	expect(sdk.send).not.toHaveBeenCalled();
	await expect(store.create("other/key", bytes, type)).rejects.toThrow();
});

it("rejects out-of-package keys, unsupported artifacts, bad MIME types and invalid byte counts before SDK calls", async () => {
	const store = await createPackageStore(s3);
	for (const name of [
		"../v1-0.m4s",
		"v0-1.m4s/suffix",
		"v12-1.m4s",
		"v0-1.m4s?x=1",
		"v0%2F1.m4s",
		"manifest.mpd",
	]) {
		await expect(store.create(prefix + name, bytes, type)).rejects.toThrow(
			"Invalid package object",
		);
	}
	for (const value of [
		Buffer.alloc(0),
		Buffer.allocUnsafe(64 * 1024 * 1024 + 1),
	]) {
		await expect(store.create(key, value, type)).rejects.toThrow(
			"Invalid package object",
		);
	}
	expect(sdk.send).not.toHaveBeenCalled();
});

function awsFixture() {
	const block = {
		BlockPublicAcls: true,
		IgnorePublicAcls: true,
		BlockPublicPolicy: true,
		RestrictPublicBuckets: true,
	};
	const put = vi.fn(async () => ({ ETag: '"abc"', VersionId: "v1" }));
	const get = vi.fn(async () => ({
		ETag: '"abc"',
		VersionId: "v1",
		ContentType: type,
		ContentLength: bytes.length,
		Body: stream(),
	}));
	const policy = { IsPublic: false };
	sdk.send.mockImplementation(async (command) => {
		if (command instanceof GetPublicAccessBlockCommand)
			return { PublicAccessBlockConfiguration: block };
		if (command instanceof GetBucketVersioningCommand)
			return { Status: "Enabled" };
		if (command instanceof GetBucketOwnershipControlsCommand)
			return {
				OwnershipControls: {
					Rules: [{ ObjectOwnership: "BucketOwnerEnforced" }],
				},
			};
		if (command instanceof GetBucketPolicyStatusCommand)
			return { PolicyStatus: policy };
		if (command instanceof PutObjectCommand) return put();
		if (command instanceof GetObjectCommand) return get();
		throw new Error("Unexpected SDK request");
	});
	return { block, put, get, policy };
}

it("sends expected owner on every S3 request, conditionally creates and verifies the current version", async () => {
	awsFixture();
	const store = await createPackageStore(s3);
	const mutable = Buffer.from(bytes);
	const job = store.create(key, mutable, type);
	mutable.fill(0);
	await job;
	expect(sdk.awsInit).toHaveBeenCalledWith(
		expect.objectContaining({
			region: s3.region,
			followRegionRedirects: false,
			maxAttempts: 1,
		}),
	);
	expect(sdk.send).toHaveBeenCalledTimes(6);
	for (const [command] of sdk.send.mock.calls) {
		expect(command.input).toMatchObject({
			ExpectedBucketOwner: s3.expectedBucketOwner,
			Bucket: s3.bucket,
		});
		if (command instanceof PutObjectCommand)
			expect(command.input).toMatchObject({
				Key: key,
				IfNoneMatch: "*",
				ContentLength: bytes.length,
				Body: bytes,
				ContentType: type,
			});
		if (command instanceof GetObjectCommand)
			expect(command.input).toMatchObject({ Key: key, IfMatch: '"abc"' });
	}
});

it("blocks public S3 destinations and does not adopt an occupied key or disclose SDK diagnostics", async () => {
	const { block, put, get, policy } = awsFixture();
	const store = await createPackageStore(s3);
	block.RestrictPublicBuckets = false;
	await expect(store.create(key, bytes, type)).rejects.toThrow(rejected);
	block.RestrictPublicBuckets = true;
	policy.IsPublic = true;
	await expect(store.create(key, bytes, type)).rejects.toThrow(rejected);
	expect(put).not.toHaveBeenCalled();
	policy.IsPublic = false;
	put.mockRejectedValueOnce(new Error("412 provider diagnostics"));
	await expect(store.create(key, bytes, type)).rejects.toEqual(
		new Error(rejected),
	);
	expect(put).toHaveBeenCalledOnce();
	expect(get).not.toHaveBeenCalled();
});

it("rejects a replacement S3 version even with identical bytes and ETag", async () => {
	const { get } = awsFixture();
	get.mockResolvedValueOnce({
		ETag: '"abc"',
		VersionId: "v2",
		ContentType: type,
		ContentLength: bytes.length,
		Body: stream(),
	});
	await expect(
		(await createPackageStore(s3)).create(key, bytes, type),
	).rejects.toThrow(rejected);
});

function googleFixture() {
	const generation = "90071992547409930";
	const meta = {
		name: gcs.bucket,
		projectNumber: gcs.expectedProjectNumber,
		iamConfiguration: {
			publicAccessPrevention: "enforced",
			uniformBucketLevelAccess: { enabled: true },
		},
	};
	const live = { generation, contentType: type, size: String(bytes.length) };
	const file = {
		save: vi.fn(async () => {}),
		createReadStream: vi.fn(stream),
		metadata: { generation },
		getMetadata: vi.fn(async () => [live]),
	};
	sdk.bucket.mockReturnValue({
		getMetadata: async () => [meta],
		file: vi.fn(() => file),
	});
	return { meta, live, file };
}

it("requires GCS project ownership, enforced public access prevention and uniform access for each write", async () => {
	const { meta, file } = googleFixture();
	const store = await createPackageStore(gcs);
	meta.iamConfiguration.publicAccessPrevention = "inherited";
	await expect(store.create(key, bytes, type)).rejects.toThrow(rejected);
	meta.iamConfiguration.publicAccessPrevention = "enforced";
	meta.iamConfiguration.uniformBucketLevelAccess.enabled = false;
	await expect(store.create(key, bytes, type)).rejects.toThrow(rejected);
	meta.iamConfiguration.uniformBucketLevelAccess.enabled = true;
	await expect(
		(
			await createPackageStore({ ...gcs, expectedProjectNumber: "1234" })
		).create(key, bytes, type),
	).rejects.toThrow(rejected);
	expect(file.save).not.toHaveBeenCalled();
});

it("uses generation match zero without auto-delete, verifies live generation as text and stops on conflicts", async () => {
	const { file, live } = googleFixture();
	const store = await createPackageStore(gcs);
	await store.create(key, bytes, type);
	expect(file.save).toHaveBeenCalledWith(bytes, {
		contentType: type,
		resumable: false,
		timeout: expect.any(Number),
		validation: false,
		preconditionOpts: { ifGenerationMatch: 0 },
	});
	expect(file.createReadStream).toHaveBeenCalledWith({
		decompress: false,
		validation: "crc32c",
	});
	live.generation = "90071992547409931";
	await expect(store.create(key, bytes, type)).rejects.toThrow(rejected);
	file.save.mockRejectedValueOnce(new Error("412"));
	await expect(store.create(key, bytes, type)).rejects.toThrow(rejected);
	expect(file.createReadStream).toHaveBeenCalledTimes(2);
});

function azureFixture() {
	const properties = {
		etag: "container",
		blobPublicAccess: undefined as string | undefined,
	};
	const upload = vi.fn(async () => ({ etag: '"abc"' }));
	const read = (body: Readable) => ({
		etag: '"abc"',
		contentType: type,
		contentLength: bytes.length,
		readableStreamBody: body,
	});
	const download = vi.fn(async () => read(stream()));
	const container = {
		url: "https://testaccount.blob.core.windows.net/delivery",
		getProperties: async () => properties,
		getBlockBlobClient: vi.fn(() => ({ upload, download })),
	};
	sdk.container.mockReturnValue(container);
	return { properties, container, upload, download, read };
}

it("pins the Azure account and container and verifies the new ETag with a conditional live read", async () => {
	const { container, upload, download } = azureFixture();
	const store = await createPackageStore(azure);
	await store.create(key, bytes, type);
	expect(sdk.azureInit).toHaveBeenCalledWith(
		"https://testaccount.blob.core.windows.net",
	);
	expect(container.getBlockBlobClient).toHaveBeenCalledWith(key);
	expect(upload).toHaveBeenCalledWith(
		bytes,
		bytes.length,
		expect.objectContaining({
			conditions: { ifNoneMatch: "*" },
			blobHTTPHeaders: { blobContentType: type },
		}),
	);
	expect(download).toHaveBeenCalledWith(
		0,
		undefined,
		expect.objectContaining({ conditions: { ifMatch: '"abc"' } }),
	);
	upload.mockRejectedValueOnce(new Error("412"));
	await expect(store.create(key, bytes, type)).rejects.toThrow(rejected);
	expect(download).toHaveBeenCalledOnce();
});

it("rejects public containers and unexpected Azure URLs before creating blobs", async () => {
	const { properties, container, upload } = azureFixture();
	const store = await createPackageStore(azure);
	properties.blobPublicAccess = "blob";
	await expect(store.create(key, bytes, type)).rejects.toThrow(rejected);
	container.url = "https://other.invalid";
	await expect(createPackageStore(azure)).rejects.toThrow();
	expect(upload).not.toHaveBeenCalled();
});

it("fails closed on truncated, extended or changed body bytes despite matching metadata", async () => {
	const { download, read } = azureFixture();
	const store = await createPackageStore(azure);
	for (const altered of [
		bytes.subarray(1),
		Buffer.concat([bytes, Buffer.from("x")]),
		Buffer.alloc(bytes.length),
	]) {
		download.mockResolvedValueOnce(read(Readable.from([altered])));
		await expect(store.create(key, bytes, type)).rejects.toThrow(rejected);
	}
});
