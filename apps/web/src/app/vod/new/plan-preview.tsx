"use client";

import {
	type CompiledOperation,
	compilePlan,
	type EncodingPlan,
	encodingPlanSchema,
	encodingTemplateExportUnavailableReason,
	type PlanIssue,
	type PlanValidationOptions,
	planToEncodingTemplateYaml,
	validatePlan,
} from "@bitovp/core";
import { vodInputTimelineNeedsPreparation } from "@bitovp/core/vod-input-timeline";
import { WizardInputTimelineError } from "@bitovp/core/wizard";
import { type Ref, useEffect, useMemo, useState } from "react";
import {
	type WizardNextInput,
	WizardPlanIssues,
	WizardPlanPreview,
} from "@/components/wizard-plan-preview";
import { codecControlIssueMessage } from "@/lib/i18n/codec-control";
import type { Translator } from "@/lib/i18n/context";
import { useT } from "@/lib/i18n/context";
import { zodIssueMessage } from "@/lib/i18n/zod-issue-message";
import {
	azureOutputAccountError,
	bindAzureOutputAccounts,
} from "@/lib/vod-azure-outputs";
import type { WizardState } from "./build-plan";
import { buildPlan, WizardCodecError } from "./build-plan";
import { timelinePreparationMessage } from "./input-timeline/preparation-labels";

type PreviewOptions = PlanValidationOptions & {
	azureOutputAccounts?: ReadonlyMap<string, string>;
};

export type PlanEvaluation =
	| {
			ok: false;
			zodMessage: string;
			inputIssues?: {
				path: readonly PropertyKey[];
				inputFileIndex?: number;
				message: string;
				muxing?: MuxingFormTarget;
			}[];
	  }
	| {
			ok: true;
			plan: EncodingPlan;
			needsTimelinePreparation?: boolean;
			issues: PlanIssue[];
			opCount: number;
			/** The ordered Bitmovin calls the plan compiles to — the rail is
			    titled "what will be sent", and it showed only their COUNT while
			    the live sibling rendered the list (ux inventory #80-1). */
			ops: CompiledOperation[];
	  };

export type MuxingFormTarget = {
	key: string;
	streamKey?: string;
	occurrence: number;
	matchCount: number;
	displayKey?: string;
	field: readonly PropertyKey[];
};

export type PlanPreviewTab = "yaml" | "json" | "ops";

function rawMuxingTarget(
	raw: unknown,
	path: readonly PropertyKey[],
): MuxingFormTarget | undefined {
	const [resource, index] = path;
	if (
		resource !== "muxings" ||
		typeof index !== "number" ||
		!raw ||
		typeof raw !== "object" ||
		!("muxings" in raw) ||
		!Array.isArray(raw.muxings)
	)
		return undefined;
	const muxing: unknown = raw.muxings[index];
	if (
		!muxing ||
		typeof muxing !== "object" ||
		!("key" in muxing) ||
		typeof muxing.key !== "string" ||
		!muxing.key
	)
		return undefined;
	const key = muxing.key;
	const streamKey =
		"streamKey" in muxing && typeof muxing.streamKey === "string"
			? muxing.streamKey
			: undefined;
	const sameKey = raw.muxings.flatMap((row: unknown, position) =>
		row !== null && typeof row === "object" && "key" in row && row.key === key
			? [{ row, position }]
			: [],
	);
	const matching = sameKey.filter(
		({ row }) =>
			streamKey === undefined ||
			("streamKey" in row && row.streamKey === streamKey),
	);
	const occurrence = matching.findIndex(({ position }) => position === index);
	return {
		key,
		streamKey,
		occurrence,
		matchCount: matching.length,
		displayKey:
			sameKey.length > 1
				? [key, streamKey, matching.length > 1 ? occurrence + 1 : undefined]
						.filter((part) => part !== undefined)
						.join(" · ")
				: undefined,
		field: path.slice(2),
	};
}

/** A background credential refresh must not retarget an already reviewed
 * destination. Forget its binding once the user selects a different output. */
export function useAzurePreview(
	candidate: PlanEvaluation,
	accounts: ReadonlyMap<string, string>,
): PlanEvaluation {
	const [reviewed, setReviewed] = useState<ReadonlyMap<string, string>>(
		() => new Map(),
	);
	const next = new Map<string, string>();
	let rotated = false;
	if (candidate.ok) {
		for (const io of [...candidate.plan.inputs, ...candidate.plan.outputs]) {
			if (io.kind !== "AZURE" || !io.expectedAccountName) continue;
			const { credentialId, expectedAccountName } = io;
			if (
				accounts.get(credentialId) !== expectedAccountName ||
				(reviewed.has(credentialId) &&
					reviewed.get(credentialId) !== expectedAccountName)
			)
				rotated = true;
			next.set(credentialId, expectedAccountName);
		}
	}
	useEffect(() => {
		if (!candidate.ok || rotated) return;
		if (
			reviewed.size !== next.size ||
			[...next.keys()].some((id) => !reviewed.has(id))
		)
			setReviewed(next);
	}, [candidate.ok, rotated, reviewed, next]);
	return rotated
		? { ok: false, zodMessage: azureOutputAccountError }
		: candidate;
}

