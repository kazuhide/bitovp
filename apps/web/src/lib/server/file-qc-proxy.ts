import "server-only";
import { createHash } from "node:crypto";
import { type FileHandle, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { clearTimeout, setTimeout } from "node:timers";
import { setTimeout as delay } from "node:timers/promises";
import { isUint8Array } from "node:util/types";
import { verificationRequestSha256 } from "@bitovp/core";
import { FILE_QC_DOWNLOAD_MAX_BYTES } from "@/app/qc/files/file-qc-shared";
import { MAX_PROXY_BYTES, previewSlice } from "@/lib/file-qc-review-bounds";
import type { ServerContext } from "./context";
import { fileQcPlaybackViewer, type PlaybackSource } from "./file-qc-playback";
import {
	type Audition,
	anonymousReviewFile,
	auditionWindow,
	renderReviewMedia,
} from "./file-qc-proxy-media";
import { jsonError } from "./http";
import { fileQcBrowserForCredentialId } from "./storage";

type Media = Awaited<ReturnType<typeof renderReviewMedia>>;
type Entry = {
	stop: AbortController;
	expiry: NodeJS.Timeout;
	reserved: number;
	source: Promise<FileHandle>;
	proxy?: Promise<Media>;
	busy: boolean;
	ready: boolean;
	users: number;
	failed: boolean;
};
const MiB = 1024 ** 2;
const ttl = 5 * 60_000;
const reviewGlobal = globalThis as typeof globalThis & {
	bitovpReviewFiles?: Map<string, Entry>;
};
// Next may load the report and finding handlers in independent bundles.
// File handles never cross process boundaries or move into shared storage.
reviewGlobal.bitovpReviewFiles ??= new Map<string, Entry>();
const files = reviewGlobal.bitovpReviewFiles;

function identity(ctx: ServerContext, source: PlaybackSource) {
	const viewer = fileQcPlaybackViewer(ctx.tenant);
	if (
		!viewer ||
		viewer.organizationId !== source.proof.orgId ||
		viewer.expiresAt <= Date.now()
	)
		throw new Error("Invalid preview session");
	return verificationRequestSha256({
		session: viewer.session,
		proof: source.proof,
		video: source.video,
	});
}

function expire(id: string, entry: Entry) {
	if (files.get(id) !== entry) return;
	files.delete(id);
	entry.stop.abort();
	clearTimeout(entry.expiry);
	void entry.source.then((file) => file.close()).catch(() => {});
	void entry.proxy?.then(({ file }) => file.close()).catch(() => {});
}

// Map insertion order is the LRU, including multiple accesses in one tick.
// Only completed, unused media may surrender a slot. Acquisition, conversion,
// pending descriptors and authenticated range reads keep their handles pinned.
function makeRoom() {
	if (files.size < 4) return;
	for (const [id, entry] of files) {
		if (!entry.ready || entry.failed || entry.busy || entry.users > 0) continue;
		expire(id, entry);
		return;
	}
	throw new Error("Review capacity exceeded");
}

function renew(id: string, entry: Entry, ms = ttl) {
	if (files.get(id) !== entry) return;
	files.delete(id);
	files.set(id, entry);
	clearTimeout(entry.expiry);
	entry.expiry = setTimeout(() => expire(id, entry), ms);
	entry.expiry.unref();
}

// The S3 transport accepts AbortSignal, but it can still be resolving headers
// or return a readable after cancellation. Release late resources as well.
async function waitForStorage<T>(
	pending: Promise<T>,
	signal: AbortSignal,
	discard?: (value: T) => void,
) {
	const canceled = Promise.withResolvers<never>();
	const abort = () => canceled.reject(signal.reason);
	if (signal.aborted) abort();
	else signal.addEventListener("abort", abort, { once: true });
	try {
		return await Promise.race([canceled.promise, pending]);
	} catch (error) {
		if (signal.aborted && discard) void pending.then(discard).catch(() => {});
		throw error;
	} finally {
		signal.removeEventListener("abort", abort);
	}
}

function openBrowser(
	ctx: ServerContext,
	source: PlaybackSource,
	signal: AbortSignal,
) {
	signal.throwIfAborted();
	return waitForStorage(
		fileQcBrowserForCredentialId(
			ctx,
			source.target.credentialId,
			source.storage,
		),
		signal,
		(result) => result?.browser.dispose?.(),
	);
}

function destroyBody(stream: NodeJS.ReadableStream) {
	if ("destroy" in stream && typeof stream.destroy === "function")
		stream.destroy();
}

async function copyVerified(
	stream: NodeJS.ReadableStream,
	file: FileHandle,
	size: number,
	sha256: string,
	signal: AbortSignal,
) {
	signal.throwIfAborted();
	const hash = createHash("sha256");
	let written = 0;
	for await (const chunk of stream) {
		signal.throwIfAborted();
		if (!isUint8Array(chunk) || written + chunk.byteLength > size)
			throw new Error("Invalid review bytes");
		hash.update(chunk);
		let offset = 0;
		while (offset < chunk.byteLength) {
			signal.throwIfAborted();
			const { bytesWritten } = await file.write(
				chunk,
				offset,
				chunk.byteLength - offset,
				written,
			);
			if (!bytesWritten) throw new Error("Review write failed");
			written += bytesWritten;
			offset += bytesWritten;
		}
	}
	if (written !== size || hash.digest("hex") !== sha256)
		throw new Error("Measured object changed");
	signal.throwIfAborted();
}

async function acquire(
	ctx: ServerContext,
	source: PlaybackSource,
	signal: AbortSignal,
) {
	const { target, storage, proof } = source;
	const { bucket, key, size, expect } = target;
	const usage = await statfs(tmpdir());
	const reserved = Array.from(files.values()).reduce(
		(n, item) => n + item.reserved,
		0,
	);
	if (usage.bavail * usage.bsize < reserved + 512 * MiB)
		throw new Error("Insufficient review space");
	const resolved = await openBrowser(ctx, source, signal);
	if (!resolved) throw new Error("Review unavailable");
	const { browser } = resolved;
	let file: FileHandle | undefined;
	try {
		if (
			!browser.getObject ||
			storage.namespaceId !== resolved.namespaceId ||
			storage.provider !== resolved.provider
		)
			throw new Error("Review unavailable");
		file = await anonymousReviewFile();
		signal.throwIfAborted();
		const stream = await waitForStorage(
			browser.getObject({
				bucket,
				key,
				expect: {
					...expect,
					versionId: expect.versionId === "null" ? undefined : expect.versionId,
				},
				expectSize: size,
				signal,
			}),
			signal,
			destroyBody,
		);
		try {
			await waitForStorage(
				copyVerified(stream, file, size, proof.sha256, signal),
				signal,
			);
		} finally {
			// S3 can finish the GET before its body delivers the next chunk.
			// Stop the transport even when its iterator ignores cancellation.
			if (signal.aborted) destroyBody(stream);
		}
		return file;
	} catch (error) {
		await file?.close();
		throw error;
	} finally {
		browser.dispose?.();
	}
}

function reserve(
	ctx: ServerContext,
	source: PlaybackSource,
	owner?: AbortSignal,
) {
	owner?.throwIfAborted();
	const id = identity(ctx, source);
	let entry = files.get(id);
	if (entry?.failed) throw new Error("Preview unavailable");
	if (!entry) {
		if (source.target.size > FILE_QC_DOWNLOAD_MAX_BYTES)
			throw new Error("Review capacity exceeded");
		makeRoom();
		const stop = new AbortController();
		const current: Entry = {
			stop,
			reserved: source.target.size + (source.proxy ? MAX_PROXY_BYTES : 0),
			expiry: setTimeout(() => expire(id, current), ttl),
			source: acquire(
				ctx,
				source,
				AbortSignal.any([stop.signal, AbortSignal.timeout(600_000)]),
			),
			busy: false,
			ready: false,
			users: 0,
			failed: false,
		};
		files.set(id, current);
		entry = current;
		// Only the first listener owns a new acquisition. The shared cursor
		// remains exclusively busy until the download finishes. A second
		// request must never cancel an existing preview or a verified handle.
		if (owner) {
			const abandon = () => expire(id, current);
			const detach = () => owner.removeEventListener("abort", abandon);
			owner.addEventListener("abort", abandon, { once: true });
			void current.source.then(detach, detach);
		}
		void current.source.catch(() => markFailed(id, current));
	}
	return { entry, id };
}

function markFailed(id: string, entry: Entry) {
	if (files.get(id) !== entry) return;
	entry.failed = true;
	renew(id, entry, 10_000);
}

async function render(
	entry: Entry,
	source: PlaybackSource,
	signal: AbortSignal,
	audition?: Audition,
) {
	// Reserve the shared cursor before waiting for the download, so an
	// overlapping audition cannot invalidate a pending video conversion.
	if (entry.busy) throw new Error("Review in use");
	entry.busy = true;
	try {
		const raw = await entry.source;
		return await renderReviewMedia(raw, source.video, signal, audition);
	} finally {
		entry.busy = false;
	}
}

/** Return a pending descriptor while the server is still verifying or
 * rendering. A client that stops polling relinquishes its preparation lease. */
export async function prepareReviewProxy(
	ctx: ServerContext,
	source: PlaybackSource,
	groupDone?: AbortSignal,
) {
	const { id, entry } = reserve(ctx, source);
	if (!entry.proxy) {
		if (entry.busy) return false;
		entry.ready = false;
		entry.proxy = render(entry, source, entry.stop.signal);
		void entry.proxy.catch(() => markFailed(id, entry));
	}
	renew(id, entry, 30_000);
	const cancel = new AbortController();
	entry.users++;
	try {
		const ready = await Promise.race([
			entry.proxy,
			delay(2_000, null, { ref: false, signal: cancel.signal }),
		]);
		if (!ready) return false;
		if (files.get(id) !== entry) throw new Error("Review expired");
		entry.ready = true;
		renew(id, entry);
		// A faster side must not become the LRU victim while the other
		// side is still preparing. The group owns only this extra pin,
		// never the shared download or conversion.
		if (groupDone && !groupDone.aborted) {
			entry.users++;
			groupDone.addEventListener(
				"abort",
				() => {
					entry.users--;
				},
				{ once: true },
			);
		}
		return true;
	} finally {
		entry.users--;
		cancel.abort();
	}
}

async function exactRead(media: Media, start: number, length: number) {
	const result = Buffer.alloc(length);
	let read = 0;
	while (read < length) {
		const { bytesRead } = await media.file.read(
			result,
			read,
			length - read,
			start + read,
		);
		if (!bytesRead) throw new Error("Review was truncated");
		read += bytesRead;
	}
	return result;
}

// Recheck storage access when reading a cached private asset. The prior
// SHA-256 verification binds the handle, even if the old object was mutable.
async function checkAccess(
	ctx: ServerContext,
	source: PlaybackSource,
	signal: AbortSignal,
) {
	const { target, storage } = source;
	const result = await openBrowser(ctx, source, signal);
	if (!result) return false;
	try {
		if (!result.browser.headObject) return false;
		signal.throwIfAborted();
		const live = await waitForStorage(
			result.browser.headObject({
				bucket: target.bucket,
				key: target.key,
				signal,
			}),
			signal,
		);
		const { etag, versionId } = target.expect;
		return (
			live &&
			result.provider === storage.provider &&
			result.namespaceId === storage.namespaceId &&
			live.size === target.size &&
			(!etag || live.etag === etag) &&
			(!versionId || versionId === "null" || live.versionId === versionId)
		);
	} finally {
		result.browser.dispose?.();
	}
}

export async function serveReviewProxy(
	ctx: ServerContext,
	source: PlaybackSource,
	req: Request,
) {
	try {
		const id = identity(ctx, source);
		const entry = files.get(id);
		if (!entry?.proxy || entry.failed)
			return jsonError(409, "Reopen the review");
		entry.users++;
		try {
			if (!(await checkAccess(ctx, source, req.signal)))
				return jsonError(409, "Reopen the review");
			const media = await entry.proxy;
			if (files.get(id) !== entry) return jsonError(409, "Reopen the review");
			renew(id, entry);
			const range = req.headers.get("range");
			const slice = previewSlice(range, media.size);
			const headers = {
				"Accept-Ranges": "bytes",
				"X-Content-Type-Options": "nosniff",
			};
			if (!slice)
				return new Response(null, {
					status: 416,
					headers: { ...headers, "Content-Range": `bytes */${media.size}` },
				});
			const { start, end } = slice;
			const length = end - start + 1;
			const body =
				req.method === "HEAD" ? null : await exactRead(media, start, length);
			req.signal.throwIfAborted();
			return new Response(body, {
				status: range ? 206 : 200,
				headers: {
					...headers,
					"Content-Type": "video/mp4",
					"Content-Length": String(length),
					...(range
						? { "Content-Range": `bytes ${start}-${end}/${media.size}` }
						: {}),
				},
			});
		} finally {
			entry.users--;
		}
	} catch {
		return jsonError(503, "Review unavailable");
	}
}

export async function serveReviewAudition(
	ctx: ServerContext,
	source: PlaybackSource,
	choice: Audition,
	req: Request,
) {
	if (!auditionWindow(source.video, choice))
		return jsonError(400, "Invalid channel or position");
	const signal = AbortSignal.any([req.signal, AbortSignal.timeout(90_000)]);
	try {
		if (!(await checkAccess(ctx, source, signal)))
			return jsonError(409, "Review unavailable");
		const { id, entry } = reserve(ctx, source, signal);
		if (entry.busy) return jsonError(409, "Review in use");
		entry.users++;
		try {
			renew(id, entry);
			const media = await render(
				entry,
				source,
				AbortSignal.any([signal, entry.stop.signal]),
				choice,
			);
			try {
				const body = await exactRead(media, 0, media.size);
				signal.throwIfAborted();
				identity(ctx, source);
				if (!entry.proxy) entry.ready = true;
				return new Response(body, {
					headers: {
						"Content-Type": "audio/wav",
						"Content-Length": String(media.size),
						"X-Content-Type-Options": "nosniff",
					},
				});
			} finally {
				await media.file.close();
			}
		} finally {
			entry.users--;
			// A canceled first solo can leave a verified source with neither a
			// completed audition nor a proxy. Nothing else can use this reservation.
			if (!entry.ready && !entry.proxy && !entry.busy && entry.users === 0)
				expire(id, entry);
		}
	} catch {
		if (signal.aborted)
			return jsonError(408, "Channel audition canceled or timed out");
		return jsonError(503, "Channel audition unavailable");
	}
}
