import { sha256 as digest } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

export function synchronousSha256(value: string) {
	return bytesToHex(digest(new TextEncoder().encode(value)));
}

export function canonicalJson(value: unknown): string {
	const normalized: unknown = JSON.parse(JSON.stringify(value));
	const sort = (node: unknown): unknown => {
		if (Array.isArray(node)) return node.map(sort);
		if (node !== null && typeof node === "object")
			return Object.fromEntries(
				Object.entries(node)
					.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
					.map(([key, entry]) => [key, sort(entry)]),
			);
		return node;
	};
	return JSON.stringify(sort(normalized));
}

export async function sha256(value: string) {
	const bytes = new TextEncoder().encode(value);
	return Array.from(
		new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
		(byte) => byte.toString(16).padStart(2, "0"),
	).join("");
}

export function creationIntentDigest(intent: unknown) {
	return sha256(canonicalJson(intent));
}
