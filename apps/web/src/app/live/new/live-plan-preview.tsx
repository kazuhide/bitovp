"use client";

import {
	type CompiledOperation,
	type CredentialSummaryWire,
	compileAisaManagedLiveChannel,
	compileLiveChannel,
	isAisaManagedLivePlan,
	type LiveChannelPlan,
	liveChannelPlanSchema,
	type PlanIssue,
	type PlanValidationOptions,
	validateLiveChannel,
} from "@bitovp/core";
import { type Ref, useMemo, useState } from "react";
import {
	WizardPlanIssues,
	WizardPlanPreview,
} from "@/components/wizard-plan-preview";
import { codecControlIssueMessage } from "@/lib/i18n/codec-control";
import type { Translator } from "@/lib/i18n/context";
import { useT } from "@/lib/i18n/context";
import { zodIssueMessage } from "@/lib/i18n/zod-issue-message";
import { aisaWizardProblem } from "./aisa-settings-model";
import type { LiveWizardState } from "./build-live-plan";
import { buildLiveChannelPlan } from "./build-live-plan";
import { liveRenditionOptionsProblem } from "./live-rendition-options";
import { liveMirrorProblem } from "./mirror-model";

export type LivePlanEvaluation =
	| { ok: false; zodMessage: string }
	| {
			ok: true;
			plan: LiveChannelPlan;
			issues: PlanIssue[];
			ops: CompiledOperation[];
	  };

export type LivePlanPreviewTab = "json" | "ops";

/** Client-side evaluation — the same core code the server runs at POST. */
export function evaluateLiveWizardState(
	state: LiveWizardState,
	translate?: Translator,
	credentials?: Pick<CredentialSummaryWire, "id" | "provider">[],
	options: PlanValidationOptions = {},
): LivePlanEvaluation {
	const aisaProblem = aisaWizardProblem(state);
	if (aisaProblem)
		return {
			ok: false,
			zodMessage: translate ? translate(aisaProblem) : aisaProblem,
		};
	if (state.aisaLive?.enabled) {
		try {
			return evaluateLivePlanDocument(
				buildLiveChannelPlan(state),
				translate,
				options,
			);
		} catch (error) {
			return {
				ok: false,
				zodMessage: error instanceof Error ? error.message : String(error),
			};
		}
	}
	const mirrorProblem = liveMirrorProblem(state, credentials);
	if (mirrorProblem)
		return {
			ok: false,
			zodMessage: translate ? translate(mirrorProblem) : mirrorProblem,
		};
	try {
		const plan = buildLiveChannelPlan(state);
		const problem = liveRenditionOptionsProblem(state, plan);
		return problem
			? {
					ok: false,
					zodMessage:
						translate && problem.messageKey
							? translate(problem.messageKey)
							: problem.message,
				}
			: evaluateLivePlanDocument(plan, translate, options);
	} catch (error) {
		return {
			ok: false,
			zodMessage: error instanceof Error ? error.message : String(error),
		};
	}
}

/** Raw imports retain all fields; profile and credential metadata are current. */
export function evaluateLivePlanDocument(
	raw: unknown,
	translate?: Translator,
	options: PlanValidationOptions = {},
): LivePlanEvaluation {
	const parsed = liveChannelPlanSchema.safeParse(raw);
	if (!parsed.success) {
		const first = parsed.error.issues[0];
		return {
			ok: false,
			// Empty = no zod detail. The optional translator ((c)) is the
			// FORM layer's: client callers pass t and the zod sentence localizes;
			// server/test callers omit it and keep English by the standing policy.
			zodMessage: first
				? `${first.path.join(".")}: ${translate ? zodIssueMessage(first, translate) : first.message}`
				: "",
		};
	}
	const issues = validateLiveChannel(parsed.data, options);
	const ops = issues.some((i) => i.level === "error")
		? []
		: isAisaManagedLivePlan(parsed.data)
			? compileAisaManagedLiveChannel(parsed.data)
			: compileLiveChannel(parsed.data);
	return { ok: true, plan: parsed.data, issues, ops };
}

