import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

// Caption edits and subject-protection previews compare evidence synchronously.
// Avoid importing the Node crypto polyfill and its runtime code generation.
export function editingSha256(text: string): string {
	return bytesToHex(sha256(new TextEncoder().encode(text)));
}
