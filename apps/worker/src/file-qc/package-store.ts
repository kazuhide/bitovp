import { createHash } from "node:crypto";
import { addAbortSignal, Readable } from "node:stream";
import {
	GetBucketOwnershipControlsCommand,
	GetBucketPolicyStatusCommand,
	GetBucketVersioningCommand,
	GetObjectCommand,
	GetPublicAccessBlockCommand,
	PutObjectCommand,
	S3Client,
} from "@aws-sdk/client-s3";
import { DefaultAzureCredential } from "@azure/identity";
import { BlobServiceClient } from "@azure/storage-blob";
import { Storage } from "@google-cloud/storage";
import { z } from "zod";

const bucketName = z
	.string()
	.min(3)
	.max(63)
	.regex(/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/)
	.refine(
		(value) => !value.includes("..") && !/^\d+\.\d+\.\d+\.\d+$/.test(value),
	);

export const packageStoreSchema = z.discriminatedUnion("provider", [
	z.strictObject({
		provider: z.literal("s3"),
		bucket: bucketName.refine(
			(value) => !/(?:--op-s3|--x-s3|-s3alias|\.mrap|--table-s3)$/.test(value),
		),
		region: z
			.string()
			.max(40)
			.regex(/^[a-z]{2}(?:-[a-z]+){1,3}-[1-9]\d?$/),
		expectedBucketOwner: z.string().regex(/^\d{12}$/),
	}),
	z.strictObject({
		provider: z.literal("gcs"),
		bucket: bucketName,
		expectedProjectNumber: z.string().regex(/^[1-9]\d{0,19}$/),
	}),
	z.strictObject({
		provider: z.literal("azure"),
		account: z.string().regex(/^[a-z0-9]{3,24}$/),
		container: z
			.string()
			.regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/)
			.refine((value) => !value.includes("--")),
	}),
]);

type Config = z.infer<typeof packageStoreSchema>;
export type PackageStore = {
	create(key: string, bytes: Buffer, contentType: string): Promise<void>;
};

const MAX_OBJECT = 64 * 1024 * 1024;
const TIMEOUT_MS = 120_000;
const mediaTypes = new Map([
	["mp4", "video/mp4"],
	["m4s", "video/iso.segment"],
	["m3u8", "application/vnd.apple.mpegurl"],
	["mpd", "application/dash+xml"],
]);
const packageFile =
	/^(?:master\.m3u8|manifest\.mpd|v(?:[0-9]|1[01])(?:\.m3u8|-init\.mp4|-\d{1,10}\.m4s))$/;

function validateInput(key: string, bytes: Buffer, contentType: string) {
	const [root, id, file, ...rest] = key.split("/");
	if (
		root !== "bitovp-packages" ||
		!z.uuid().safeParse(id).success ||
		!file ||
		rest.length ||
		!packageFile.test(file) ||
		mediaTypes.get(file.slice(file.lastIndexOf(".") + 1)) !== contentType ||
		!Buffer.isBuffer(bytes) ||
		bytes.length < 1 ||
		bytes.length > MAX_OBJECT
	)
		throw new Error("Invalid package object");
}

function requireStorage(condition: unknown): asserts condition {
	if (!condition) throw new Error("Package storage verification failed");
}

// Read the current object at its delivery key. A historical version can still
// match after another actor has changed what the manifest resolves to.
async function compareBytes(
	body: unknown,
	expected: Buffer,
	signal: AbortSignal,
) {
	requireStorage(body instanceof Readable);
	addAbortSignal(signal, body);
	let offset = 0;
	for await (const chunk of body) {
		requireStorage(
			Buffer.isBuffer(chunk) &&
				offset + chunk.length <= expected.length &&
				chunk.equals(expected.subarray(offset, offset + chunk.length)),
		);
		offset += chunk.length;
	}
	requireStorage(offset === expected.length);
}

type Write = (
	key: string,
	bytes: Buffer,
	contentType: string,
	signal: AbortSignal,
) => Promise<void>;

function s3(config: Extract<Config, { provider: "s3" }>): Write {
	requireStorage(
		!process.env.AWS_ENDPOINT_URL && !process.env.AWS_ENDPOINT_URL_S3,
	);
	const client = new S3Client({
		region: config.region,
		forcePathStyle: true,
		followRegionRedirects: false,
		useAccelerateEndpoint: false,
		disableS3ExpressSessionAuth: true,
		maxAttempts: 1,
		requestHandler: {
			connectionTimeout: 10_000,
			requestTimeout: TIMEOUT_MS,
			socketTimeout: TIMEOUT_MS,
		},
	});
	const resolve = client.config.endpointProvider;
	client.config.endpointProvider = (params, context) => {
		// Includes overrides from shared AWS profiles as well as the environment.
		requireStorage(params.Endpoint === undefined);
		return resolve(params, context);
	};
	const bucket = {
		Bucket: config.bucket,
		ExpectedBucketOwner: config.expectedBucketOwner,
	};
	return async (key, bytes, contentType, abortSignal) => {
		const request = { abortSignal };
		const [version, ownership, access, policy] = await Promise.all([
			client.send(new GetBucketVersioningCommand(bucket), request),
			client.send(new GetBucketOwnershipControlsCommand(bucket), request),
			client.send(new GetPublicAccessBlockCommand(bucket), request),
			client
				.send(new GetBucketPolicyStatusCommand(bucket), request)
				.catch((error: unknown) => {
					if ((error as { name?: unknown })?.name === "NoSuchBucketPolicy")
						return { PolicyStatus: { IsPublic: false } };
					throw error;
				}),
		]);
		const rules = ownership.OwnershipControls?.Rules;
		const block = access.PublicAccessBlockConfiguration;
		requireStorage(
			version.Status === "Enabled" &&
				rules?.length === 1 &&
				rules[0]?.ObjectOwnership === "BucketOwnerEnforced" &&
				block?.BlockPublicAcls === true &&
				block.IgnorePublicAcls === true &&
				block.BlockPublicPolicy === true &&
				block.RestrictPublicBuckets === true &&
				policy.PolicyStatus?.IsPublic === false,
		);
		const address = { ...bucket, Key: key };
		const created = await client.send(
			new PutObjectCommand({
				...address,
				IfNoneMatch: "*",
				Body: bytes,
				ContentLength: bytes.length,
				ChecksumSHA256: createHash("sha256").update(bytes).digest("base64"),
				ContentType: contentType,
			}),
			request,
		);
		requireStorage(
			created.ETag && created.VersionId && created.VersionId !== "null",
		);
		const read = await client.send(
			new GetObjectCommand({ ...address, IfMatch: created.ETag }),
			request,
		);
		try {
			requireStorage(
				read.ETag === created.ETag &&
					read.VersionId === created.VersionId &&
					read.ContentType === contentType &&
					read.ContentLength === bytes.length &&
					!read.ContentRange,
			);
			await compareBytes(read.Body, bytes, abortSignal);
		} finally {
			if (read.Body instanceof Readable) read.Body.destroy();
		}
	};
}