export function LivePlanSummary({ plan }: { plan: LiveChannelPlan }) {
	const { t } = useT();
	const renditions = plan.renditions.map((rendition) => {
		const resolution =
			"height" in rendition && rendition.height
				? `${rendition.height}p`
				: undefined;
		const bitrate =
			"bitrate" in rendition && rendition.bitrate
				? `${rendition.bitrate / 1000} kbps`
				: undefined;
		return [rendition.codec, resolution, bitrate].filter(Boolean).join(" · ");
	});
	const destinations = plan.outputs.map(
		(output) =>
			("bucket" in output && output.bucket) ||
			("container" in output && output.container) ||
			output.name ||
			output.kind,
	);
	const rows = [
		{ name: t("ui.channelName"), values: [plan.name] },
		{ name: t("wizard.sources"), values: [plan.liveInput.kind] },
		{ name: t("wizard.ladder"), values: renditions },
		{ name: t("wizard.output"), values: destinations },
		{
			name: t("wizard.manifests"),
			values: plan.liveManifests.map((manifest) => manifest.manifestName),
		},
	];
	return (
		<dl className="divide-y divide-zinc-800 rounded-md border border-zinc-800 px-3">
			{rows
				.filter(({ values }) => values.length)
				.map(({ name, values }) => (
					<div
						key={name}
						className="grid min-w-0 gap-1 py-2.5 @min-[26rem]/wizard:grid-cols-[8rem_minmax(0,1fr)] @min-[26rem]/wizard:gap-3"
					>
						<dt className="text-xs text-zinc-400">{name}</dt>
						<dd className="min-w-0 wrap-anywhere text-sm text-zinc-200">
							{values.length > 1 ? (
								<ul>
									{values.map((value, index) => (
										<li key={index}>{value}</li>
									))}
								</ul>
							) : (
								values[0]
							)}
						</dd>
					</div>
				))}
		</dl>
	);
}

function liveDvbIssueMessage(
	issue: PlanIssue,
	plan: LiveChannelPlan,
	t: Translator,
) {
	if (issue.code !== "LIVE_DVB_SUBTITLE_INVALID") return undefined;
	if (issue.path === "bitmovin.encoderVersion")
		return t(
			issue.level === "error"
				? "liveDvb.versionError"
				: "liveDvb.versionWarning",
		);
	if (issue.path === "liveInput.kind") return t("liveDvb.transport");
	const match = /^dvbSubtitles\[(\d+)\]\.(\w+)$/.exec(issue.path);
	if (!match) return undefined;
	const row = plan.dvbSubtitles?.[Number(match[1])];
	if (!row) return undefined;
	switch (match[2]) {
		case "key":
			return t("liveDvb.keyConflict");
		case "label":
			return t("liveDvb.labelConflict");
		case "position":
			return t("liveDvb.positionConflict");
		case "destination":
			return t("liveDvb.destination");
		case "inputFormat":
			return t("liveDvb.cmafInput");
		case "packaging":
			return t(
				row.inputFormat === "TTML"
					? "liveDvb.ttmlManifest"
					: "liveDvb.webVttManifest",
			);
	}
}

