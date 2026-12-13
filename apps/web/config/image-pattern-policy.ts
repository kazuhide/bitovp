import type { NextConfig } from "next";

type PatternOption = "remotePatterns" | "localPatterns";

export class UnsupportedImagePatternError extends TypeError {
	readonly code = "ERR_UNSUPPORTED_NEXT_IMAGE_PATTERNS";

	constructor(option: PatternOption) {
		super(
			`Unsupported images.${option} entry. Use a literal path or a named directory ending in /**. Remote entries require HTTPS, a literal hostname and empty port and search.`,
		);
		this.name = "UnsupportedImagePatternError";
	}
}

// Next compiles hostname and pathname with its own vendored matcher.
// Accept only plain path segments and a single optional terminal globstar.
function supportedPath(value: unknown): boolean {
	if (typeof value !== "string" || !value.startsWith("/") || value.length > 512)
		return false;
	const parts = value.slice(1).split("/");
	if (parts.at(-1) === "**") parts.pop();
	return (
		parts.length > 0 &&
		parts.every((part) => /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part))
	);
}

function supportedPattern(value: unknown, option: PatternOption) {
	if (
		!value ||
		typeof value !== "object" ||
		!("pathname" in value) ||
		!supportedPath(value.pathname)
	)
		return false;
	if (option === "localPatterns") return true;
	if (
		!("hostname" in value) ||
		typeof value.hostname !== "string" ||
		value.hostname.length > 253
	)
		return false;
	const labels = value.hostname.split(".");
	return (
		labels.length >= 2 &&
		labels.every((label) =>
			/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label),
		) &&
		/^[a-z]{2,63}$/.test(labels.at(-1) ?? "") &&
		"protocol" in value &&
		value.protocol === "https" &&
		"port" in value &&
		value.port === "" &&
		"search" in value &&
		value.search === ""
	);
}

export function assertSupportedImagePatterns(
	config: Pick<NextConfig, "images">,
): void {
	for (const option of ["remotePatterns", "localPatterns"] as const) {
		const patterns = config.images?.[option];
		if (
			patterns !== undefined &&
			(!Array.isArray(patterns) ||
				!patterns.every((pattern) => supportedPattern(pattern, option)))
		) {
			throw new UnsupportedImagePatternError(option);
		}
	}
}