/** Client-side evaluation — the same core code the server runs. */
export function evaluateWizardState(
	state: WizardState,
	translate?: Translator,
	options: PreviewOptions = {},
): PlanEvaluation {
	try {
		const document = buildPlan(state);
		const evaluation = evaluatePlanDocument(document, translate, options);
		if (!evaluation.ok && evaluation.inputIssues) {
			// The plan can sort and deduplicate inputs, and a file can feed multiple
			// tracks. Only focus the row behind a declaration we can identify.
			for (const issue of evaluation.inputIssues) {
				const [root, index] = issue.path;
				if (
					typeof index !== "number" ||
					(root !== "inputs" && root !== "ingest")
				)
					continue;
				const source = root === "ingest" ? document.ingest?.[index] : undefined;
				const input = root === "inputs" ? document.inputs[index] : undefined;
				const key = input?.key ?? source?.inputKey;
				if (!key) continue;
				const row = state.inputFiles.findIndex(
					(file) =>
						file.inputKey === key &&
						(!source || file.path === source.inputPath) &&
						(!input ||
							!("credentialId" in input) ||
							file.credentialId === input.credentialId),
				);
				if (row >= 0) issue.inputFileIndex = row;
			}
		}
		return evaluation.ok &&
			state.inputTimeline &&
			vodInputTimelineNeedsPreparation(state.inputTimeline)
			? { ...evaluation, needsTimelinePreparation: true }
			: evaluation;
	} catch (error) {
		if (error instanceof WizardInputTimelineError)
			return {
				ok: false,
				zodMessage: translate
					? translate(
							error.code === "TIMELINE_GRAPH_CONFLICT" &&
								state.sources?.hdr10PlusStreams?.length
								? "wizard.hdr10PlusTimelineConflict"
								: error.code === "TIMELINE_GRAPH_CONFLICT" &&
										state.sources?.captionStreams?.length
									? "wizard.embeddedCaptionTimelineConflict"
									: "vodTimeline.invalid",
						)
					: error.message,
			};
		if (error instanceof WizardCodecError)
			return {
				ok: false,
				zodMessage: translate
					? translate(`hevcV2.${error.reason}`)
					: error.message,
			};
		throw error;
	}
}

/** Revalidate the original imported document; never rebuild it through form state. */
export function evaluatePlanDocument(
	raw: unknown,
	translate?: Translator,
	options: PreviewOptions = {},
): PlanEvaluation {
	const parsed = encodingPlanSchema.safeParse(raw);
	if (!parsed.success) {
		const first = parsed.error.issues[0];
		const intakeRequired =
			translate?.("wizard.intakeQcRequired") ??
			"Select a passing input QC report.";
		return {
			ok: false,
			inputIssues: parsed.error.issues.map((issue) => ({
				path: issue.path,
				message:
					issue.path[0] === "intakeQc"
						? intakeRequired
						: translate
							? zodIssueMessage(issue, translate)
							: issue.message,
				muxing: rawMuxingTarget(raw, issue.path),
			})),
			// Empty = no zod detail to show. The fallback copy is localized where it
			// is rendered: this is a plain function, not a component, so it has no
			// translator, and every one of its dozen test call sites would have had
			// to pass one.
			zodMessage:
				first?.path[0] === "intakeQc"
					? intakeRequired
					: first
						? `${first.path.join(".")}: ${translate ? zodIssueMessage(first, translate) : first.message}`
						: "",
		};
	}
	const plan = options.azureOutputAccounts
		? bindAzureOutputAccounts(parsed.data, options.azureOutputAccounts)
		: parsed.data;
	if (!plan) return { ok: false, zodMessage: azureOutputAccountError };
	const issues = validatePlan(plan, options).map((issue) =>
		translate && issue.code === "PLAN_INTAKE_QC_SOURCE"
			? { ...issue, message: translate("wizard.intakeQcSource") }
			: issue,
	);
	const ops = issues.some((i) => i.level === "error") ? [] : compilePlan(plan);
	return { ok: true, plan, issues, opCount: ops.length, ops };
}

/** Plan-internal codes translated for ladder editors. */
function friendlyIssueMessage(issue: PlanIssue, t: Translator): string {
	const codecMessage = codecControlIssueMessage(issue.code, t);
	if (codecMessage) return codecMessage;
	if (issue.code === "PLAN_ENCODING_MODE_PRESET_CONFLICT")
		return t("wizard.encodingModePresetConflict");
	if (issue.code === "PLAN_ENCODING_MODE_UNPINNED_FOR_MIXED_CODECS")
		return t("wizard.mixedEncodingModeGuidance");
	if (issue.code === "PLAN_DASH_ONDEMAND_CLEAR_DRM")
		return t("wizard.onDemandClearDrmGuidance");
	if (issue.code === "PLAN_CONCATENATION_AV_UNQUALIFIED")
		return t("wizard.concatAvQualificationError");
	if (issue.code === "PLAN_HLS_FMP4_MEDIA_VERSION_BELOW_6")
		return t("wizard.reviewHlsFmp4Version");
	if (
		issue.code === "PLAN_DUPLICATE_KEY" &&
		(issue.path === "renditions" || issue.path === "muxings")
	) {
		return "Two renditions resolve to the same identity (same height AND bitrate, or same audio bitrate AND sample rate) — change one of them.";
	}
	return issue.message;
}