// A retired track can generate codec, muxing and manifest errors for a single
// repair. Only collect diagnostics whose exact paths lead back to that track.
// Validation, the submitted document and unrelated blocking errors stay intact.
function retiredAudioDiagnostics(
	plan: LiveChannelPlan,
	issues: PlanIssue[],
	t: Translator,
) {
	const retired = new Set(
		issues
			.filter((i) => i.code === "PLAN_RETIRED_AUDIO_CODEC")
			.map((i) => i.path),
	);
	if (!retired.size) return { visible: issues, related: [] };
	// A repeated key cannot identify the codec of a muxed stream unambiguously.
	const seen = new Set<string>();
	const streams = new Set<string>();
	for (const [index, { key }] of plan.renditions.entries()) {
		if (seen.has(key)) streams.delete(key);
		else if (retired.has(`renditions[${index}].codec`)) streams.add(key);
		seen.add(key);
	}
	const streamPaths = new Map<string, string>();
	const muxingPaths = new Set<string>();
	for (const [index, muxing] of plan.muxings.entries()) {
		const path = `muxings[${index}]`;
		const extras =
			"additionalStreamKeys" in muxing
				? muxing.additionalStreamKeys
				: undefined;
		for (const [at, key] of [muxing.streamKey, ...(extras ?? [])].entries()) {
			if (!streams.has(key)) continue;
			const field = at === 0 ? "streamKey" : `additionalStreamKeys[${at - 1}]`;
			streamPaths.set(`${path}.${field}`, muxing.kind);
			muxingPaths.add(path);
		}
	}
	const visible: PlanIssue[] = [];
	const related: PlanIssue[] = [];
	for (const issue of issues) {
		const { code, path } = issue;
		if (
			retired.has(path) &&
			(code === "PLAN_RETIRED_AUDIO_CODEC" || code === "LIVE_CODEC_UNSUPPORTED")
		) {
			related.push({ ...issue, message: t("live.retiredTrack") });
			continue;
		}
		// Only fMP4 can carry the recommended DD / DDPLUS replacement.
		// A manifest or container problem may still block the corrected track.
		if (code === "LIVE_MUXING_CODEC_MISMATCH" && streamPaths.has(path)) {
			if (streamPaths.get(path) === "FMP4")
				related.push({ ...issue, message: t("live.retiredMuxing") });
			else
				visible.push({
					...issue,
					message: `${path} — ${t("live.retiredContainer", { kind: streamPaths.get(path) ?? "" })}`,
				});
		} else if (code === "LIVE_MUXING_UNREFERENCED" && muxingPaths.has(path)) {
			visible.push({
				...issue,
				message: `${path} — ${t("live.retiredManifest")}`,
			});
		} else visible.push(issue);
	}
	return { visible, related };
}

export function LivePlanDiagnostics({
	evaluation,
}: {
	evaluation: LivePlanEvaluation;
}) {
	const { t } = useT();
	if (!evaluation.ok)
		return (
			<p role="alert" className="wrap-anywhere text-amber-400 text-xs">
				{evaluation.zodMessage || t("wizard.planIsIncomplete")}
			</p>
		);

	const { visible, related } = retiredAudioDiagnostics(
		evaluation.plan,
		evaluation.issues,
		t,
	);
	return (
		<>
			{related.length > 0 && (
				<div className="space-y-1 wrap-anywhere text-xs">
					<p role="alert" className="text-red-400">
						{t("wizard.retiredDolby")}
					</p>
					<details>
						<summary className="cursor-pointer text-zinc-300">
							{t("live.retiredAudioChecks", { n: related.length })}
						</summary>
						<ul className="mt-1 space-y-2 text-zinc-300">
							{related.map(({ code, path, message }) => (
								<li key={`${code}:${path}`}>
									<code className="block text-zinc-400">
										{path} · {code}
									</code>
									{message}
								</li>
							))}
						</ul>
					</details>
				</div>
			)}
			<WizardPlanIssues
				issues={visible}
				formatIssue={(issue) =>
					codecControlIssueMessage(issue.code, t) ??
					liveDvbIssueMessage(issue, evaluation.plan, t) ??
					issue.message
				}
			/>
		</>
	);
}

/** The canonical Live plan JSON and ordered operations. */
export function LivePlanPreview({
	evaluation,
	docked,
	inDialog,
	formErrorsInReview,
	tabState,
	previewRef,
}: {
	evaluation: LivePlanEvaluation;
	docked?: boolean;
	inDialog?: boolean;
	formErrorsInReview?: boolean;
	tabState?: readonly [LivePlanPreviewTab, (tab: LivePlanPreviewTab) => void];
	previewRef?: Ref<HTMLElement>;
}) {
	const localTabState = useState<LivePlanPreviewTab>("json");
	const [tab, setTab] = tabState ?? localTabState;
	const json = useMemo(
		() => (evaluation.ok ? JSON.stringify(evaluation.plan, null, 2) : null),
		[evaluation],
	);
	const blocked =
		evaluation.ok && evaluation.issues.some((issue) => issue.level === "error");

	return (
		<WizardPlanPreview<LivePlanPreviewTab>
			kind="live"
			tabs={[{ id: "json" }, { id: "ops" }]}
			tab={tab}
			onTabChange={setTab}
			document={tab === "json" ? json : null}
			operations={evaluation.ok ? evaluation.ops : undefined}
			blocked={blocked}
			diagnostics={
				formErrorsInReview ? undefined : (
					<LivePlanDiagnostics evaluation={evaluation} />
				)
			}
			docked={docked}
			hideHeading={inDialog}
			previewRef={previewRef}
		/>
	);
}
