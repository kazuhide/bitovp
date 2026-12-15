import { sha256 } from "@noble/hashes/sha2.js";
import { FILE_QC_DOWNLOAD_MAX_BYTES } from "@/app/qc/files/file-qc-shared";

export const deliveryLimit = FILE_QC_DOWNLOAD_MAX_BYTES;
export const blobLimit = 128 * 1024 ** 2;

type SavePicker = (options: {
	suggestedName: string;
	excludeAcceptAllOption: boolean;
	types: { description: string; accept: Record<string, string[]> }[];
}) => Promise<FileSystemFileHandle>;

export function savePicker() {
	const picker =
		typeof window === "undefined"
			? undefined
			: (window as Window & { showSaveFilePicker?: SavePicker })
					.showSaveFilePicker;
	return typeof picker === "function" ? picker.bind(window) : undefined;
}

export type DeliveryRequest =
	| { action: "DOWNLOAD" }
	| { action: "CONFIRM"; receipt: string };

export type TransferStage = number | "confirming" | "saving";
type Failure =
	| "held"
	| "changed"
	| "denied"
	| "limit"
	| "exists"
	| "invalid"
	| "failed";
export class DownloadError extends Error {
	constructor(readonly code: Failure) {
		super(code);
	}
}

const digest = /^[a-f0-9]{64}$/u;
function body(response: Response, expectedType: string, signal: AbortSignal) {
	const type = response.headers
		.get("content-type")
		?.split(";")[0]
		?.trim()
		.toLowerCase();
	if (
		!signal.aborted &&
		response.status === 200 &&
		!response.redirected &&
		type === expectedType &&
		response.body
	)
		return response.body;
	void response.body?.cancel().catch(() => {});
	signal.throwIfAborted();
	switch (response.status) {
		case 403:
		case 401:
			throw new DownloadError("denied");
		case 409:
			throw new DownloadError("held");
		case 412:
			throw new DownloadError("changed");
		default:
			throw new DownloadError("failed");
	}
}

async function consume(
	body: ReadableStream<Uint8Array>,
	signal: AbortSignal,
	next: (bytes: Uint8Array) => Promise<void> | void,
) {
	const reader = body.getReader();
	const cancel = () => {
		void reader.cancel().catch(() => {});
	};
	signal.addEventListener("abort", cancel, { once: true });
	try {
		while (true) {
			signal.throwIfAborted();
			const { value, done } = await reader.read();
			signal.throwIfAborted();
			if (done) return;
			await next(value);
		}
	} catch (error) {
		cancel();
		throw error;
	} finally {
		signal.removeEventListener("abort", cancel);
		reader.releaseLock();
	}
}

async function confirm(
	response: Response,
	receipt: string,
	signal: AbortSignal,
) {
	// The receipt response is small. Never materialize an unexpected file as JSON.
	const payload = new Uint8Array(1024);
	let size = 0;
	await consume(body(response, "application/json", signal), signal, (chunk) => {
		if (size + chunk.length > payload.length)
			throw new DownloadError("invalid");
		payload.set(chunk, size);
		size += chunk.length;
	});
	const value: unknown = JSON.parse(
		new TextDecoder("utf-8", { fatal: true }).decode(payload.subarray(0, size)),
	);
	if (
		!value ||
		typeof value !== "object" ||
		!("authorized" in value) ||
		value.authorized !== true ||
		!("receipt" in value) ||
		value.receipt !== receipt
	)
		throw new DownloadError("held");
}

function offer(bytes: Uint8Array<ArrayBuffer>, name: string) {
	const url = URL.createObjectURL(new Blob([bytes], { type: "video/mp4" }));
	const link = document.createElement("a");
	try {
		link.href = url;
		link.download = name;
		link.click();
	} finally {
		window.setTimeout(() => URL.revokeObjectURL(url), 30000);
	}
}

// A writable file is staged until close(). No bytes are committed or exposed
// as a browser download until the local digest and the final receipt agree.
export async function downloadVerified({
	name,
	size,
	expected,
	signal,
	post,
	progress,
	check,
}: {
	name: string;
	size: number;
	expected: string;
	signal: AbortSignal;
	post: (request: DeliveryRequest) => Promise<Response>;
	progress: (value: TransferStage) => void;
	check: () => void;
}) {
	function current() {
		check();
		signal.throwIfAborted();
	}
	current();
	const picker = savePicker();
	if (
		!Number.isSafeInteger(size) ||
		size < 1 ||
		size > (picker ? deliveryLimit : blobLimit)
	)
		throw new DownloadError("limit");
	if (!digest.test(expected)) throw new DownloadError("invalid");
	const handle = picker
		? await picker({
				suggestedName: name,
				excludeAcceptAllOption: true,
				types: [{ description: "MP4", accept: { "video/mp4": [".mp4"] } }],
			})
		: null;
	current();
	const initial = await handle?.getFile();
	if (picker && !initial) throw new DownloadError("failed");
	if (initial && initial.size !== 0) throw new DownloadError("exists");
	current();
	const options = { keepExistingData: false, mode: "exclusive" };
	const file = await handle?.createWritable(options);
	if (picker && !file) throw new DownloadError("failed");
	let aborting: Promise<void> | undefined;
	const abort = () => {
		aborting ??= file?.abort().catch(() => {});
	};
	signal.addEventListener("abort", abort, { once: true });
	const hash = sha256.create();
	try {
		current();
		const response = await post({ action: "DOWNLOAD" });
		const stream = body(response, "application/octet-stream", signal);
		const receipt = response.headers.get("x-qc-receipt");
		if (
			!receipt ||
			!digest.test(receipt) ||
			response.headers.get("content-length") !== String(size)
		) {
			void stream.cancel().catch(() => {});
			throw new DownloadError("invalid");
		}
		const memory = file ? null : new Uint8Array(size);
		let received = 0;
		let percent = 0;
		await consume(stream, signal, async (chunk) => {
			if (received + chunk.byteLength > size)
				throw new DownloadError("invalid");
			hash.update(chunk);
			if (file) await file.write(new Uint8Array(chunk));
			else memory?.set(chunk, received);
			received += chunk.byteLength;
			const value = Math.floor((100 * received) / size);
			if (value !== percent) {
				percent = value;
				progress(value);
			}
		});
		const actual = Array.from(hash.digest(), (b) =>
			b.toString(16).padStart(2, "0"),
		).join("");
		if (received !== size || actual !== expected)
			throw new DownloadError("invalid");
		current();
		progress("confirming");
		await confirm(await post({ action: "CONFIRM", receipt }), receipt, signal);
		current();
		if (file && handle) {
			const destination = await handle.getFile();
			if (
				destination.size ||
				destination.lastModified !== initial?.lastModified
			)
				throw new DownloadError("exists");
			current();
			progress("saving");
			await file.close();
			return "saved" as const;
		}
		if (!memory) throw new DownloadError("failed");
		progress("saving");
		offer(memory, name);
		return "requested" as const;
	} catch (error) {
		abort();
		await aborting;
		throw error;
	} finally {
		hash.destroy();
		signal.removeEventListener("abort", abort);
	}
}
