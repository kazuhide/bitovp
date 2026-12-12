import { type Readable, Writable } from "node:stream";
import { MAX_VOD_INPUT_PREPARATION_BYTES } from "@bitovp/core/vod-input-timeline";
import {
	FileQcInvalidRequest,
	type FileQcSourceIdentity,
	parseFileQcSourceIdentity,
} from "@bitovp/db";
import {
	assertCompleteTransfer,
	type BrowserCredential,
	createBrowserForCredential,
	describeStorageError,
	fileQcStorageNamespace,
	ObjectCreateConflictError,
	ObjectCreateSizeLimitError,
	type ObjectIdentity,
	type ObjectVersion,
	ObjectVersionMismatchError,
	pipeWithDigest,
	TransferSizeLimitError,
	UnsupportedBrowseError,
	VersionExpectationUnsupportedError,
} from "@bitovp/storage";
import { abortableVodOperation } from "../vod-input-preview/range-bridge";
import { FileQcMediaError } from "./media-job";

type ObjectLocation = { namespaceId: string; bucket: string; key: string };

function sameLocation(left: ObjectLocation, right: ObjectLocation) {
	return (
		left.namespaceId === right.namespaceId &&
		left.bucket === right.bucket &&
		left.key === right.key
	);
}

function sameSelectors(expected: ObjectVersion, observed: ObjectVersion) {
	return (
		(expected.etag === undefined || expected.etag === observed.etag) &&
		(expected.versionId === undefined ||
			expected.versionId === observed.versionId) &&
		(expected.generation === undefined ||
			expected.generation === observed.generation)
	);
}

type RemediationDestinationOptions = {
	source: ObjectLocation;
	destination: ObjectLocation;
	credential: BrowserCredential;
	expectedSha256: string;
	signal: AbortSignal;
	verifyLease: () => Promise<void>;
	endpointAllowlist?: readonly string[];
	createBrowser?: typeof createBrowserForCredential;
};

type LocalOutput = { localPath: string; expectedBytes: number };

export function saveRemediationOutput(
	options: RemediationDestinationOptions & LocalOutput,
) {
	return readRemediationOutput(options, options);
}

/** Adopt an output already created for the committed digest without any write. */
export function recoverRemediationOutput(
	options: RemediationDestinationOptions,
) {
	return readRemediationOutput(options);
}

function readRemediationOutput(
	options: RemediationDestinationOptions,
	upload: LocalOutput,
): Promise<FileQcSourceIdentity>;
function readRemediationOutput(
	options: RemediationDestinationOptions,
): Promise<FileQcSourceIdentity | null>;
async function readRemediationOutput(
	options: RemediationDestinationOptions,
	upload?: LocalOutput,
): Promise<FileQcSourceIdentity | null> {
	const { source, destination, credential, signal } = options;
	if (
		credential.provider !== "AWS_S3" ||
		sameLocation(source, destination) ||
		fileQcStorageNamespace(credential) !== destination.namespaceId
	) {
		throw new FileQcMediaError("REMEDIATION_DESTINATION_UNVERIFIED");
	}
	signal.throwIfAborted();
	const browser = (options.createBrowser ?? createBrowserForCredential)(
		credential,
		{
			endpointAllowlist: options.endpointAllowlist,
			readTimeoutMs: 30_000,
			requireNativeS3: true,
			disableS3ExpressSessionAuth: true,
		},
	);
	const address = { bucket: destination.bucket, key: destination.key };
	try {
		if (
			!browser.putObjectIfAbsent ||
			!browser.headObject ||
			!browser.getObject
		) {
			throw new FileQcMediaError("REMEDIATION_CREATE_ONLY_UNAVAILABLE");
		}

		await options.verifyLease();
		signal.throwIfAborted();
		let uploaded: ObjectVersion | null = null;
		if (upload) {
			try {
				uploaded = await browser.putObjectIfAbsent({
					...address,
					filePath: upload.localPath,
					signal,
					timeoutMs: 3_600_000,
				});
			} catch (error) {
				// A preexisting destination is accepted only after exact readback.
				signal.throwIfAborted();
				if (error instanceof UnsupportedBrowseError) {
					throw new FileQcMediaError("REMEDIATION_CREATE_ONLY_UNAVAILABLE");
				}
				if (error instanceof ObjectCreateSizeLimitError) {
					throw new FileQcMediaError("REMEDIATION_OUTPUT_TOO_LARGE");
				}
				if (!(error instanceof ObjectCreateConflictError)) {
					throw new FileQcMediaError("REMEDIATION_UPLOAD_UNCONFIRMED", true);
				}
			}
		}

		signal.throwIfAborted();
		let head: ObjectIdentity;
		try {
			head = await abortableVodOperation(
				browser.headObject({ ...address, signal }),
				signal,
			);
		} catch (error) {
			signal.throwIfAborted();
			const { code, status } = describeStorageError(error);
			if (
				!upload &&
				status === 404 &&
				(code === "NotFound" || code === "NoSuchKey")
			)
				return null;
			throw error;
		}
		const { size, etag, versionId, generation } = head;
		const identity = parseFileQcSourceIdentity({
			size,
			etag,
			versionId,
			generation,
		});
		if (
			identity.size > MAX_VOD_INPUT_PREPARATION_BYTES ||
			(upload && identity.size !== upload.expectedBytes) ||
			(uploaded && !sameSelectors(uploaded, identity))
		) {
			throw new FileQcMediaError("REMEDIATION_READBACK_VERSION_CHANGED");
		}
		const { size: verifiedSize, ...version } = identity;
		signal.throwIfAborted();
		const stream = await abortableVodOperation(
			browser.getObject({
				...address,
				expect: version,
				expectSize: verifiedSize,
				signal,
			}),
			signal,
			(late) => (late as Readable).destroy(),
		);
		const whole = await pipeWithDigest(
			stream,
			new Writable({
				write(_chunk, _encoding, callback) {
					callback();
				},
			}),
			{ signal, maximumBytes: verifiedSize },
		);
		assertCompleteTransfer(whole, verifiedSize);
		if (whole.sha256 !== options.expectedSha256) {
			throw new FileQcMediaError("REMEDIATION_READBACK_CONTENT_CHANGED");
		}
		await options.verifyLease();
		signal.throwIfAborted();
		return identity;
	} catch (error) {
		signal.throwIfAborted();
		if (error instanceof FileQcMediaError) throw error;
		if (error instanceof ObjectVersionMismatchError) {
			throw new FileQcMediaError("REMEDIATION_READBACK_VERSION_CHANGED");
		}
		if (error instanceof TransferSizeLimitError) {
			throw new FileQcMediaError("REMEDIATION_READBACK_CONTENT_CHANGED");
		}
		if (
			error instanceof FileQcInvalidRequest ||
			error instanceof UnsupportedBrowseError ||
			error instanceof VersionExpectationUnsupportedError
		) {
			throw new FileQcMediaError("REMEDIATION_READBACK_UNVERIFIED");
		}
		throw new FileQcMediaError("REMEDIATION_READBACK_UNCONFIRMED", true);
	} finally {
		browser.dispose?.();
	}
}
