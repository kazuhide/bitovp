/** Bitmovin aliases (e.g. STABLE or BETA) cannot prove a minimum version offline. */
export function liveEncoderSupports2295(version: string): boolean | undefined {
	if (!/^\d+\.\d+\.\d+$/.test(version)) return undefined;
	const parts = version.split(".").map(Number);
	if (!parts.every(Number.isSafeInteger)) return undefined;
	const [major, minor] = parts as [number, number, number];
	return major > 2 || (major === 2 && minor >= 295);
}
