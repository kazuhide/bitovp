import {
	type ObjectIdentity,
	type ObjectStorageBrowser,
	type StorageObject,
	UnsupportedBrowseError,
} from "./types";

export type WatchPollIdentity = { size: bigint; mtimeMs: number };

// Keep HEAD and LIST distinct: only the original HEAD version selectors
// may be used to pin a conditional reference download.
export type WatchObjectIdentity = ObjectIdentity & {
	pollListing?: StorageObject | null;
};

function readStamp(object: ObjectIdentity) {
	const modified = Date.parse(object.lastModified ?? "");
	return Number.isSafeInteger(object.size) &&
		object.size > 0 &&
		Number.isSafeInteger(modified) &&
		modified > 0
		? modified
		: null;
}

function sameSecond(head: number, listed: number) {
	return head % 1000 === 0 && listed >= head && listed - head < 1000;
}

/** The S3 XML API can preserve fractional seconds in ListObjectsV2 but
 * return only a whole-second Last-Modified header in HeadObject. Verify
 * with one exact-key lookup on the same browser and deadline. Even a .000
 * observation could have been replaced later within the same second. */
export async function readWatchObject(
	browser: Pick<ObjectStorageBrowser, "headObject" | "listObjects">,
	{
		bucket,
		key,
		signal,
		provider,
		poll,
	}: {
		bucket: string;
		key: string;
		signal?: AbortSignal;
		provider: string;
		poll?: WatchPollIdentity;
	},
): Promise<WatchObjectIdentity> {
	signal?.throwIfAborted();
	if (!browser.headObject)
		throw new UnsupportedBrowseError("Storage HEAD unavailable");
	const head = await browser.headObject({ bucket, key, signal });
	signal?.throwIfAborted();
	if (!poll || provider === "GCS_SERVICE_ACCOUNT" || provider === "AZURE_BLOB")
		return head;
	const modified = readStamp(head);
	if (
		modified === null ||
		BigInt(head.size) !== poll.size ||
		!sameSecond(modified, poll.mtimeMs)
	)
		return head;
	const listing = await browser.listObjects({
		bucket,
		prefix: key,
		recursive: true,
		limit: 2,
		signal,
		includeEtag: true,
	});
	signal?.throwIfAborted();
	const exact = listing.objects.filter((item) => item.key === key);
	return { ...head, pollListing: exact.length === 1 ? exact[0] : null };
}

export function compareWatchPoll(
	poll: WatchPollIdentity,
	key: string,
	current: WatchObjectIdentity,
): "match" | "unverified" | "changed" {
	const modified = readStamp(current);
	if (modified === null) return "unverified";
	if (BigInt(current.size) !== poll.size) return "changed";
	const listed = current.pollListing;
	if (listed === undefined)
		return modified === poll.mtimeMs ? "match" : "changed";
	if (!listed || listed.key !== key || !sameSecond(modified, poll.mtimeMs))
		return "unverified";
	const precise = readStamp(listed);
	if (precise === null) return "unverified";
	if (
		listed.etag &&
		current.etag &&
		listed.etag.replace(/^"(.+)"$/, "$1") !==
			current.etag.replace(/^"(.+)"$/, "$1")
	)
		return "changed";
	return BigInt(listed.size) === poll.size && precise === poll.mtimeMs
		? "match"
		: "changed";
}
