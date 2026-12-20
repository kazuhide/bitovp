"use client";

import type { EncodingPlan, StandaloneVodAnalysis } from "@bitovp/core";
import type { Locale, MessageKey } from "@/lib/i18n";
import { type Translator, useT } from "@/lib/i18n/context";
import type { WizardState } from "./build-plan";
import { muxingFieldLabel } from "./muxings-section";
import type { MuxingFormTarget, PlanEvaluation } from "./plan-preview";
import { STANDALONE_ANALYSIS_MODES } from "./standalone-vod-analysis-options";

type PlanFormCheck = {
	step: number;
	message: string;
	muxing?: MuxingFormTarget;
	fieldId?: string;
};

const sources = new Set([
	"inputs",
	"ingest",
	"sourceFiles",
	"fileStreams",
	"captionStreams",
	"dolbyStreams",
	"hdr10PlusStreams",
	"trimmingStreams",
	"concatenationStreams",
	"audioMixStreams",
]);
const packaging = new Set(["muxings", "drm", "thumbnails", "sprites"]);

// Keep step-only fallbacks for paths that have no visible form control.
function fieldTarget(
	path: readonly PropertyKey[],
	inputFileIndex?: number,
): string | undefined {
	const [root, index, key] = path;
	if (root === "name") return "wz-name";
	if (root === "intakeQc") return "wz-input-qc";
	if (root === "bitmovin") {
		if (index === "accountId") return "wz-account";
		if (index === "cloudRegion") return "wz-region";
		if (index === "encoderVersion") return "wz-version";
	}
	if (typeof index !== "number") return;
	if (root === "supplements") return `wz-supplement-${index}`;
	if (root === "keyframes" && (key === "key" || key === "time"))
		return `wz-kf-${index}-${key}`;
	if (root === "ingest" && key === "inputPath" && inputFileIndex !== undefined)
		return `wz-in-${inputFileIndex}-path`;
	if (root === "inputs" && inputFileIndex === undefined) return;
	if (root !== "inputs" && root !== "outputs" && root !== "deliveryMirrors")
		return;
	const base =
		root === "inputs"
			? `wz-in-${inputFileIndex}`
			: root === "deliveryMirrors"
				? `wz-mirror-${index}`
				: index === 0
					? "wz-out"
					: `wz-mirror-${index - 1}`;
	if (key === "bucket" || key === "container" || key === "host")
		return `${base}-bucket`;
	if (key === "basePath" || key === "path") return `${base}-path`;
	if (key === "credentialId") return `${base}-cred`;
}

function fieldLocation(
	path: readonly PropertyKey[],
	fileLayout: boolean,
	fileFlow: boolean,
	state: WizardState,
): [step: number, label?: MessageKey] {
	const [root, , field] = path;
	if (root === "intakeQc") return [1];
	if (root === "name") return [0, "wizard.jobName"];
	if (root === "bitmovin") {
		if (path[1] === "accountId") return [0, "wizard.bitmovinAccount"];
		if (path[1] === "cloudRegion") return [0, "wizard.cloudRegion"];
		if (path[1] === "encoderVersion") return [0, "wizard.encoderVersion"];
		return [5];
	}
	if (root === "keyframes") return [1, "wizard.reviewKeyframes"];
	if (typeof root === "string" && sources.has(root))
		return [
			1,
			field === "credentialId"
				? "wizard.reviewInputLocation"
				: "wizard.inputFiles",
		];
	if (root === "renditions" || root === "filters") return [2];
	if (root === "supplements") {
		const kind =
			typeof path[1] === "number"
				? state.supplements?.[path[1]]?.kind
				: undefined;
		if (kind === "BIF") return [fileFlow ? 3 : 4, "vodSupplements.bif"];
		if (kind === "SCTE35_TRIGGER") return [5, "vodSupplements.scte35Trigger"];
		return [2, "vodSupplements.captionOutputs"];
	}
	if (root === "outputs" || root === "deliveryMirrors")
		return [
			3,
			field === "credentialId" ? "wizard.reviewOutputLocation" : undefined,
		];
	if (typeof root === "string" && packaging.has(root))
		return [fileLayout ? 2 : 4];
	if (root === "manifests") return [6];
	return [5];
}

