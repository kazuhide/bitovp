// Decode incrementally so a large chunk never adds a second full-size buffer.
const DECODE_CHUNK_BYTES = 4096;

export function createLineReader(
	maxLength: number,
	onLine: (line: string, terminated: boolean) => void,
	onDrop: (prefix: string) => void,
) {
	const decoder = new TextDecoder();
	let pending = "";
	let discarding = false;
	let decodingBytes = false;

	function accept(text: string): void {
		for (let offset = 0; offset < text.length; ) {
			const newline = text.indexOf("\n", offset);
			const end = newline < 0 ? text.length : newline;
			if (!discarding) {
				if (pending.length + end - offset > maxLength) {
					const prefix = (
						pending.slice(0, 128) +
						text.slice(offset, Math.min(end, offset + 128))
					).slice(0, 128);
					pending = "";
					discarding = true;
					onDrop(prefix);
				} else {
					pending += text.slice(offset, end);
				}
			}
			if (newline < 0) break;

			if (!discarding) onLine(pending.replace(/\r$/u, ""), true);
			pending = "";
			discarding = false;
			offset = newline + 1;
		}
	}

	function flushBytes(): void {
		if (decodingBytes) accept(decoder.decode());
		decodingBytes = false;
	}

	return {
		write(chunk: string | Uint8Array): void {
			if (typeof chunk === "string") {
				flushBytes();
				accept(chunk);
				return;
			}
			decodingBytes = true;
			for (
				let offset = 0;
				offset < chunk.length;
				offset += DECODE_CHUNK_BYTES
			) {
				accept(
					decoder.decode(chunk.subarray(offset, offset + DECODE_CHUNK_BYTES), {
						stream: true,
					}),
				);
			}
		},
		finish(): void {
			flushBytes();
			if (!discarding && pending) onLine(pending.replace(/\r$/u, ""), false);
			pending = "";
		},
	};
}
