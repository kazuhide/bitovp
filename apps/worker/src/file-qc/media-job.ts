import { close, createWriteStream, open, write, writev } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { extname, join } from "node:path";
import type { Readable } from "node:stream";
import {
	assertCompleteTransfer,
	type BrowserCredential,
	createBrowserForCredential,
	fileQcStorageNamespace,
	type ObjectIdentity,
	type ObjectVersion,
	ObjectVersionMismatchError,
	pipeWithDigest,
	ShortReadError,
	TransferSizeLimitError,
	UnsupportedBrowseError,
	VersionExpectationUnsupportedError,
} from "@bitovp/storage";
import { abortableVodOperation } from "../vod-input-preview/range-bridge";
import {
	createFileQcSpool,
	type FileQcSpoolOwner,
	isFileQcScratchCapacityError,
	readFileQcScratchBudget,
} from "./scratch";

export type FileQcObjectSource = {
	credential: BrowserCredential;
	namespaceId: string;
	bucket: string;
	key: string;
	identity: ObjectIdentity;
};

export class FileQcMediaError extends Error {
	constructor(
		readonly code: string,
		readonly retry = false,
	) {
		super(code);
	}
}

function localScratchError<T>(error: T) {
	return isFileQcScratchCapacityError(error)
		? new FileQcMediaError("FILE_QC_SCRATCH_FULL", true)
		: error;
}

// Mark failures at the local file boundary. Pipeline forwards upstream errors
// to the same sink, so the sink's error event does not identify their origin.
function reportScratchFileError<T extends unknown[]>(
	done: (error: NodeJS.ErrnoException | null, ...result: T) => void,
) {
	return (error: NodeJS.ErrnoException | null, ...result: T) =>
		done(localScratchError(error), ...result);
}

export async function withSpooledFileQcObject<T>(
	input: FileQcObjectSource,
	options: {
		scratchRoot: string;
		lease?: FileQcSpoolOwner;
		signal: AbortSignal;
		endpointAllowlist?: readonly string[];
		createBrowser?: typeof createBrowserForCredential;
	},
	use: (file: {
		directory: string;
		path: string;
		sha256: string;
		bytes: number;
	}) => Promise<T>,
): Promise<T> {
	const { bucket, key, credential, identity, namespaceId } = input;
	const { signal } = options;
	signal.throwIfAborted();
	if (fileQcStorageNamespace(credential) !== namespaceId) {
		throw new FileQcMediaError("FILE_QC_STORAGE_NAMESPACE_CHANGED");
	}
	const { etag, versionId, generation, size } = identity;
	const version: ObjectVersion = { etag, versionId, generation };
	if (!etag && !versionId && !generation) {
		throw new FileQcMediaError("FILE_QC_OBJECT_VERSION_UNAVAILABLE");
	}
	if (!Number.isSafeInteger(size) || size <= 0) {
		throw new FileQcMediaError("FILE_QC_INVALID_OBJECT_SIZE");
	}
	const onScratchFailure = (error: unknown): never => {
		signal.throwIfAborted();
		throw localScratchError(error);
	};
	const { root, availableBytes, maximumBytes } = await readFileQcScratchBudget(
		options.scratchRoot,
	).catch(onScratchFailure);
	if (BigInt(size) > maximumBytes)
		throw new FileQcMediaError("FILE_QC_SCRATCH_CAPACITY_EXCEEDED");
	if (BigInt(size) > availableBytes) {
		throw new FileQcMediaError("FILE_QC_SCRATCH_FULL", true);
	}
	const directory = await (options.lease
		? createFileQcSpool(root, options.lease)
		: mkdtemp(join(root, "file-qc-"))
	).catch(onScratchFailure);
	try {
		const extension = extname(key).toLowerCase();
		const path = join(
			directory,
			`input${/^\.[a-z0-9]{1,8}$/.test(extension) ? extension : ".media"}`,
		);
		const browser = (options.createBrowser ?? createBrowserForCredential)(
			credential,
			{
				endpointAllowlist: options.endpointAllowlist,
				readTimeoutMs: 30_000,
				disableS3ExpressSessionAuth: true,
			},
		);
		let transfer: { sha256: string; bytes: number };
		try {
			signal.throwIfAborted();
			if (!browser.headObject || !browser.getObject) {
				throw new FileQcMediaError("FILE_QC_VERSIONED_READ_UNAVAILABLE");
			}
			const head = await abortableVodOperation(
				browser.headObject({ bucket, key, signal }),
				signal,
			);
			if (
				head.size !== size ||
				(etag !== undefined && head.etag !== etag) ||
				(versionId !== undefined && head.versionId !== versionId) ||
				(generation !== undefined && head.generation !== generation)
			) {
				throw new FileQcMediaError("FILE_QC_OBJECT_VERSION_CHANGED");
			}
			signal.throwIfAborted();
			const stream = await abortableVodOperation(
				browser.getObject({
					bucket,
					key,
					expect: version,
					expectSize: size,
					signal,
				}),
				signal,
				(late) => (late as Readable).destroy(),
			);
			const sink = createWriteStream(path, {
				flags: "wx",
				mode: 0o600,
				fs: {
					open(path, flags, mode, done) {
						open(path, flags, mode, reportScratchFileError(done));
					},
					write(fd, buffer, offset, length, position, done) {
						write(
							fd,
							buffer,
							offset,
							length,
							position,
							reportScratchFileError(done),
						);
					},
					writev(fd, buffers, position, done) {
						writev(fd, buffers, position, reportScratchFileError(done));
					},
					close(fd, done) {
						close(fd, reportScratchFileError(done));
					},
				},
			});
			transfer = await pipeWithDigest(stream, sink, {
				signal,
				maximumBytes: size,
			});
			assertCompleteTransfer(transfer, size);
		} catch (error) {
			signal.throwIfAborted();
			if (error instanceof FileQcMediaError) throw error;
			if (error instanceof ObjectVersionMismatchError) {
				throw new FileQcMediaError("FILE_QC_OBJECT_VERSION_CHANGED");
			}
			if (error instanceof TransferSizeLimitError) {
				throw new FileQcMediaError("FILE_QC_SIZE_CHANGED");
			}
			if (error instanceof ShortReadError) {
				throw new FileQcMediaError("FILE_QC_TRANSFER_INCOMPLETE", true);
			}
			if (
				error instanceof UnsupportedBrowseError ||
				error instanceof VersionExpectationUnsupportedError
			) {
				throw new FileQcMediaError("FILE_QC_VERSIONED_READ_UNAVAILABLE");
			}
			throw new FileQcMediaError("FILE_QC_STORAGE_READ_FAILED", true);
		} finally {
			browser.dispose?.();
		}
		signal.throwIfAborted();
		return await use({ ...transfer, directory, path });
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}
