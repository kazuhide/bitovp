import type { SamplePreset } from "@bitovp/core/presets";
import { type Messages, translate } from "@/lib/i18n/runtime";
import {
	presetDescriptionKey,
	presetFamilyKey,
	presetTitleKey,
} from "@/lib/preset-copy";
import { LIVE_PRESETS } from "../live/new/live-presets";

export const liveSamples = LIVE_PRESETS.map((name) => ({
	name,
	family: "live" as const,
}));
// The C4 sample demonstrates the literal placeholder tokens.
export const C4_TOKENS = {
	height: "{height}",
	bitrate: "{bitrate}",
	uuid: "{uuid}",
};

/** Only translated search terms, never the other locale's message catalogue. */
export function sampleSearchTerms(
	presets: SamplePreset[],
	messages: Messages,
): Record<string, string[]> {
	return Object.fromEntries(
		[...liveSamples, ...presets].map(({ name, family }) => [
			name,
			[
				translate(messages, presetTitleKey(name)),
				translate(messages, presetDescriptionKey(name), C4_TOKENS),
				translate(messages, presetFamilyKey(family)),
			],
		]),
	);
}
