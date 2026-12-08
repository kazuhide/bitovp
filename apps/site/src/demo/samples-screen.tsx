import { SAMPLE_PRESET_FAMILIES, SAMPLE_PRESETS } from "@bitovp/core/presets";
import { PresetGallery } from "@/app/presets/preset-gallery";
import { useT } from "@/lib/i18n/context";

export default function DemoSamples() {
	const { t } = useT();
	return (
		<div className="space-y-6">
			<h1 className="font-semibold text-2xl text-zinc-100">
				{t("pageTitles.presets")}
			</h1>
			<PresetGallery
				families={SAMPLE_PRESET_FAMILIES}
				presets={SAMPLE_PRESETS}
			/>
		</div>
	);
}
