/** English is the default analysis output; requested translations are additional. */
export function sceneAnalysisLocales(
	additionalLanguages: readonly string[] = [],
): string[] {
	return [...new Set([...additionalLanguages, "en"])];
}

/** The base asset description is English. Translations add their language
 * immediately before the last extension of the leaf name. */
export function sceneAnalysisFilename(
	filename: string,
	locale: string,
): string {
	if (locale === "en") return filename;
	const dot = filename.lastIndexOf(".");
	const split = dot > filename.lastIndexOf("/") ? dot : filename.length;
	return `${filename.slice(0, split)}_${locale}${filename.slice(split)}`;
}
