import { SAMPLE_PRESET_FAMILIES, SAMPLE_PRESETS } from "@bitovp/core/presets";
import { PresetGallery } from "@/app/presets/preset-gallery";
import { sampleSearchTerms } from "@/app/presets/sample-search";
import { useT } from "@/lib/i18n/context";
import { messagesFor } from "@/lib/i18n/messages";

export default function DemoSamples() {
	const { t, locale } = useT();
	return (
		<div className="space-y-6">
			<h1 className="font-semibold text-2xl text-zinc-100">
				{t("pageTitles.presets")}
			</h1>
			<p className="text-sm text-zinc-400">{t("liveEvaluation.demo")}</p>
			<PresetGallery
				alternativeTerms={sampleSearchTerms(
					SAMPLE_PRESETS,
					messagesFor(locale === "ja" ? "en" : "ja"),
				)}
				families={SAMPLE_PRESET_FAMILIES}
				presets={SAMPLE_PRESETS}
			/>
		</div>
	);
}
