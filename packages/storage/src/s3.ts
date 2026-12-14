import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { GetObjectCommandOutput } from "@aws-sdk/client-s3";
import {
	GetBucketCorsCommand,
	GetBucketOwnershipControlsCommand,
	GetBucketPolicyStatusCommand,
	GetBucketVersioningCommand,
	GetObjectAclCommand,
	GetObjectCommand,
	GetPublicAccessBlockCommand,
	HeadObjectCommand,
	ListBucketsCommand,
	ListObjectsV2Command,
	PutObjectCommand,
	S3Client,
	type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { MAX_VOD_INPUT_PREPARATION_BYTES } from "@bitovp/core/vod-input-timeline";
import { TransferSizeLimitError } from "./digest";
import { addS3HostnameCheck, type S3HostnameCheck } from "./s3-endpoint";
import {
	type BucketCorsRule,
	clampLimit,
	type GetObjectInput,
	InvalidObjectRangeResponseError,
	type ListObjectsInput,
	type ListObjectsResult,
	ObjectCreateConflictError,
	ObjectCreateSizeLimitError,
	type ObjectIdentity,
	type ObjectStorageBrowser,
	type ObjectVersion,
	ObjectVersionMismatchError,
	type PutObjectInput,
	type S3PublicationBucket,
	S3PublicationDestinationOccupiedError,
	type S3PublicationObject,
	type S3PublicationSource,
	UnsupportedBrowseError,
	VersionExpectationUnsupportedError,
} from "./types";

/**
 * S3 signals a failed `If-Match` as 412. The SDK surfaces it as
 * `PreconditionFailed`; some S3-compatible endpoints (C10: Linode, OCI, MinIO,
 * Ceph) return the status without that name, so the status is checked too.
 *
 * `NoSuchVersion` / `InvalidArgument` on a `VersionId` read is the SAME
 * condition from the caller's side — the named version is not retrievable — so
 * it maps here rather than escaping as a generic failure that reads as
 * retryable.
 */
function isPreconditionFailure(err: unknown): boolean {
	const e = err as {
		name?: unknown;
		Code?: unknown;
		$metadata?: { httpStatusCode?: unknown };
	};
	const name = String(e?.name ?? e?.Code ?? "");
	// `NoSuchVersion` belongs here and `InvalidArgument` does NOT, and the
	// difference is what the operator is told. A recorded version that has been
	// permanently deleted is the same condition as a failed If-Match from the
	// caller's side — the named bytes are not retrievable — so it is a mismatch.
	// `InvalidArgument` is S3's GENERIC 400 for a malformed parameter (a bad
	// Range, an unsupported argument, a dozen other things); mapping it here
	// would tell an operator "the object's bytes were replaced" whenever an
	// unrelated request defect happened to occur under an expectation. That is
	// the same misleading-error failure `VersionExpectationUnsupportedError`
	// exists to prevent, and it was committed two functions away in this file.
	if (name === "PreconditionFailed" || name === "NoSuchVersion") {
		return true;
	}
	return e?.$metadata?.httpStatusCode === 412;
}

export type S3BrowserOptions = {
	credentials: { accessKeyId: string; secretAccessKey: string };
	region: string;
	/** Full https endpoint for S3-compatible services; omit for AWS. */
	endpoint?: string;
	/** Refuse custom endpoint settings on reads as well as create-only writes. */
	requireNativeEndpoint?: boolean;
	/** Path-style is required by OCI compat and safest for custom endpoints. */
	forcePathStyle?: boolean;
	hostnameCheck?: S3HostnameCheck | undefined;
	/** Opt-in bounded reads use one attempt with SDK request timeouts. */
	readTimeoutMs?: number;
	/** Use standard SigV4 for S3 Express directory buckets. */
	disableS3ExpressSessionAuth?: true;
	/** GCS XML returns whole-object checksums even for a partial GET. */
	rangeChecksumsAreWholeObject?: boolean;
};

function requireNativeS3Endpoint(client: S3Client) {
	const resolveEndpoint = client.config.endpointProvider;
	client.config.endpointProvider = (parameters, context) => {
		// The SDK includes environment and shared-config endpoint overrides.
		if (parameters.Endpoint !== undefined)
			throw new UnsupportedBrowseError(
				"Operation requires a native S3 endpoint",
			);
		return resolveEndpoint(parameters, context);
	};
}

function s3ObjectVersion(response: {
	ETag?: string;
	VersionId?: string;
}): ObjectVersion {
	const { ETag, VersionId } = response;
	return {
		// Keep the ETag exactly as sent by S3, including quotes.
		...(ETag ? { etag: ETag } : {}),
		// S3 uses "null" where no immutable version selector is available.
		...(VersionId && VersionId !== "null" ? { versionId: VersionId } : {}),
	};
}

const MAX_S3_RANGE_ERROR_BYTES = 64 * 1024;

function limitS3RangeErrorBody(
	command: GetObjectCommand,
	signal?: AbortSignal,
) {
	// The downstream handler returns the raw HTTP response. Smithy collects
	// error bodies for XML decoding, whereas successful GETs stay streaming.
	command.middlewareStack.addRelativeTo(
		(next: ReturnType<typeof command.resolveMiddleware>) =>
			async (args: Parameters<typeof next>[0]) => {
				const result = await next(args);
				const response = result.response as {
					statusCode: number;
					headers: Record<string, string>;
					body?: unknown;
				};
				const { body } = response;
				if (response.statusCode < 300 || body == null) return result;
				if (!(body instanceof Readable))
					throw new Error("S3 returned an unsupported error response body");
				if (response.statusCode === 412) {
					// Keep the status that proves If-Match failed, without needing XML.
					body.destroy();
					response.body = undefined;
					return result;
				}
				if (
					Number(response.headers["content-length"]) > MAX_S3_RANGE_ERROR_BYTES
				) {
					body.destroy();
					throw new TransferSizeLimitError(MAX_S3_RANGE_ERROR_BYTES);
				}
				const chunks: Buffer[] = [];
				let bytes = 0;
				await pipeline(
					body,
					new Writable({
						write(chunk: Buffer, _encoding, done) {
							bytes += chunk.byteLength;
							if (bytes > MAX_S3_RANGE_ERROR_BYTES)
								return done(
									new TransferSizeLimitError(MAX_S3_RANGE_ERROR_BYTES),
								);
							chunks.push(chunk);
							done();
						},
					}),
					{ signal },
				);
				response.body = Buffer.concat(chunks, bytes);
				return result;
			},
		{
			name: "limitS3RangeErrorBody",
			relation: "after",
			toMiddleware: "deserializerMiddleware",
		},
	);
}

const publicationOwnerMetadata = "bitovp-file-qc-job";

function s3PublicationBucket(input: S3PublicationBucket) {
	if (
		!/^\d{12}$/u.test(input.expectedBucketOwner) ||
		!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u.test(input.bucket) ||
		/(?:--op-s3|--x-s3|-s3alias|\.mrap)$/u.test(input.bucket)
	) {
		throw new RangeError(
			"File QC publication requires a named S3 bucket and owner",
		);
	}
	input.signal?.throwIfAborted();
	return {
		Bucket: input.bucket,
		ExpectedBucketOwner: input.expectedBucketOwner,
	};
}

function requireS3PublicationKey(key: string) {
	if (
		!/\.mp4$/iu.test(key) ||
		Buffer.byteLength(key) > 1024 ||
		key.includes("\0")
	)
		throw new RangeError("Invalid S3 File QC publication key");
}

function s3PublicationChecksum(input: S3PublicationObject) {
	requireS3PublicationKey(input.key);
	if (
		!/^[a-f0-9]{64}$/u.test(input.sha256) ||
		!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(input.ownerJobId) ||
		!Number.isSafeInteger(input.byteCount) ||
		input.byteCount < 1 ||
		input.byteCount > MAX_VOD_INPUT_PREPARATION_BYTES
	) {
		throw new RangeError("Invalid S3 File QC publication receipt");
	}
	return Buffer.from(input.sha256, "hex").toString("base64");
}

export function createS3Browser(
	options: S3BrowserOptions,
): ObjectStorageBrowser {
	const configuration = {
		region: options.region,
		credentials: options.credentials,
		...(options.disableS3ExpressSessionAuth
			? { disableS3ExpressSessionAuth: true }
			: {}),
		...(options.readTimeoutMs === undefined
			? {}
			: {
					maxAttempts: 1,
					requestHandler: {
						requestTimeout: options.readTimeoutMs,
						connectionTimeout: options.readTimeoutMs,
						socketTimeout: options.readTimeoutMs,
						throwOnRequestTimeout: true,
					},
				}),
		...(options.endpoint
			? {
					endpoint: options.endpoint,
					forcePathStyle: options.forcePathStyle ?? true,
				}
			: {}),
	} satisfies S3ClientConfig;
	const client = new S3Client(configuration);
	if (options.requireNativeEndpoint) requireNativeS3Endpoint(client);
	addS3HostnameCheck(client, options.hostnameCheck);
	const ownedUploads = new Set<S3Client>();
	const stripEndpointMarker = (target: S3Client) =>
		target.middlewareStack.add(
			(next) => async (args) => {
				const request = args.request as { query?: Record<string, unknown> };
				if (request.query && "x-id" in request.query)
					delete request.query["x-id"];
				return next(args);
			},
			{ step: "build", name: "stripXIdForS3Compatible" },
		);

	if (options.endpoint) {
		/**
		 * Drop the SDK's own `?x-id=<Operation>` marker on S3-COMPATIBLE
		 * endpoints. aws-sdk-js adds it so a request is identifiable; it means
		 * nothing to the service, but it IS part of the canonical query string,
		 * and these stores reject the SERVICE-LEVEL request that carries it.
		 *
		 * Measured 2026-08-19 against the real credentials, one variable
		 * isolated: same client, same keys, same endpoint, same region, with
		 * and without this middleware —
		 *
		 *   Akamai (Linode) ListBuckets: SignatureDoesNotMatch → OK, 3 buckets
		 *   GCS HMAC        ListBuckets: InvalidArgument       → OK, 69 buckets
		 *
		 * and the AWS CLI plus s3cmd list the same buckets with the same keys,
		 * which is what proved the defect ours rather than the vendors'. Both
		 * providers had a hard-coded "this store cannot enumerate buckets"
		 * refusal built on the misreading; both are gone.
		 *
		 * WHAT IS NOT ESTABLISHED, deliberately spelled out because writing an
		 * unmeasured mechanism as fact is the exact error this fix retracts:
		 * the SDK sends `x-id` on `GetObject` and `PutObject` too (verified),
		 * and both stores accept those — GetObject returned 276 MB from Akamai
		 * and 614 bytes from GCS WITH the parameter present. So it is not a
		 * blanket "these stores mis-canonicalise x-id"; only the bare-endpoint
		 * request is refused. Why the two differ is unknown.
		 *
		 * The strip is applied to every operation anyway, because the parameter
		 * is meaningless and a per-operation rule would be a guess about a
		 * mechanism we have not established. Removing it from GetObject is
		 * measured safe on both stores (same bytes returned either way).
		 *
		 * It must run at `build`, BEFORE signing: stripping later would leave a
		 * signature covering a parameter no longer on the wire — the same
		 * mismatch by the opposite route.
		 *
		 * AWS itself is left alone (no `endpoint` ⇒ no middleware): `x-id` is
		 * AWS's own marker and S3 handles it correctly.
		 */
		stripEndpointMarker(client);
	}

	async function upload(
		input: PutObjectInput,
		createOnly: boolean,
		publication?: S3PublicationObject,
	) {
		input.signal?.throwIfAborted();
		if (
			createOnly &&
			(input.bucket.startsWith("arn:") || input.bucket.endsWith("--op-s3"))
		)
			throw new UnsupportedBrowseError(
				"Create-only upload requires an S3 bucket name",
			);
		const file = await stat(input.filePath);
		input.signal?.throwIfAborted();
		if (createOnly && !file.isFile())
			throw new RangeError("Create-only upload requires a regular file");
		if (createOnly && file.size > MAX_VOD_INPUT_PREPARATION_BYTES)
			throw new ObjectCreateSizeLimitError();
		if (publication && file.size !== publication.byteCount)
			throw new Error("The staged file length changed before publication");
		const publicationFields = publication
			? {
					...s3PublicationBucket(publication),
					ChecksumAlgorithm: "SHA256" as const,
					ChecksumSHA256: s3PublicationChecksum(publication),
					Metadata: { [publicationOwnerMetadata]: publication.ownerJobId },
				}
			: undefined;

		const timeoutMs = input.timeoutMs;
		if (
			timeoutMs !== undefined &&
			(!Number.isSafeInteger(timeoutMs) ||
				timeoutMs < 1 ||
				timeoutMs > 4 * 3600_000)
		)
			throw new RangeError("Invalid upload timeout");

		const uploadClient =
			createOnly || timeoutMs !== undefined
				? new S3Client({
						...configuration,
						maxAttempts: 1,
						...(timeoutMs === undefined
							? {}
							: {
									requestHandler: {
										requestTimeout: timeoutMs,
										connectionTimeout: Math.min(
											options.readTimeoutMs ?? 15_000,
											timeoutMs,
										),
										socketTimeout: Math.min(60_000, timeoutMs),
										throwOnRequestTimeout: true,
									},
								}),
					})
				: client;
		if (uploadClient !== client) {
			ownedUploads.add(uploadClient);
			addS3HostnameCheck(uploadClient, options.hostnameCheck);
			if (options.endpoint) stripEndpointMarker(uploadClient);
		}
		const body = createReadStream(input.filePath);
		const canceled = () => body.destroy();
		input.signal?.addEventListener("abort", canceled, { once: true });
		try {
			input.signal?.throwIfAborted();
			const command = new PutObjectCommand({
				Bucket: input.bucket,
				Key: input.key,
				Body: body,
				ContentLength: file.size,
				...(input.contentType ? { ContentType: input.contentType } : {}),
				...(createOnly ? { IfNoneMatch: "*" } : {}),
				...publicationFields,
			});
			if (
				uploadClient !== client &&
				(createOnly || options.requireNativeEndpoint)
			)
				requireNativeS3Endpoint(uploadClient);
			return await uploadClient.send(command, { abortSignal: input.signal });
		} catch (error) {
			const failure = error as {
				name?: string;
				Code?: string;
				$metadata?: { httpStatusCode?: number };
			};
			const code = failure?.Code ?? failure?.name;
			const status = failure?.$metadata?.httpStatusCode;
			if (
				createOnly &&
				(status === 412 ||
					(code === "ConditionalRequestConflict" &&
						(!publication || status === 409)) ||
					(!publication && code === "PreconditionFailed"))
			)
				throw new ObjectCreateConflictError(error);
			throw error;
		} finally {
			input.signal?.removeEventListener("abort", canceled);
			body.destroy();
			if (uploadClient !== client) {
				ownedUploads.delete(uploadClient);
				uploadClient.destroy();
			}
		}
	}

	async function readObject(
		input: GetObjectInput,
		publication?: S3PublicationBucket,
	): Promise<NodeJS.ReadableStream> {
		const signal = publication?.signal ?? input.signal;
		signal?.throwIfAborted();
		if (input.range && input.expectSize !== undefined) {
			const { start, end = input.expectSize - 1 } = input.range;
			if (
				!Number.isSafeInteger(input.expectSize) ||
				!Number.isSafeInteger(start) ||
				!Number.isSafeInteger(end) ||
				start < 0 ||
				end < start ||
				end >= input.expectSize
			) {
				throw new RangeError("Byte range is outside the expected object");
			}
		}
		let res: GetObjectCommandOutput;
		try {
			const command = new GetObjectCommand({
				Bucket: input.bucket,
				Key: input.key,
				...(publication && s3PublicationBucket(publication)),
				// Exact-version read (audit CRITICAL-2). VersionId selects the
				// version; If-Match refuses a substitute. Both are sent when both
				// were recorded — on a versioned bucket VersionId alone is
				// sufficient, but If-Match also covers the unversioned case, and
				// an object that has both must satisfy both.
				...(input.expect?.versionId
					? { VersionId: input.expect.versionId }
					: {}),
				...(input.expect?.etag ? { IfMatch: input.expect.etag } : {}),
				// HTTP Range: "bytes=start-end" (inclusive), "bytes=start-"
				// for an open-ended tail read.
				...(input.range
					? {
							Range: `bytes=${input.range.start}-${input.range.end ?? ""}`,
						}
					: {}),
			});
			if (input.range && input.expectSize !== undefined)
				limitS3RangeErrorBody(command, signal);
			if (input.range && options.rangeChecksumsAreWholeObject) {
				// GCS range checksums describe the complete object, so validating
				// the returned slice against them always fails. The SDK enables
				// ChecksumMode by default; omit it after that input middleware and
				// before serialization. Full reads retain checksum validation.
				// https://docs.cloud.google.com/storage/docs/xml-api/get-object-download
				command.middlewareStack.addRelativeTo(
					(next: ReturnType<typeof command.resolveMiddleware>) =>
						async (args: Parameters<typeof next>[0]) => {
							delete args.input.ChecksumMode;
							return next(args);
						},
					{
						name: "omitWholeObjectChecksumForGcsRange",
						relation: "after",
						toMiddleware: "flexibleChecksumsInputMiddleware",
					},
				);
			}
			res = await client.send(
				command,
				signal ? { abortSignal: signal } : undefined,
			);
		} catch (err) {
			if (input.expect && isPreconditionFailure(err)) {
				throw new ObjectVersionMismatchError(
					input.bucket,
					input.key,
					input.expect,
					err,
				);
			}
			throw err;
		}
		const body = res.Body as { pipe?: unknown } | undefined;
		// In Node the SDK yields a Readable; web/Blob bodies would mean a
		// non-Node runtime, which the feeder never runs in.
		if (!body || typeof body.pipe !== "function") {
			throw new Error("S3 GetObject returned no readable body stream");
		}
		const expected = input.expect;
		if (input.expectSize !== undefined) {
			const observed = s3ObjectVersion(res);
			const range = input.range;
			const end = range?.end ?? input.expectSize - 1;
			const responseLength = range ? end - range.start + 1 : input.expectSize;
			const expectedContentRange = range
				? `bytes ${range.start}-${end}/${input.expectSize}`
				: undefined;
			const missingIdentity =
				res.ContentLength === undefined ||
				(range !== undefined && res.ContentRange === undefined) ||
				(expected?.etag !== undefined && !observed.etag) ||
				(expected?.versionId !== undefined && !observed.versionId);
			const invalidResponse =
				res.ContentLength !== responseLength ||
				res.ContentRange !== expectedContentRange ||
				(res.$metadata?.httpStatusCode !== undefined &&
					res.$metadata.httpStatusCode !== (range ? 206 : 200));
			const mismatchedVersion =
				(expected?.etag !== undefined && observed.etag !== expected.etag) ||
				(expected?.versionId !== undefined &&
					observed.versionId !== expected.versionId);
			if (missingIdentity || invalidResponse || mismatchedVersion) {
				// A compatible endpoint can return 200 while ignoring If-Match or
				// VersionId. Validate the response identity before reading any bytes.
				(body as unknown as { destroy?: () => void }).destroy?.();
				if (missingIdentity)
					throw new VersionExpectationUnsupportedError(
						input.bucket,
						input.key,
						expected ?? {},
						"the GET response omitted the required identity metadata",
					);
				if (range && !mismatchedVersion)
					throw new InvalidObjectRangeResponseError();
				throw new ObjectVersionMismatchError(
					input.bucket,
					input.key,
					expected ?? {},
				);
			}
		}
		// Range support is OPTIONAL in HTTP, and GENERIC_S3 points at whatever
		// endpoint the customer configured (C10: Akamai/Linode, OCI, MinIO,
		// Ceph, …). A server that does not implement it answers 200 with the
		// WHOLE object instead of 206 with a slice, and `Content-Range` is the
		// only thing in the response that tells them apart. Callers ask for a
		// range to bound what they read; handing them the whole object would
		// turn a bounded preview into an unbounded download.
		if (input.range && !res.ContentRange) {
			(body as unknown as { destroy?: () => void }).destroy?.();
			throw new Error(
				`storage endpoint ignored the byte-range request for ${input.key} ` +
					"(no Content-Range in the response), so the reply is the whole " +
					"object rather than the requested slice",
			);
		}
		return body as unknown as NodeJS.ReadableStream;
	}

	const publicationOperations = {
		async verifyS3PublicationBucket(input: S3PublicationBucket) {
			const bucket = s3PublicationBucket(input);
			const request = { abortSignal: input.signal };
			const [version, ownership, access, policy] = await Promise.all([
				client.send(new GetBucketVersioningCommand(bucket), request),
				client.send(new GetBucketOwnershipControlsCommand(bucket), request),
				client.send(new GetPublicAccessBlockCommand(bucket), request),
				client
					.send(new GetBucketPolicyStatusCommand(bucket), request)
					.catch((error: unknown) => {
						if ((error as { name?: string })?.name === "NoSuchBucketPolicy")
							return { PolicyStatus: { IsPublic: false } };
						throw error;
					}),
			]);
			const rules = ownership.OwnershipControls?.Rules;
			const publicAccess = access.PublicAccessBlockConfiguration;
			if (
				version.Status !== "Enabled" ||
				rules?.length !== 1 ||
				rules[0]?.ObjectOwnership !== "BucketOwnerEnforced" ||
				publicAccess?.BlockPublicAcls !== true ||
				publicAccess.IgnorePublicAcls !== true ||
				publicAccess.BlockPublicPolicy !== true ||
				publicAccess.RestrictPublicBuckets !== true ||
				policy.PolicyStatus?.IsPublic !== false
			) {
				throw new UnsupportedBrowseError(
					"The S3 delivery bucket is not qualified",
				);
			}
		},
		async headS3PublicationSource(input: S3PublicationSource) {
			requireS3PublicationKey(input.key);
			const head = await client.send(
				new HeadObjectCommand({
					...s3PublicationBucket(input),
					Key: input.key,
				}),
				{ abortSignal: input.signal },
			);
			const { versionId, etag } = s3ObjectVersion(head);
			const size = head.ContentLength;
			if (
				head.DeleteMarker ||
				!versionId ||
				!etag ||
				size === undefined ||
				!Number.isSafeInteger(size) ||
				size < 1
			) {
				throw new VersionExpectationUnsupportedError(
					input.bucket,
					input.key,
					{},
					"the staging object has no verifiable version, ETag, or length",
				);
			}
			if (size > MAX_VOD_INPUT_PREPARATION_BYTES)
				throw new ObjectCreateSizeLimitError();
			return { versionId, etag, size };
		},
		getS3PublicationSource(
			input: S3PublicationSource & {
				expect: { versionId: string; etag: string };
				expectSize: number;
			},
		) {
			requireS3PublicationKey(input.key);
			const { expect, expectSize } = input;
			if (
				!expect.etag.trim() ||
				!expect.versionId.trim() ||
				expect.versionId === "null" ||
				!Number.isSafeInteger(expectSize) ||
				expectSize < 1 ||
				expectSize > MAX_VOD_INPUT_PREPARATION_BYTES
			) {
				throw new VersionExpectationUnsupportedError(
					input.bucket,
					input.key,
					expect,
					"the staging read is missing the pinned version, ETag, or length",
				);
			}
			return readObject(
				{ bucket: input.bucket, key: input.key, expect, expectSize },
				input,
			);
		},
		async createS3PublicationObject(
			input: S3PublicationObject &
				Pick<PutObjectInput, "filePath" | "timeoutMs">,
		) {
			return s3ObjectVersion(
				await upload({ ...input, contentType: "video/mp4" }, true, input),
			);
		},
		async readS3PublicationObject(
			input: S3PublicationObject & { versionId?: string },
		) {
			const { key, versionId, signal, sha256, ownerJobId, byteCount } = input;
			const bucket = s3PublicationBucket(input);
			const checksum = s3PublicationChecksum(input);
			if (
				versionId !== undefined &&
				(!versionId.trim() || versionId === "null")
			)
				throw new RangeError("Invalid S3 publication object version");
			const head = await client
				.send(
					new HeadObjectCommand({
						...bucket,
						Key: key,
						VersionId: versionId,
						ChecksumMode: "ENABLED",
					}),
					{ abortSignal: signal },
				)
				.catch((error: unknown) => {
					signal?.throwIfAborted();
					const failure = error as {
						name?: string;
						$metadata?: { httpStatusCode?: number };
						$response?: { headers?: Record<string, string> };
					};
					if (
						versionId === undefined &&
						failure?.$metadata?.httpStatusCode === 404 &&
						(failure.name === "NotFound" || failure.name === "NoSuchKey")
					) {
						// A current delete marker can hide an accepted older version.
						if (failure.$response?.headers?.["x-amz-delete-marker"] === "true")
							throw new ObjectVersionMismatchError(input.bucket, key, {});
						return null;
					}
					throw error;
				});
			if (!head) return null;
			signal?.throwIfAborted();
			const observed = s3ObjectVersion(head);
			if (
				!observed.etag ||
				!observed.versionId ||
				(versionId !== undefined && versionId !== observed.versionId) ||
				head.DeleteMarker
			) {
				throw new ObjectVersionMismatchError(input.bucket, key, { versionId });
			}
			const owner = head.Metadata?.[publicationOwnerMetadata];
			const differingOwner =
				owner !== ownerJobId && (owner !== undefined || !head.MissingMeta);
			const differingLength =
				head.ContentLength !== undefined &&
				Number.isSafeInteger(head.ContentLength) &&
				head.ContentLength >= 0 &&
				head.ContentLength !== byteCount;
			const differingChecksum =
				head.ChecksumType === "FULL_OBJECT" &&
				/^[A-Za-z0-9+/]{43}=$/u.test(head.ChecksumSHA256 ?? "") &&
				head.ChecksumSHA256 !== checksum;
			if (
				versionId === undefined &&
				(differingOwner || differingLength || differingChecksum)
			) {
				throw new S3PublicationDestinationOccupiedError(
					input.bucket,
					key,
					observed.versionId,
				);
			}
			if (
				owner !== ownerJobId ||
				head.ContentLength !== byteCount ||
				head.ChecksumType !== "FULL_OBJECT" ||
				head.ChecksumSHA256 !== checksum
			) {
				throw new ObjectVersionMismatchError(input.bucket, key, { versionId });
			}
			return {
				versionId: observed.versionId,
				etag: observed.etag,
				ownerJobId,
				sha256,
				size: byteCount,
			};
		},
	} satisfies Pick<
		ObjectStorageBrowser,
		| "verifyS3PublicationBucket"
		| "headS3PublicationSource"
		| "getS3PublicationSource"
		| "createS3PublicationObject"
		| "readS3PublicationObject"
	>;

	return {
		async listBuckets(): Promise<string[]> {
			// Unpaginated: AWS pages ListBuckets past 10k buckets — far beyond
			// media-account scale; revisit if anyone hits it.
			const res = await client.send(new ListBucketsCommand({}));
			return (res.Buckets ?? [])
				.map((bucket) => bucket.Name ?? "")
				.filter((name) => name.length > 0);
		},

		async listObjects(input: ListObjectsInput): Promise<ListObjectsResult> {
			input.signal?.throwIfAborted();
			const res = await client.send(
				new ListObjectsV2Command({
					Bucket: input.bucket,
					Prefix: input.prefix,
					// Recursive ⇒ no delimiter, so deeply-nested keys land in Contents
					// instead of collapsing into CommonPrefixes.
					Delimiter: input.recursive ? undefined : "/",
					MaxKeys: clampLimit(input.limit),
					ContinuationToken: input.cursor,
				}),
				input.signal ? { abortSignal: input.signal } : undefined,
			);
			return {
				prefixes: (res.CommonPrefixes ?? [])
					.map((p) => p.Prefix ?? "")
					.filter((p) => p.length > 0),
				objects: (res.Contents ?? [])
					// Only a directory prefix is a marker; an exact file-prefix
					// match is a real object needed by bounded metadata lookups.
					.filter(
						(obj) =>
							obj.Key && !(obj.Key === input.prefix && obj.Key.endsWith("/")),
					)
					.map((obj) => ({
						key: obj.Key ?? "",
						size: obj.Size ?? 0,
						lastModified: obj.LastModified?.toISOString(),
						...(input.includeEtag && obj.ETag ? { etag: obj.ETag } : {}),
					})),
				nextCursor: res.IsTruncated ? res.NextContinuationToken : undefined,
			};
		},

		async readObjectAcl({ bucket, key, signal }) {
			signal?.throwIfAborted();
			const { Owner, Grants } = await client.send(
				new GetObjectAclCommand({ Bucket: bucket, Key: key }),
				signal ? { abortSignal: signal } : undefined,
			);
			if (!Grants?.length) return "UNKNOWN";
			if (
				Grants.some(
					({ Grantee, Permission }) =>
						Grantee?.Type === "Group" &&
						Grantee.URI === "http://acs.amazonaws.com/groups/global/AllUsers" &&
						(Permission === "READ" || Permission === "FULL_CONTROL"),
				)
			)
				return "PUBLIC_READ";
			if (
				!Owner?.ID ||
				Grants.some(({ Grantee, Permission }) => !Permission || !Grantee?.Type)
			)
				return "UNKNOWN";
			return Grants.every(
				({ Grantee, Permission }) =>
					Grantee?.Type === "CanonicalUser" &&
					Grantee.ID === Owner.ID &&
					!Grantee.URI &&
					!Grantee.EmailAddress &&
					Permission === "FULL_CONTROL",
			)
				? "OWNER_ONLY"
				: "OTHER_GRANTS";
		},

		async headObject(input: {
			bucket: string;
			key: string;
			signal?: AbortSignal;
		}): Promise<ObjectIdentity> {
			input.signal?.throwIfAborted();
			const res = await client.send(
				new HeadObjectCommand({ Bucket: input.bucket, Key: input.key }),
				input.signal ? { abortSignal: input.signal } : undefined,
			);
			return {
				...s3ObjectVersion(res),
				size: res.ContentLength ?? 0,
				...(res.LastModified
					? { lastModified: res.LastModified.toISOString() }
					: {}),
			};
		},

		getObject: readObject,

		async putObject(input): Promise<void> {
			await upload(input, false);
		},
		...(options.endpoint === undefined && {
			async putObjectIfAbsent(input: PutObjectInput) {
				return s3ObjectVersion(await upload(input, true));
			},
		}),
		...(options.endpoint === undefined &&
			options.requireNativeEndpoint &&
			publicationOperations),
		async getBucketCors(bucket: string): Promise<BucketCorsRule[] | null> {
			try {
				const res = await client.send(
					new GetBucketCorsCommand({ Bucket: bucket }),
				);
				return (res.CORSRules ?? []).map((rule) => ({
					allowedOrigins: rule.AllowedOrigins ?? [],
					allowedMethods: rule.AllowedMethods ?? [],
					allowedHeaders: rule.AllowedHeaders ?? [],
					exposeHeaders: rule.ExposeHeaders ?? [],
				}));
			} catch (err) {
				// A bucket with no CORS configuration is not an error condition —
				// it is the single most common cause of "public but unplayable",
				// and the caller needs to tell it apart from a permission failure
				// (which stays an exception).
				if (
					(err as { name?: string }).name === "NoSuchCORSConfiguration" ||
					(err as { Code?: string }).Code === "NoSuchCORSConfiguration"
				) {
					return null;
				}
				throw err;
			}
		},

		dispose(): void {
			for (const upload of ownedUploads) upload.destroy();
			ownedUploads.clear();
			client.destroy();
		},
	};
}
