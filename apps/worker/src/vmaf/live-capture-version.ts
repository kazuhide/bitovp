import type {
	ObjectIdentity,
	ObjectStorageBrowser,
	ObjectVersion,
	StorageObject,
} from "@bitovp/storage";

export type PinnedRead = { expect: ObjectVersion; expectSize: number };
export type FrozenObject = {
	key: string;
	number?: number;
	lastModified?: string;
	pinned?: PinnedRead;
};

function comparableEtag(tag?: string) {
	// Azure LIST may omit the HTTP quotes. Never change the HEAD selector sent to GET.
	return tag?.replace(/^"([^"]+)"$/, "$1");
}

/** Content length and Last-Modified alone cannot identify a same-size overwrite. */
export function pinObject(head: ObjectIdentity): PinnedRead | undefined {
	if (!Number.isSafeInteger(head.size) || head.size <= 0)
		throw Error("Live capture object is empty or has an invalid size");
	const expect: ObjectVersion = {};
	if (head.generation !== undefined) {
		// The GCS SDK converts the selector to a number internally.
		if (
			!/^[1-9]\d*$/.test(head.generation) ||
			!Number.isSafeInteger(Number(head.generation))
		)
			throw Error("Live capture object generation is not exactly addressable");
		expect.generation = head.generation;
	}
	// A single strong tag can contain commas within its quotes. Some
	// providers return bare tokens. Reject lists and wildcard conditions.
	const etag = head.etag;
	if (
		etag &&
		(/^"[\x21\x23-\x7e\x80-\xff]*"(?![\s\S])/u.test(etag) ||
			(etag !== "*" &&
				!etag.startsWith("W/") &&
				/^[\x21\x23-\x2b\x2d-\x7e\x80-\xff]+(?![\s\S])/u.test(etag)))
	)
		expect.etag = etag;
	if (head.versionId?.trim() && head.versionId !== "null")
		expect.versionId = head.versionId;
	if (!Object.keys(expect).length) return undefined;
	return { expect, expectSize: head.size };
}

/** Pin both the listing used for wall-clock selection and the later GET. */
export async function freezeObject(
	browser: ObjectStorageBrowser,
	bucket: string,
	listed: StorageObject | undefined,
	key: string,
	number?: number,
	admitted = false,
): Promise<FrozenObject> {
	const head = await browser.headObject?.({ bucket, key });
	const pinned = head ? pinObject(head) : undefined;
	// Without a listing ETag, HEAD must itself establish a dated version.
	// Otherwise a replacement after LIST can inherit the older timestamp.
	if (
		admitted &&
		(!pinned || (!head?.lastModified && (!listed?.etag || !pinned.expect.etag)))
	)
		throw Error("Live capture cannot pin the admitted object for reading");
	if (
		head &&
		listed &&
		(listed.size !== head.size ||
			(listed.etag &&
				comparableEtag(listed.etag) !== comparableEtag(head.etag)) ||
			(listed.lastModified &&
				head.lastModified &&
				Date.parse(listed.lastModified) !== Date.parse(head.lastModified)))
	) {
		throw Error("Live capture object changed between listing and selection");
	}
	return {
		key,
		number,
		lastModified: head?.lastModified ?? listed?.lastModified,
		pinned,
	};
}

/** An exact version GET can succeed while the current object has been replaced. */
export async function verifyCurrent(
	browser: ObjectStorageBrowser,
	bucket: string,
	object: FrozenObject,
) {
	if (!object.pinned) return;
	const head = await browser.headObject?.({ bucket, key: object.key });
	const current = head && pinObject(head);
	const { expect, expectSize } = object.pinned;
	if (
		!current ||
		current.expectSize !== expectSize ||
		current.expect.versionId !== expect.versionId ||
		current.expect.generation !== expect.generation ||
		current.expect.etag !== expect.etag ||
		(object.lastModified &&
			head?.lastModified &&
			Date.parse(object.lastModified) !== Date.parse(head.lastModified))
	) {
		throw Error("Live capture object changed during download");
	}
}
