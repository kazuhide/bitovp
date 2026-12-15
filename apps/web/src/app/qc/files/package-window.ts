export type PackageWindow = {
	expectedUs: number;
	startUs: number;
	durationUs: number;
	available: number;
	from: number;
	until: number;
};
export function inspectWindow(w: PackageWindow) {
	if (!Object.values(w).every((n) => Number.isSafeInteger(n) && n >= 0))
		return "range";
	if (w.expectedUs !== w.startUs) return "timeline";
	if (!w.durationUs) return "duration";
	if (!w.available) return "empty";
	if (w.from >= w.until || w.until > w.available) return "range";
	return "valid";
}
