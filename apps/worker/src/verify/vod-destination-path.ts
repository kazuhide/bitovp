import { createFilenameMatcher, type ExpectedMuxing } from "@bitovp/core";

export const PER_TITLE_PATH_VARIABLE = /\{(uuid|bitrate|height|width)\}/;

/** Match an object's directory using the provenance of the VOD output path. */
export function vodDestinationPath(path: string, perTitle: boolean) {
	const pattern = path === "" || path.endsWith("/") ? path : `${path}/`;
	const firstVariable = perTitle ? PER_TITLE_PATH_VARIABLE.exec(pattern) : null;
	if (!firstVariable) {
		return {
			prefix: pattern,
			directoryOf: (key: string) =>
				key.startsWith(pattern) ? pattern : undefined,
		};
	}
	const boundVariables = new Set<string>();
	const source = pattern
		.split(PER_TITLE_PATH_VARIABLE)
		.map((part, index) => {
			if (index % 2 === 0) return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			if (boundVariables.has(part)) return `\\k<${part}>`;
			boundVariables.add(part);
			const value = part === "uuid" ? "[^/{}]+" : "[0-9]+";
			// Keep an explicit placeholder match for the legacy listing diagnostic.
			return `(?<${part}>${value}|\\{${part}\\})`;
		})
		.join("");
	const matcher = new RegExp(`^${source}`);
	return {
		prefix: pattern.slice(0, firstVariable.index),
		directoryOf: (key: string, includeUnexpanded = false) => {
			const match = matcher.exec(key);
			if (!match) return undefined;
			const wroteTemplate = match
				.slice(1)
				.some((value) => PER_TITLE_PATH_VARIABLE.test(value));
			return includeUnexpanded || !wroteTemplate ? match[0] : undefined;
		},
	};
}

export function segmentPathMatcher(
	muxing: ExpectedMuxing,
): ((relativeKey: string) => boolean) | undefined {
	if (!muxing.segmentNaming) return undefined;
	const match = createFilenameMatcher(muxing.segmentNaming, {
		policyTokens: true,
		randomTokens: muxing.segmentNamingIsTemplate === true,
	});
	return (relativeKey) => match(relativeKey) === "MATCH";
}

export function initPathMatcher(
	muxing: ExpectedMuxing,
): ((relativeKey: string) => boolean) | undefined {
	if (muxing.initSegmentNameTemplate) {
		const match = createFilenameMatcher(muxing.initSegmentNameTemplate, {
			policyTokens: false,
			randomTokens: true,
		});
		return (relativeKey) => match(relativeKey) === "MATCH";
	}
	const name = muxing.initSegment;
	return name ? (relativeKey) => relativeKey === name : undefined;
}