/**
 * Default view is the Bitmovin Encoding Template YAML (draft subset —
 * header comments in the output explain the caveats); the Plan JSON tab
 * shows the canonical document the orchestrator executes.
 */
export function PlanPreview({
	nextInput,
	evaluation,
	formErrorsInReview,
	hideHeading,
	docked,
	tabState,
	previewRef,
}: {
	evaluation: PlanEvaluation;
	nextInput?: WizardNextInput;
	formErrorsInReview?: boolean;
	hideHeading?: boolean;
	docked?: boolean;
	tabState?: readonly [PlanPreviewTab, (tab: PlanPreviewTab) => void];
	previewRef?: Ref<HTMLElement>;
}) {
	const { t, locale } = useT();
	const localTabState = useState<PlanPreviewTab>("yaml");
	const [tab, setTab] = tabState ?? localTabState;
	const json = useMemo(
		() => (evaluation.ok ? JSON.stringify(evaluation.plan, null, 2) : null),
		[evaluation],
	);
	const internalProfile = evaluation.ok && !!evaluation.plan.internal?.hevcV2;
	const templateUnavailable = evaluation.ok
		? encodingTemplateExportUnavailableReason(evaluation.plan)
		: undefined;
	const blocked =
		evaluation.ok && evaluation.issues.some((issue) => issue.level === "error");
	const canExportYaml =
		evaluation.ok && !blocked && !internalProfile && !templateUnavailable;
	const yaml = useMemo(() => {
		if (!canExportYaml) return null;
		try {
			return planToEncodingTemplateYaml(evaluation.plan);
		} catch {
			// A valid plan can be unrepresentable in the template format,
			// for example if two resource names share a normalized placeholder.
			return null;
		}
	}, [canExportYaml, evaluation]);
	const templateFailed = canExportYaml && yaml === null;
	const templateUnavailableMessage =
		templateUnavailable === "PINNED_AUDIO_INPUT"
			? t("vodFlow.audioTemplateUnavailable")
			: templateUnavailable === "DOLBY_LOUDNESS"
				? t("wizard.dolbyLoudnessTemplateUnavailable")
				: templateUnavailable === "SPEKE"
					? t("wizard.spekeTemplateUnavailable")
					: templateUnavailable === "DASH_ON_DEMAND_MP4_DRM"
						? t("wizard.onDemandDrmTemplateUnavailable")
						: templateUnavailable === "MANIFEST_DETAILS"
							? t("manifestDetail.templateUnavailable")
							: templateUnavailable === "ENCODING_SUPPLEMENTS"
								? t("wizard.supplementTemplateUnavailable")
								: templateFailed ||
										templateUnavailable === "RETIRED_ENCODING_OPTION"
									? t("wizard.templateGenerationUnavailable")
									: undefined;
	const templateDisabled =
		internalProfile || Boolean(templateUnavailable) || templateFailed;
	const currentTab =
		(templateUnavailable || templateFailed) && tab === "yaml" ? "json" : tab;
	const active =
		currentTab === "yaml" ? yaml : currentTab === "json" ? json : null;

	return (
		<WizardPlanPreview<PlanPreviewTab>
			kind="vod"
			nextInput={nextInput}
			tabs={[
				{
					id: "yaml",
					disabled: templateDisabled,
					title: templateUnavailableMessage,
				},
				{ id: "json" },
				{ id: "ops" },
			]}
			tab={currentTab}
			onTabChange={setTab}
			document={active}
			emptyDocument={
				currentTab === "yaml" && internalProfile
					? t("hevcV2.jsonOnly")
					: currentTab === "yaml" && blocked
						? t("uiX.fixValidationForTemplateYaml")
						: undefined
			}
			operations={evaluation.ok ? evaluation.ops : undefined}
			blocked={blocked}
			diagnostics={
				<>
					{templateUnavailableMessage ? (
						<p className="text-amber-400 text-xs">
							{templateUnavailableMessage}
						</p>
					) : null}
					{evaluation.ok ? (
						<WizardPlanIssues
							issues={evaluation.issues}
							formatIssue={(issue) =>
								issue.code === "PLAN_CONCATENATION_AV_UNQUALIFIED" &&
								(evaluation.needsTimelinePreparation ||
									evaluation.plan.inputTimelinePreparation?.mode ===
										"CLOUD_CONCATENATION")
									? timelinePreparationMessage(locale)
									: friendlyIssueMessage(issue, t)
							}
						/>
					) : !formErrorsInReview || !evaluation.inputIssues ? (
						<p role="alert" className="wrap-anywhere text-amber-400 text-xs">
							{evaluation.zodMessage || t("wizard.planIsIncomplete")}
						</p>
					) : null}
				</>
			}
			docked={docked}
			hideHeading={hideHeading}
			previewRef={previewRef}
		/>
	);
}
