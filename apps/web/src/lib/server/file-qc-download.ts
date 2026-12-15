import "server-only";
import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import { verificationRequestSha256 } from "@bitovp/core";
import { readFileQcDownload } from "@bitovp/db";
import {
	type ObjectStorageBrowser,
	ObjectVersionMismatchError,
} from "@bitovp/storage";
import { fileQcPlaybackStorage } from "@/app/qc/files/file-qc-shared";
import type { ServerContext } from "./context";
import { jsonError } from "./http";
import { fileQcBrowserForCredentialId } from "./storage";

type Pair = NonNullable<Awaited<ReturnType<typeof readFileQcDownload>>>;
type RequestProof = {
	organizationId: string;
	inputId: string;
	sha256: string;
	size: number;
} & ({ action: "DOWNLOAD" } | { action: "CONFIRM"; receipt: string });
const headers = {
	"Cache-Control": "private, no-store, no-transform",
	"X-Content-Type-Options": "nosniff",
};
class Changed extends Error {}

/** Keep only one pending chunk and withhold the final bytes until the storage
 * read ends and its digest matches. Cancellation releases the driver as well. */
function verifiedBody(
	stream: Readable,
	output: Pair["output"],
	signal: AbortSignal,
	dispose: () => void,
) {
	const source = stream[Symbol.asyncIterator]();
	const hash = createHash("sha256");
	let total = 0,
		finished = false;
	let tail: Uint8Array | undefined;
	function close() {
		if (finished) return;
		finished = true;
		signal.removeEventListener("abort", abort);
		stream.destroy();
		dispose();
	}
	let abort = () => {};
	return new ReadableStream<Uint8Array>({
		start(controller) {
			abort = () => {
				if (!finished) {
					close();
					controller.error(new Error("Transfer canceled"));
				}
			};
			signal.addEventListener("abort", abort, { once: true });
			if (signal.aborted) abort();
		},
		async pull(controller) {
			try {
				while (!finished) {
					const { done, value } = await source.next();
					if (finished) return;
					if (done) {
						if (
							!tail ||
							total !== output.size ||
							hash.digest("hex") !== output.sha256
						)
							throw new Changed();
						controller.enqueue(tail);
						controller.close();
						close();
						return;
					}
					if (!Buffer.isBuffer(value) && !(value instanceof Uint8Array))
						throw new Changed();
					if (!value.length) continue;
					total += value.length;
					if (total > output.size) throw new Changed();
					hash.update(value);
					if (total === output.size) {
						tail = value;
						continue;
					}
					controller.enqueue(value);
					return;
				}
			} catch {
				if (!finished) {
					close();
					controller.error(new Error("Incomplete File QC download"));
				}
			}
		},
		cancel: close,
	});
}

async function openCurrent(
	ctx: ServerContext,
	file: Pair["output"],
	signal: AbortSignal,
) {
	const storage = fileQcPlaybackStorage(file.namespaceId);
	if (!storage) throw new Changed();
	const { bucket, key } = file;
	const resolved = await fileQcBrowserForCredentialId(ctx, file.credentialId, {
		...storage,
		bucket,
		key,
	});
	if (!resolved) throw new Changed();
	const { browser } = resolved;
	try {
		if (
			resolved.provider !== storage.provider ||
			resolved.namespaceId !== file.namespaceId
		)
			throw new Changed();
		signal.throwIfAborted();
		const live = await browser.headObject?.({ bucket, key, signal });
		if (
			!live ||
			live.generation !== undefined ||
			live.versionId !== file.versionId ||
			live.etag !== file.etag ||
			live.size !== file.size
		)
			throw new Changed();
		return browser;
	} catch (error) {
		browser.dispose?.();
		throw error;
	}
}

/** A receipt identifies the reports shown at download time. It grants no
 * access by itself. The save decision rechecks both reports and both HEADs. */
export async function acquireQcDownload(
	ctx: ServerContext,
	request: AbortSignal,
	id: string,
	actorUserId: string,
	proof: RequestProof,
) {
	const { organizationId, inputId } = proof;
	const signal = AbortSignal.any([
		request,
		AbortSignal.timeout(20 * 60 * 1000),
	]);
	const blocked = () =>
		jsonError(409, "Review the linked input and output QC reports");
	const changed = () =>
		jsonError(412, "The measured file version is unavailable");
	let browser: ObjectStorageBrowser | undefined;
	try {
		const read = () => readFileQcDownload(ctx.prisma, id, inputId);
		const pair = await read();
		if (
			!pair ||
			pair.output.id !== id ||
			pair.input.id !== inputId ||
			pair.input.organizationId !== organizationId ||
			pair.output.organizationId !== organizationId
		)
			return blocked();
		const { output, input } = pair;
		if (proof.size !== output.size || proof.sha256 !== output.sha256)
			return changed();
		const receipt = verificationRequestSha256({
			actorUserId,
			organizationId,
			id,
			inputId,
			digest: pair.receipt,
		});
		if (proof.action === "CONFIRM" && receipt !== proof.receipt)
			return blocked();
		const original = await openCurrent(ctx, input, signal);
		original.dispose?.();
		browser = await openCurrent(ctx, output, signal);
		// A review may have been reopened while storage was responding.
		if ((await read())?.receipt !== pair.receipt) return blocked();
		signal.throwIfAborted();
		if (!browser.getObject) return changed();
		const { bucket, key, etag, versionId, size } = output;
		// An operator receipt records permission to read/save, never that another
		// party received the file. No object paths, media or signed URLs are logged.
		await ctx.prisma.auditLog.create({
			data: {
				organizationId,
				actor: `user:${actorUserId}`,
				method: "POST",
				path: `/api/file-qc/jobs/${id}/delivery`,
				request: { action: proof.action, inputId },
				response: {
					permission:
						proof.action === "DOWNLOAD" ? "READ_VERSION" : "SAVE_VERSION",
					receipt,
					size,
				},
			},
		});
		signal.throwIfAborted();
		if (proof.action === "CONFIRM")
			return Response.json({ authorized: true, receipt }, { headers });
		const owner = browser;
		const stream = (await browser.getObject({
			bucket,
			key,
			expect: { etag, versionId },
			expectSize: size,
			signal,
		})) as Readable;
		const body = verifiedBody(stream, output, signal, () => owner.dispose?.());
		browser = undefined;
		return new Response(body, {
			headers: {
				...headers,
				"Content-Type": "application/octet-stream",
				"Content-Length": String(size),
				"X-QC-Receipt": receipt,
				"Content-Disposition": `attachment; filename="qc-${id}.mp4"`,
			},
		});
	} catch (error) {
		if (signal.aborted) return jsonError(408, "Transfer canceled");
		return error instanceof Changed ||
			error instanceof ObjectVersionMismatchError
			? changed()
			: jsonError(503, "QC download unavailable");
	} finally {
		browser?.dispose?.();
	}
}
