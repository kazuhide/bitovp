export const PER_TITLE_PATH_VARIABLE = /\{(?:uuid|bitrate|height|width)\}/;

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
	const source = pattern
		.split(PER_TITLE_PATH_VARIABLE)
		.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
		.join("[^/]+");
	const matcher = new RegExp(`^${source}`);
	return {
		prefix: pattern.slice(0, firstVariable.index),
		directoryOf: (key: string) => matcher.exec(key)?.[0],
	};
}
