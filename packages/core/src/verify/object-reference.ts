/** Construct a URL from an object key without treating literal percent tokens as escapes. */
export function storageObjectUrl(root: URL, key: string): URL {
	return new URL(
		key.replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/"),
		root,
	);
}

/** Resolve one URI and decode its object key once; malformed escapes remain unverified. */
export function referencedObjectKey(
	reference: string,
	playlist: URL,
	root: URL,
): string | undefined {
	try {
		const resolved = new URL(reference, playlist);
		if (
			resolved.origin !== root.origin ||
			!resolved.pathname.startsWith(root.pathname) ||
			resolved.username ||
			resolved.password
		)
			return undefined;
		return decodeURIComponent(resolved.pathname.slice(root.pathname.length));
	} catch {
		return undefined;
	}
}