export function vodFormChecks(
	evaluation: PlanEvaluation,
	state: WizardState,
	fileLayout: boolean,
	fileFlow: boolean,
	t: Translator,
	locale: Locale,
): PlanFormCheck[] {
	const checks: PlanFormCheck[] = [];
	if (!state.accountId)
		checks.push({
			step: 0,
			fieldId: "wz-account",
			message: t("wizard.selectABitmovinAccountInStep1"),
		});
	if (evaluation.ok) return checks;
	const known = new Set<string>();
	for (const issue of evaluation.inputIssues ?? []) {
		const fieldId = fieldTarget(issue.path, issue.inputFileIndex);
		if (fieldId === "wz-account" && !state.accountId) continue;
		const [step, field] = fieldLocation(
			issue.path,
			fileLayout,
			fileFlow,
			state,
		);
		const muxing = issue.muxing;
		const location =
			issue.path[0] === "muxings"
				? [
						muxing?.displayKey ??
							muxing?.key ??
							`muxings[${String(issue.path[1] ?? "")}]`,
						muxingFieldLabel(
							issue.path.slice(2).map(String).join("."),
							locale,
							t,
						),
					]
						.filter(Boolean)
						.join(" · ")
				: undefined;
		const detail =
			issue.path[0] === "ingest" && issue.path[2] === "inputPath"
				? t("wizardVod.pathRequired")
				: (issue.path[0] === "inputs" || issue.path[0] === "outputs") &&
						issue.path[2] === "bucket"
					? t("wizardVod.bucketRequired")
					: location
						? `${location} — ${issue.message}`
						: field === "wizard.reviewInputLocation" ||
								field === "wizard.reviewOutputLocation"
							? t(field)
							: field
								? `${t(field)} — ${issue.message}`
								: issue.message;
		const [root, index] = issue.path;
		const mirror =
			typeof index === "number"
				? root === "outputs" && index > 0
					? index
					: root === "deliveryMirrors"
						? index + 1
						: undefined
				: undefined;
		const row =
			mirror !== undefined
				? `${t("wizard.deliveryMirror")} ${mirror}`
				: issue.inputFileIndex !== undefined && state.inputFiles.length > 1
					? t("wizardX.inputFileN", { n: issue.inputFileIndex + 1 })
					: undefined;
		const message = row ? `${row} — ${detail}` : detail;
		const key = `${step}-${message}`;
		if (!known.has(key)) {
			checks.push({ step, message, muxing, fieldId });
			known.add(key);
		}
	}
	return checks;
}

export function VodReviewFormChecks({
	checks,
	onOpenStep,
}: {
	checks: readonly (PlanFormCheck & { label: string })[];
	onOpenStep: (
		step: number,
		muxing?: MuxingFormTarget,
		fieldId?: string,
	) => void;
}) {
	if (checks.length === 0) return null;

	const byStep = new Map<number, { label: string; issues: PlanFormCheck[] }>();
	for (const check of checks) {
		const group = byStep.get(check.step);
		if (group) group.issues.push(check);
		else byStep.set(check.step, { label: check.label, issues: [check] });
	}

	return (
		<dl className="@min-[27rem]/wizard:grid grid-cols-[max-content_minmax(0,1fr)] divide-y divide-zinc-800 rounded-md border border-zinc-800">
			{[...byStep]
				.sort(([first], [second]) => first - second)
				.map(([step, { label, issues }]) => (
					<div
						key={step}
						className="@min-[27rem]/wizard:grid-cols-subgrid col-span-2 grid min-w-0 gap-x-4 gap-y-1 px-3 py-2"
					>
						<dt className="font-medium text-sm text-zinc-200">{label}</dt>
						<dd className="min-w-0 text-sm text-amber-200">
							<ol
								className={
									issues.length > 1
										? "list-decimal space-y-1 ps-5 marker:text-zinc-400"
										: undefined
								}
							>
								{issues.map(({ message, muxing, fieldId }) => (
									<li key={message}>
										<button
											type="button"
											aria-label={`${label} ${message}`}
											className="wrap-anywhere text-left align-top hover:underline focus-visible:outline-2 focus-visible:outline-emerald-500"
											onClick={() => onOpenStep(step, muxing, fieldId)}
										>
											{message}
										</button>
									</li>
								))}
							</ol>
						</dd>
					</div>
				))}
		</dl>
	);
}

