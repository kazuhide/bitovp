export const fileQcModes = ["FULL", "FAST_STRUCTURAL"] as const;

export function isFastStructuralFileQcProvider(provider: unknown): boolean {
	return provider === "AWS_S3" || provider === "GENERIC_S3";
}

export function isFastStructuralFileQcKey(key: string): boolean {
	return /\.(?:mov|mp4)$/iu.test(key);
}

export type FileQcFastStructuralAcquisition = {
	bytesTransferred: number;
	requests: { head: number; range: number };
	tools: { ffprobeVersion: string; mediaInfoVersion: string };
};

function hasOnlyKeys(
	value: unknown,
	keys: readonly string[],
): value is Record<string, unknown> {
	return (
		!!value &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		Object.keys(value).length === keys.length &&
		keys.every((key) => Object.hasOwn(value, key))
	);
}

function atLeast(value: unknown, minimum: number): value is number {
	return (
		typeof value === "number" && Number.isSafeInteger(value) && value >= minimum
	);
}

/** Native build versions contain no URLs, paths or diagnostic text. */
export function isFileQcInspectionToolVersion(value: unknown): value is string {
	return typeof value === "string" && /^[\w.][\w.+-]{0,119}$/u.test(value);
}

export function parseFileQcFastStructuralAcquisition(
	value: unknown,
): FileQcFastStructuralAcquisition | null {
	if (!hasOnlyKeys(value, ["bytesTransferred", "requests", "tools"]))
		return null;
	const { bytesTransferred, requests, tools } = value;
	if (
		!atLeast(bytesTransferred, 1) ||
		!hasOnlyKeys(requests, ["head", "range"]) ||
		!atLeast(requests.head, 0) ||
		!atLeast(requests.range, 1) ||
		!hasOnlyKeys(tools, ["ffprobeVersion", "mediaInfoVersion"]) ||
		!isFileQcInspectionToolVersion(tools.ffprobeVersion) ||
		!isFileQcInspectionToolVersion(tools.mediaInfoVersion)
	)
		return null;
	return {
		bytesTransferred,
		requests: { head: requests.head, range: requests.range },
		tools: {
			ffprobeVersion: tools.ffprobeVersion,
			mediaInfoVersion: tools.mediaInfoVersion,
		},
	};
}
