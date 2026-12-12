import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import type { Readable, Writable } from "node:stream";
import { isUint8Array } from "node:util/types";
import { FILE_QC_RANGE_LIMITS } from "@bitovp/core";

const nativeMediaInfo = "/usr/local/bin/bitovp-file-qc-mediainfo";
const CHUNK_BYTES = 64 * 1024;
const MAX_REQUESTS = 512;
const MAX_BYTES = FILE_QC_RANGE_LIMITS.bytes;
const MAX_JSON_BYTES = 4 * 1024 ** 2;
const MAX_HEADER_BYTES = 32;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 60_000;

export class MediaInfoRangeError extends Error {
	constructor(readonly code: "PROTOCOL" | "LIMIT" | "PROCESS" | "TIMEOUT") {
		super(`File QC MediaInfo range: ${code}`);
		this.name = "MediaInfoRangeError";
	}
}

export type FileQcMediaInfoRangeReader = (
	offset: number,
	length: number,
	signal: AbortSignal,
) => Promise<Uint8Array>;

/** Verify the deployed launcher can issue a bounded request before opening storage. */
export async function hasFileQcMediaInfoRangeProtocol(
	mediaInfoPath: string | undefined,
	signal: AbortSignal,
) {
	const requestObserved = Symbol("MediaInfo requested the synthetic byte");
	try {
		await readFileQcMediaInfoRange({
			size: 1,
			mediaInfoPath,
			signal,
			timeoutMs: 5_000,
			async readChunk() {
				// The request geometry was verified, and no bytes need to reach
				// the parser. The runner stops and joins this probe before returning.
				throw requestObserved;
			},
		});
		return false;
	} catch (error) {
		signal.throwIfAborted();
		if (error instanceof MediaInfoRangeError && error.code === "TIMEOUT")
			throw error;
		return error === requestObserved;
	}
}

class MediaInfoOutput {
	private readonly chunks: AsyncIterator<Buffer>;
	private buffered: Buffer = Buffer.alloc(0);

	constructor(stdout: Readable) {
		this.chunks = stdout[Symbol.asyncIterator]();
	}

	async hasBytes() {
		if (this.buffered.length !== 0) return true;
		const next = await this.chunks.next().catch(() => {
			throw new MediaInfoRangeError("PROCESS");
		});
		if (next.done) return false;
		this.buffered = next.value;
		return true;
	}

	private take(size: number) {
		const result = this.buffered.subarray(0, size);
		this.buffered = this.buffered.subarray(size);
		return result;
	}

	async header() {
		let header = "";
		while (await this.hasBytes()) {
			const newline = this.buffered.indexOf(10);
			const length = newline < 0 ? this.buffered.length : newline;
			if (header.length + length > MAX_HEADER_BYTES)
				throw new MediaInfoRangeError("PROTOCOL");
			// Latin-1 preserves every byte for strict ASCII header validation.
			header += this.take(length).toString("latin1");
			if (newline >= 0) {
				this.take(1);
				return header;
			}
		}
		throw new MediaInfoRangeError("PROTOCOL");
	}

	async json(size: number): Promise<unknown> {
		const bytes = Buffer.allocUnsafe(size);
		let offset = 0;
		while (offset < size) {
			if (!(await this.hasBytes())) throw new MediaInfoRangeError("PROTOCOL");
			const amount = Math.min(size - offset, this.buffered.length);
			this.take(amount).copy(bytes, offset);
			offset += amount;
		}
		try {
			const text = new TextDecoder("utf-8", {
				fatal: true,
				ignoreBOM: true,
			}).decode(bytes);
			if (text[0] !== "{") throw new Error("Expected a MediaInfo JSON object");
			return JSON.parse(text) as unknown;
		} catch {
			throw new MediaInfoRangeError("PROTOCOL");
		}
	}
}

function readUntilStopped(
	read: FileQcMediaInfoRangeReader,
	offset: number,
	length: number,
	signal: AbortSignal,
) {
	signal.throwIfAborted();
	// A transport may ignore cancellation. Release the child even if its
	// callback does not settle, and handle any late callback rejection.
	return new Promise<Uint8Array>((resolve, reject) => {
		const cancel = () => reject(signal.reason);
		signal.addEventListener("abort", cancel, { once: true });
		void Promise.resolve()
			.then(() => {
				signal.throwIfAborted();
				return read(offset, length, signal);
			})
			.then(resolve, reject)
			.finally(() => signal.removeEventListener("abort", cancel));
	});
}

