import type { RequestListener } from "node:http";

export const installedFileQcObject: Readonly<{
	bucket: string;
	key: string;
	versionId: string;
	etag: string;
	accessKeyId: string;
	endpoint: string;
	hostname: string;
}>;

export const installedFileQcInput: typeof installedFileQcObject;

export function installedObjectHandler(
	objects: ReadonlyMap<string, { key: string; bytes: Buffer; etag: string }>,
): RequestListener;
