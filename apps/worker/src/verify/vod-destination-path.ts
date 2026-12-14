import {
	createFilenameMatcher,
	createResultDirectoryMatcher,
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
	if (!mode || !firstVariable) {
		return {
			prefix: pattern,
			directoryOf: (key: string) =>
				key.startsWith(pattern) ? pattern : undefined,
		};
	}
	const match = createResultDirectoryMatcher(pattern, mode);
	const components = pattern.split("/").length - 1;
	return {
		prefix: pattern.slice(0, firstVariable.index),
		directoryOf: (key: string, includeUnexpanded = false) => {
			let end = 0;
			for (let i = 0; i < components; i++) {
				end = key.indexOf("/", end) + 1;
				if (!end) return undefined;
			}
			const directory = key.slice(0, end);
			const result = match(directory, includeUnexpanded);
			if (result === "UNVERIFIED")
				throw new Error("Could not verify VOD result directory");
			return result === "MATCH" ? directory : undefined;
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

/** Thumbnail positions can contain a fractional second (for example 25_5).
 * Sprite indices are integers. Both policies apply only to the filename. */
export function imagePathMatcher(
	dir: PathPattern,
	filename: string,
	kind: "thumbnail" | "sprite",
) {
	const { directoryOf } = vodDestinationPath(dir.pattern, dir.templated);
	const matches = createFilenameMatcher(filename, {
		policyTokens: true,
		randomTokens: false,
		thumbnailPosition: kind === "thumbnail",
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