const MUXING_NAMES: Readonly<Record<string, string>> = {
	FMP4: "fMP4",
	TS: "MPEG-TS",
	BROADCAST_TS: "Broadcast TS",
	PROGRESSIVE_TS: "MPEG-TS",
	PROGRESSIVE_MOV: "MOV",
	PROGRESSIVE_WAV: "WAV",
	PROGRESSIVE_WEBM: "WebM",
	WEBM: "WebM",
	CHUNKED_TEXT: "WebVTT",
	PACKED_AUDIO: "Packed Audio",
	SEGMENTED_RAW: "Segmented RAW",
};

export function VodPlanSummary({
	plan,
	state,
	standaloneAnalysis,
}: {
	plan: EncodingPlan;
	state: WizardState;
	standaloneAnalysis?: StandaloneVodAnalysis;
}) {
	const { t, locale } = useT();
	const format = new Intl.ListFormat(locale, { style: "short" });
	const list = (values: string[]) => format.format([...new Set(values)]);
	const enabled = [
		plan.qc?.vmaf ? "VMAF" : "",
		plan.qc?.psnr ? "PSNR" : "",
		plan.qc?.banding ? "CAMBI" : "",
		plan.aiSceneAnalysis ? "AISA" : "",
		plan.kantar ? "Kantar" : "",
		plan.nielsen ? "Nielsen" : "",
		plan.drm.length > 0 ? "DRM" : "",
	].filter(Boolean);
	const items = [
		{
			label: t("wizard.inputFiles"),
			value: list(state.inputFiles.map(({ path }) => path).filter(Boolean)),
		},
		...(plan.inputTimelinePreparation
			? [
					{
						label: t("vodTimeline.title"),
						value:
							plan.inputTimelinePreparation.mode === "CLOUD_CONCATENATION"
								? locale === "ja"
									? "クラウド連結（Encoder 3.0.0）"
									: "Cloud concatenation (Encoder 3.0.0)"
								: locale === "ja"
									? "準備済みの MP4"
									: "Prepared MP4",
					},
				]
			: []),
		{
			label: t("wizard.ladder"),
			value: list(plan.renditions.map(({ codec }) => codec)),
		},
		{
			label: t("wizard.output"),
			value: [state.output.bucket, state.output.basePath]
				.filter(Boolean)
				.join("/"),
		},
		{
			label: t("wizard.packaging"),
			value: list(plan.muxings.map(({ kind }) => MUXING_NAMES[kind] ?? kind)),
		},
		{
			label: t("wizard.manifests"),
			value: list(plan.manifests.map(({ kind }) => kind)),
		},
		{ label: t("wizard.reviewEnabledOptions"), value: list(enabled) },
		...(standaloneAnalysis
			? [
					{
						label: t("wizard.standaloneVodAnalysis"),
						value: t(STANDALONE_ANALYSIS_MODES[standaloneAnalysis.mode].label),
					},
				]
			: []),
	];
	return (
		<section className="space-y-3" aria-label={t("wizard.reviewSummary")}>
			<h2 className="font-medium text-base text-zinc-100">
				{t("wizard.reviewSummary")}
			</h2>
			<dl className="@min-[27rem]/wizard:grid-cols-2 grid grid-cols-1 gap-x-8 gap-y-3">
				{items
					.filter(({ value }) => value)
					.map(({ label, value }) => (
						<div key={label} className="min-w-0 space-y-0.5">
							<dt className="text-xs text-zinc-400">{label}</dt>
							<dd className="wrap-anywhere text-sm text-zinc-100">{value}</dd>
						</div>
					))}
			</dl>
		</section>
	);
}
