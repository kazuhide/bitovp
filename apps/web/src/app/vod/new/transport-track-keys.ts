import type { WizardMuxing } from "./build-plan";

/** Keep a PID on its track when the wizard rekeys the rendition. */
export function remapTransportTrackKeys<
	T extends Pick<WizardMuxing, "tsConfiguration" | "broadcastTsConfiguration">,
>(muxing: T, names: ReadonlyMap<string, string | undefined>): T {
	function rename<T extends { streamPids?: Record<string, number> }>(
		configuration: T | undefined,
	): T | undefined {
		if (!configuration?.streamPids) return configuration;
		const assignments = Object.entries(configuration.streamPids);
		if (!assignments.some(([key]) => names.has(key))) return configuration;
		const moved = assignments.flatMap(([key, pid]) => {
			const name = names.has(key) ? names.get(key) : key;
			return name === undefined ? [] : [[name, pid] as const];
		});
		const next = {
			...configuration,
			streamPids: moved.length ? Object.fromEntries(moved) : undefined,
		};
		return Object.values(next).some((value) => value !== undefined)
			? next
			: undefined;
	}
	const tsConfiguration = rename(muxing.tsConfiguration);
	const broadcastTsConfiguration = rename(muxing.broadcastTsConfiguration);
	if (
		tsConfiguration === muxing.tsConfiguration &&
		broadcastTsConfiguration === muxing.broadcastTsConfiguration
	)
		return muxing;
	return { ...muxing, tsConfiguration, broadcastTsConfiguration };
}
