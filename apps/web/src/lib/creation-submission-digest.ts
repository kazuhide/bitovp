import { canonicalJson } from "@bitovp/core";

export { canonicalJson, synchronousSha256 } from "@bitovp/core";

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