function reply(stdin: Writable, bytes: Uint8Array) {
	const frame = Buffer.concat([Buffer.from(`D ${bytes.byteLength}\n`), bytes]);
	return new Promise<void>((resolve, reject) => {
		stdin.write(frame, (error) => {
			if (error) reject(new MediaInfoRangeError("PROCESS"));
			else resolve();
		});
	});
}

/**
 * Run the confined MediaInfo launcher over a pinned positional reader.
 * Only the object size and the requested byte slices reach the subprocess.
 * Reported bytes count parser input, including rereads.
 */
export async function readFileQcMediaInfoRange(options: {
	size: number;
	readChunk: FileQcMediaInfoRangeReader;
	mediaInfoPath?: string;
	signal?: AbortSignal;
	timeoutMs?: number;
}): Promise<{ mediaInfo: unknown; requests: number; bytesRead: number }> {
	const { size, readChunk } = options;
	const mediaInfoPath = options.mediaInfoPath ?? nativeMediaInfo;
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	if (
		!Number.isSafeInteger(size) ||
		size <= 0 ||
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs <= 0 ||
		timeoutMs > MAX_TIMEOUT_MS
	)
		throw new MediaInfoRangeError("LIMIT");
	if (!isAbsolute(mediaInfoPath) || mediaInfoPath.includes("\0"))
		throw new MediaInfoRangeError("PROCESS");

	const stop = new AbortController();
	const signal = options.signal
		? AbortSignal.any([options.signal, stop.signal])
		: stop.signal;
	signal.throwIfAborted();
	const child = spawn(
		mediaInfoPath,
		["--Output=JSON", "--Full", "--RangeBytes", String(size)],
		{
			stdio: ["pipe", "pipe", "ignore"],
			env: {},
			signal,
			killSignal: "SIGKILL",
		},
	);
	const childStopped = new AbortController();
	const readSignal = AbortSignal.any([signal, childStopped.signal]);
	let processFailed = false;
	child.on("error", () => {
		processFailed = true;
	});
	child.stdin.on("error", () => {
		processFailed = true;
	});
	const closed = new Promise<number | null>((resolve) => {
		child.once("close", (code) => {
			childStopped.abort(new MediaInfoRangeError("PROCESS"));
			resolve(code);
		});
	});
	const timer = setTimeout(
		() => stop.abort(new MediaInfoRangeError("TIMEOUT")),
		timeoutMs,
	).unref();
	const output = new MediaInfoOutput(child.stdout);
	let requests = 0;
	let bytesRead = 0;
	try {
		for (;;) {
			const header = await output.header();
			signal.throwIfAborted();
			const result = /^J ([1-9][0-9]{0,6})$/u.exec(header);
			if (result) {
				const length = Number(result[1]);
				if (length > MAX_JSON_BYTES) throw new MediaInfoRangeError("LIMIT");
				if (!requests) throw new MediaInfoRangeError("PROTOCOL");
				child.stdin.end();
				const mediaInfo = await output.json(length);
				if (await output.hasBytes()) throw new MediaInfoRangeError("PROTOCOL");
				if ((await closed) !== 0 || processFailed)
					throw new MediaInfoRangeError("PROCESS");
				signal.throwIfAborted();
				return { mediaInfo, requests, bytesRead };
			}

			const request = /^R (0|[1-9][0-9]{0,15}) ([1-9][0-9]{0,4})$/u.exec(
				header,
			);
			if (!request) throw new MediaInfoRangeError("PROTOCOL");
			const offset = Number(request[1]);
			const length = Number(request[2]);
			if (
				!Number.isSafeInteger(offset) ||
				length > CHUNK_BYTES ||
				offset > size - length
			)
				throw new MediaInfoRangeError("PROTOCOL");
			if (++requests > MAX_REQUESTS || length > MAX_BYTES - bytesRead)
				throw new MediaInfoRangeError("LIMIT");
			const bytes = await readUntilStopped(
				readChunk,
				offset,
				length,
				readSignal,
			);
			if (!isUint8Array(bytes) || bytes.byteLength !== length)
				throw new MediaInfoRangeError("PROTOCOL");
			bytesRead += length;
			await reply(child.stdin, bytes);
		}
	} catch (error) {
		signal.throwIfAborted();
		if (child.pid === undefined) throw new MediaInfoRangeError("PROCESS");
		throw error;
	} finally {
		clearTimeout(timer);
		if (child.exitCode === null && child.signalCode === null)
			stop.abort(new MediaInfoRangeError("PROCESS"));
		await closed;
	}
}
