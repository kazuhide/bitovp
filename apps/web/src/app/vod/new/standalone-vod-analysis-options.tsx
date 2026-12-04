"use client";

import type { StandaloneVodAnalysis } from "@bitovp/core";
import { useId } from "react";
import { Field } from "@/components/ui/field";
import { InfoHint } from "@/components/ui/info-hint";
import { SelectNative, Textarea } from "@/components/ui/input";
import { useVodClippingEnabled } from "@/lib/feature-flags/context";
import type { MessageKey } from "@/lib/i18n";
import { useT } from "@/lib/i18n/context";

export const STANDALONE_ANALYSIS_MODES: Record<
	StandaloneVodAnalysis["mode"],
	{ label: MessageKey; help: MessageKey }
> = {
	ANALYSIS: {
		label: "wizard.standaloneVodAnalysisOnly",
		help: "wizard.standaloneVodAnalysisOnlyHelp",
	},
	PREPARE_CLIPS: {
		label: "wizard.standaloneVodAnalysisPrepare",
		help: "wizard.standaloneVodAnalysisPrepareHelp",
	},
	GENERATE_CLIPS: {
		label: "wizard.standaloneVodAnalysisGenerate",
		help: "wizard.standaloneVodAnalysisGenerateHelp",
	},
};

export function StandaloneVodAnalysisOptions({
	value,
	onChange,
	canEnable = true,
}: {
	value?: StandaloneVodAnalysis;
	onChange: (value?: StandaloneVodAnalysis) => void;
	canEnable?: boolean;
}) {
	const { t } = useT();
	const enabled = useVodClippingEnabled() && canEnable;
	const controlId = useId();
	if (!enabled && !value) return null;
	const label = t("wizard.enableStandaloneVodAnalysis");
	return (
		<div className="space-y-2">
			<div className="flex items-center gap-1">
				<label
					htmlFor={controlId}
					className="flex items-center gap-2 text-xs text-zinc-300"
				>
					<input
						id={controlId}
						type="checkbox"
						className="h-3.5 w-3.5 accent-emerald-600"
						checked={value !== undefined}
						onChange={(event) =>
							onChange(event.target.checked ? { mode: "ANALYSIS" } : undefined)
						}
					/>
					{label}
				</label>
				<InfoHint
					labelFor={label}
					text={t("wizard.standaloneVodAnalysisHelp")}
				/>
			</div>
			{value && enabled ? (
				<div className="space-y-3 pl-6">
					<Field
						label={t("wizard.standaloneVodAnalysisMode")}
						htmlFor={`${controlId}-mode`}
						help={
							<dl className="space-y-2">
								{Object.values(STANDALONE_ANALYSIS_MODES).map(
									({ label, help }) => (
										<div key={label}>
											<dt className="font-medium">{t(label)}</dt>
											<dd>{t(help)}</dd>
										</div>
									),
								)}
							</dl>
						}
					>
						<SelectNative
							id={`${controlId}-mode`}
							className="max-w-full sm:w-64"
							value={value.mode}
							onChange={(event) => {
								const mode = event.target.value;
								if (mode === "GENERATE_CLIPS")
									onChange({ mode, prompt: "", subtitles: false });
								else if (mode === "ANALYSIS" || mode === "PREPARE_CLIPS")
									onChange({ mode });
							}}
						>
							{Object.entries(STANDALONE_ANALYSIS_MODES).map(
								([mode, { label }]) => (
									<option key={mode} value={mode}>
										{t(label)}
									</option>
								),
							)}
						</SelectNative>
					</Field>
					{value.mode === "GENERATE_CLIPS" ? (
						<>
							<Field
								label={t("wizard.standaloneVodAnalysisPrompt")}
								htmlFor={`${controlId}-prompt`}
							>
								<Textarea
									id={`${controlId}-prompt`}
									rows={3}
									maxLength={4000}
									value={value.prompt}
									onChange={(event) =>
										onChange({ ...value, prompt: event.target.value })
									}
								/>
							</Field>
							<label className="flex items-center gap-2 text-xs text-zinc-300">
								<input
									type="checkbox"
									className="h-3.5 w-3.5 accent-emerald-600"
									checked={value.subtitles}
									onChange={(event) =>
										onChange({ ...value, subtitles: event.target.checked })
									}
								/>
								{t("wizard.standaloneVodAnalysisSubtitles")}
							</label>
						</>
					) : null}
				</div>
			) : null}
		</div>
	);
}
