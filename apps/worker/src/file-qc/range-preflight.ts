import { get, type IncomingMessage } from "node:http";
import { FILE_QC_RANGE_LIMITS, pinFileQcRangeSource } from "@bitovp/core";
import {
	createBrowserForCredential,
	fileQcStorageNamespace,
} from "@bitovp/storage";
import { MediaOperationError } from "../library-editing/process";
import { createVodRangeBridge } from "../vod-input-preview/range-bridge";
import { FileQcMediaError, type FileQcObjectSource } from "./media-job";
import {
	hasFileQcMediaInfoRangeProtocol,
	MediaInfoRangeError,
	readFileQcMediaInfoRange,
} from "./mediainfo-range";
import {
	inspectFileQcRangeStructure,
	type NormalizedStructuralProbe,
} from "./structure";

async function readMediaInfoChunk(
	loopbackUrl: string,
	size: number,
	offset: number,
	length: number,
	signal: AbortSignal,
) {
	const end = offset + length - 1;
	const response = await new Promise<IncomingMessage>((resolve, reject) => {
		get(
			loopbackUrl,
			{ headers: { Range: `bytes=${offset}-${end}` }, agent: false, signal },
			resolve,
		).once("error", reject);
	});
	try {
		if (
			response.statusCode !== 206 ||
			response.headers["content-range"] !== `bytes ${offset}-${end}/${size}` ||
			response.headers["content-length"] !== String(length)
		) {
			throw new FileQcMediaError("FILE_QC_RANGE_EVIDENCE_UNAVAILABLE");
		}
		const bytes = Buffer.alloc(length);
		let used = 0;
		for await (const chunk of response as AsyncIterable<Buffer>) {
			if (used + chunk.length > length)
				throw new FileQcMediaError("FILE_QC_RANGE_EVIDENCE_UNAVAILABLE");
			chunk.copy(bytes, used);
			used += chunk.length;
		}
		if (used !== length)
			throw new FileQcMediaError("FILE_QC_RANGE_EVIDENCE_UNAVAILABLE");
		return bytes;
	} finally {
		response.destroy();
	}
}

/** The two probes share the same pinned S3 source and transfer budget. */
export async function readFileQcRangePreflight(
	source: FileQcObjectSource,
	options: {
		ffprobePath?: string;
		mediaInfoPath?: string;
		signal: AbortSignal;
		endpointAllowlist?: readonly string[];
		createBrowser?: typeof createBrowserForCredential;
	},
) {
	options.signal.throwIfAborted();
	const { credential, identity, bucket, key, namespaceId } = source;
	if (
		credential.provider !== "AWS_S3" &&
		credential.provider !== "GENERIC_S3"
	) {
		throw new FileQcMediaError("FILE_QC_VERIFIED_RANGE_UNAVAILABLE");
	}
	const pinned = pinFileQcRangeSource(identity);
	if (!pinned) throw new FileQcMediaError("FILE_QC_OBJECT_VERSION_UNAVAILABLE");
	if (fileQcStorageNamespace(credential) !== namespaceId) {
		throw new FileQcMediaError("FILE_QC_STORAGE_NAMESPACE_CHANGED");
	}
	const deadline = new AbortController();
	const signal = AbortSignal.any([options.signal, deadline.signal]);
	// Keep ffprobe's existing wall-clock allowance as the ceiling for the
	// entire operation. The individual probe and Range request caps still apply.
	const timer = setTimeout(
		() => deadline.abort(new FileQcMediaError("FILE_QC_RANGE_TIMED_OUT", true)),
		60_000,
	).unref();
	try {
		const rangeSupported = await hasFileQcMediaInfoRangeProtocol(
			options.mediaInfoPath,
			signal,
		).catch((error: unknown) => {
			if (error instanceof MediaInfoRangeError && error.code === "TIMEOUT")
				throw new FileQcMediaError("FILE_QC_RANGE_TIMED_OUT", true);
			throw error;
		});
		if (!rangeSupported)
			throw new FileQcMediaError("FILE_QC_RANGE_TOOL_UNAVAILABLE");
		const bridge = await createVodRangeBridge({
			sources: [
				{
					source: {
						key: "input",
						bucket,
						objectKey: key,
						credentialId: "input",
					},
					identity: pinned,
				},
			],
			browserFor: async () =>
				(options.createBrowser ?? createBrowserForCredential)(credential, {
					endpointAllowlist: options.endpointAllowlist,
					readTimeoutMs: 15_000,
					disableS3ExpressSessionAuth: true,
				}),
			signal,
			maxBytes: FILE_QC_RANGE_LIMITS.bytes,
			maxRequestBytes: FILE_QC_RANGE_LIMITS.requestBytes,
			maxRequests: FILE_QC_RANGE_LIMITS.requests,
			verifyRangeResponse: true,
			requireExactBoundedRanges: true,
		}).catch((error: unknown) => {
			signal.throwIfAborted();
			throw error;
		});
		let structure: NormalizedStructuralProbe;
		try {
			const loopbackUrl = bridge.urlFor("input");
			const size = pinned.size;
			structure = await inspectFileQcRangeStructure(
				loopbackUrl,
				{ ffprobePath: options.ffprobePath, signal },
				async () => {
					bridge.throwIfFailed();
					const { mediaInfo } = await readFileQcMediaInfoRange({
						size,
						mediaInfoPath: options.mediaInfoPath,
						signal,
						readChunk: (offset, length, signal) =>
							readMediaInfoChunk(loopbackUrl, size, offset, length, signal),
					});
					return mediaInfo;
				},
			);
			bridge.throwIfFailed();
		} catch (error) {
			options.signal.throwIfAborted();
			try {
				bridge.throwIfFailed();
			} catch (failure) {
				if (failure instanceof MediaOperationError) {
					switch (failure.code) {
						case "SOURCE_CHANGED":
							throw new FileQcMediaError("FILE_QC_OBJECT_VERSION_CHANGED");
						case "SOURCE_READ_LIMIT":
							throw new FileQcMediaError("FILE_QC_RANGE_BUDGET_EXHAUSTED");
						case "SOURCE_UNVERIFIED":
						case "SOURCE_UNSUPPORTED":
							throw new FileQcMediaError("FILE_QC_VERIFIED_RANGE_UNAVAILABLE");
						default:
							throw new FileQcMediaError("FILE_QC_STORAGE_READ_FAILED", true);
					}
				}
				throw failure;
			}
			signal.throwIfAborted();
			if (error instanceof MediaInfoRangeError && error.code === "TIMEOUT")
				throw new FileQcMediaError("FILE_QC_RANGE_TIMED_OUT", true);
			throw error;
		} finally {
			await bridge.close();
		}

		signal.throwIfAborted();
		const { ffprobeVersion, mediaInfoVersion } = structure.tools;
		if (bridge.bytesRead === 0 || !ffprobeVersion || !mediaInfoVersion)
			throw new FileQcMediaError("FILE_QC_RANGE_EVIDENCE_UNAVAILABLE");
		return {
			structure,
			scope: "STRUCTURAL" as const,
			bytesTransferred: bridge.bytesRead,
			requests: bridge.requestCount,
			tools: { ffprobeVersion, mediaInfoVersion },
		};
	} finally {
		clearTimeout(timer);
	}
}
