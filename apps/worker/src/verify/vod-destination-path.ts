import {
	createFilenameMatcher,
	type ExpectedMuxing,
	isFileOnlyMuxingKind,
	type PathPattern,
} from "@bitovp/core";

export const PER_TITLE_PATH_VARIABLE = /\{(uuid|bitrate|height|width)\}/;

/** Match an object's directory using the provenance of the VOD output path. */
export function vodDestinationPath(path: string, mode: boolean | "uuid") {
	const pattern = path === "" || path.endsWith("/") ? path : `${path}/`;
	const variable = mode === "uuid" ? /\{(uuid)\}/ : PER_TITLE_PATH_VARIABLE;
	const firstVariable = mode ? variable.exec(pattern) : null;
	if (!firstVariable) {
		return {
			prefix: pattern,
			directoryOf: (key: string) =>
				key.startsWith(pattern) ? pattern : undefined,
		};
	}
	const boundVariables = new Set<string>();
	const source = pattern
		.split(variable)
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

/** Only a standalone output explicitly marked as templated can expand a
 * UUID outside Per-Title. A captured RESULT directory is already resolved. */
export function muxingDestinationPath(path: string, muxing?: ExpectedMuxing) {
	const standalone =
		muxing?.dir.templated &&
		muxing.dir.pattern === path &&
		isFileOnlyMuxingKind(muxing.container);
	return vodDestinationPath(
		path,
		muxing?.perTitle || (standalone ? "uuid" : false),
	);
}

/** Image numbering is a filename policy. It never applies to a watch prefix. */
export function imagePathMatcher(dir: PathPattern, filename: string) {
	const { directoryOf } = vodDestinationPath(dir.pattern, dir.templated);
	const matches = createFilenameMatcher(filename, {
		policyTokens: true,
		randomTokens: false,
	});
	return (key: string) => {
		const folder = directoryOf(key);
		return (
			folder !== undefined && matches(key.slice(folder.length)) === "MATCH"
		);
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