function gcs(config: Extract<Config, { provider: "gcs" }>): Write {
	// The SDK uses STORAGE_EMULATOR_HOST for the base URL even with apiEndpoint set.
	requireStorage(process.env.STORAGE_EMULATOR_HOST === undefined);
	const endpoint = "https://storage.googleapis.com";
	const storage = new Storage({
		apiEndpoint: endpoint,
		universeDomain: "googleapis.com",
		timeout: TIMEOUT_MS,
		retryOptions: { autoRetry: false },
	});
	requireStorage(
		storage.apiEndpoint === endpoint &&
			storage.baseUrl === `${endpoint}/storage/v1`,
	);
	const bucket = storage.bucket(config.bucket);
	return async (key, bytes, contentType, signal) => {
		const [meta] = await bucket.getMetadata();
		requireStorage(
			meta.name === config.bucket &&
				String(meta.projectNumber) === config.expectedProjectNumber &&
				meta.iamConfiguration?.publicAccessPrevention === "enforced" &&
				meta.iamConfiguration.uniformBucketLevelAccess?.enabled === true,
		);
		const file = bucket.file(key);
		signal.throwIfAborted();
		// The Node SDK's upload checksum mismatch handler issues DELETE. Disable
		// it for this create-only principal. Verify the full body independently.
		await file.save(bytes, {
			contentType,
			resumable: false,
			validation: false,
			timeout: TIMEOUT_MS,
			preconditionOpts: { ifGenerationMatch: 0 },
		});
		const generation = file.metadata.generation;
		requireStorage(
			typeof generation === "string" && /^[1-9]\d*$/.test(generation),
		);
		signal.throwIfAborted();
		await compareBytes(
			file.createReadStream({ validation: "crc32c", decompress: false }),
			bytes,
			signal,
		);
		// Avoid the SDK's numeric conversion of generation strings. Confirm that
		// the live generation, size and media type still match after readback.
		const [current] = await file.getMetadata();
		requireStorage(
			current.generation === generation &&
				current.contentType === contentType &&
				String(current.size) === String(bytes.length),
		);
	};
}

function azure(config: Extract<Config, { provider: "azure" }>): Write {
	const endpoint = `https://${config.account}.blob.core.windows.net`;
	const client = new BlobServiceClient(endpoint, new DefaultAzureCredential(), {
		retryOptions: { maxTries: 1 },
	});
	const container = client.getContainerClient(config.container);
	requireStorage(
		client.accountName === config.account &&
			container.url === `${endpoint}/${config.container}`,
	);
	return async (key, bytes, contentType, abortSignal) => {
		const info = await container.getProperties({ abortSignal });
		requireStorage(info.etag && info.blobPublicAccess === undefined);
		const blob = container.getBlockBlobClient(key);
		const created = await blob.upload(bytes, bytes.length, {
			abortSignal,
			conditions: { ifNoneMatch: "*" },
			blobHTTPHeaders: { blobContentType: contentType },
		});
		requireStorage(created.etag);
		const read = await blob.download(0, undefined, {
			abortSignal,
			conditions: { ifMatch: created.etag },
			maxRetryRequests: 0,
		});
		try {
			requireStorage(
				read.etag === created.etag &&
					read.versionId === created.versionId &&
					read.contentLength === bytes.length &&
					read.contentType === contentType &&
					!read.contentRange,
			);
			await compareBytes(read.readableStreamBody, bytes, abortSignal);
		} finally {
			if (read.readableStreamBody instanceof Readable)
				read.readableStreamBody.destroy();
		}
	};
}

export async function createPackageStore(
	config: Config,
): Promise<PackageStore> {
	const target = packageStoreSchema.parse(config);
	const write =
		target.provider === "s3"
			? s3(target)
			: target.provider === "gcs"
				? gcs(target)
				: azure(target);
	return {
		async create(key, bytes, contentType) {
			validateInput(key, bytes, contentType);
			const signal = AbortSignal.timeout(TIMEOUT_MS);
			try {
				// Own the bytes across all asynchronous SDK calls.
				await write(key, Buffer.from(bytes), contentType, signal);
				signal.throwIfAborted();
			} catch {
				// Provider diagnostics can include request URLs or authorization material.
				throw new Error("Could not create and verify the package object");
			}
		},
	};
}
