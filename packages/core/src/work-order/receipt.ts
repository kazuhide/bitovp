import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

/** Preserve the tab's original SHA-256 binding while allowing a storage
 * snapshot to be reconciled synchronously, without another browser read. */
export function workOrderAttemptFingerprint(
	storageKey: string,
	seed: string,
	attempt: string,
) {
	const payload = JSON.stringify([storageKey, JSON.stringify([seed, attempt])]);
	return bytesToHex(sha256(new TextEncoder().encode(payload)));
}
