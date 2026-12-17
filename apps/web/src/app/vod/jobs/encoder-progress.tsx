"use client";

import type { EncodingObservation } from "@bitovp/core";
import { CopyableId } from "@/components/copyable-id";
import { HelpOverlay } from "@/components/ui/help-overlay";
import { formatDateTime } from "@/lib/format";
import type { MessageKey } from "@/lib/i18n";
import { type Translator, useT } from "@/lib/i18n/context";

type Stage = EncodingObservation["stages"][number];

export type EncoderSummaryView = Pick<
	EncodingObservation,
	"lastPollAt" | "pollProgress"
> & {
	stage?: Stage;
};

const STAGES = new Map<string, MessageKey>([
	["Input file download", "jobs.downloadStage"],
	["Input file analysis", "jobs.analysisStage"],
	["Analysis", "jobs.generalAnalysisStage"],
	["Per-Title analysis", "jobs.perTitleStage"],
	["Encoding", "jobs.encodeStage"],
	["Progressive Muxing", "jobs.muxingStage"],
]);

function stageName(stage: Stage, t: Translator) {
	const key = STAGES.get(stage.type);
	return key ? t(key) : stage.type;
}

function statusLabel(status: string, t: Translator) {
	switch (status) {
		case "RUNNING":
			return t("jobs.statusRunning");
		case "FINISHED":
			return t("jobs.statusFinished");
		case "ERROR":
			return t("jobs.statusError");
		default:
			return "—";
	}
}

function percent(value: number | null) {
	return typeof value === "number" &&
		Number.isFinite(value) &&
		value >= 0 &&
		value <= 100
		? `${value}%`
		: null;
}

function Stamp({ at }: { at: string }) {
	return (
		<time dateTime={at} className="text-zinc-400 tabular-nums">
			{formatDateTime(at)}
		</time>
	);
}

const STAGE_LAG_MS = 60_000;

// The Status API's aggregate percentage never belongs to a Webhook stage.
export function EncoderSummary({ view }: { view: EncoderSummaryView }) {
	const { t } = useT();
	const { stage, lastPollAt, pollProgress } = view;
	// Use the relative age of the two observations. The detail page
	// retains the stage and its timestamp.
	const stale =
		stage &&
		lastPollAt &&
		Date.parse(lastPollAt) - Date.parse(stage.observedAt) > STAGE_LAG_MS;
	return (
		<div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-zinc-300">
			{stage && !stale ? (
				<>
					<span className="text-zinc-400">{t("jobs.stageSource")}</span>
					<span className="wrap-anywhere">{stageName(stage, t)}</span>
					<span
						className={
							stage.status === "ERROR" ? "text-red-300" : "tabular-nums"
						}
					>
						{stage.status === "RUNNING"
							? (percent(stage.progress) ?? statusLabel(stage.status, t))
							: statusLabel(stage.status, t)}
					</span>
					<Stamp at={stage.observedAt} />
				</>
			) : lastPollAt ? (
				<>
					<span>{t("jobs.encoderPoll")}</span>
					{percent(pollProgress)}
					<Stamp at={lastPollAt} />
				</>
			) : (
				<span className="text-zinc-400">{t("jobs.noEncoderObservation")}</span>
			)}
		</div>
	);
}

export function EncoderProgress({
	observation,
	active,
}: {
	observation: EncodingObservation;
	active: boolean;
}) {
	const { t } = useT();
	const {
		stages,
		manifests,
		lastPollAt,
		pollProgress,
		lastWebhookAt,
		registered,
		progressCoverage,
	} = observation;
	if (
		!active &&
		!stages.length &&
		!manifests.length &&
		!lastPollAt &&
		!lastWebhookAt
	)
		return null;

	const body = (
		<div className="mt-2 space-y-2 text-xs">
			<div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-zinc-300">
				{active ? (
					<span
						className={
							progressCoverage &&
							progressCoverage.active < progressCoverage.total
								? "text-amber-300"
								: undefined
						}
					>
						{progressCoverage
							? t("jobs.progressCoverage", {
									active: progressCoverage.active,
									total: progressCoverage.total,
								})
							: t(
									registered
										? "jobs.progressRegistered"
										: "jobs.progressNotRegistered",
								)}
					</span>
				) : null}
				<span>
					{t("jobs.lastWebhook")}{" "}
					{lastWebhookAt ? <Stamp at={lastWebhookAt} /> : t("jobs.notReceived")}
				</span>
				<span>
					{t("jobs.encoderPoll")}{" "}
					{lastPollAt ? (
						<>
							{percent(pollProgress)} <Stamp at={lastPollAt} />
						</>
					) : (
						"—"
					)}
				</span>
			</div>
			{stages.length || manifests.length ? (
				<ul className="divide-y divide-zinc-800 text-zinc-300">
					{stages.map((stage) => (
						<li
							key={`${stage.encodingId ?? ""}:${stage.type}`}
							className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 py-1.5 sm:grid-cols-[minmax(0,1fr)_minmax(9rem,1fr)_minmax(10rem,auto)]"
						>
							<div className="min-w-0 wrap-anywhere">
								<span>{stageName(stage, t)}</span>
								{stage.encodingId ? (
									<div>
										<CopyableId
											value={stage.encodingId}
											label={t("jobDetail.encodingId")}
										/>
									</div>
								) : null}
							</div>
							<div className="flex items-center gap-2">
								{percent(stage.progress) !== null ? (
									<>
										<progress
											aria-label={[stageName(stage, t), stage.encodingId]
												.filter(Boolean)
												.join(" ")}
											className="hidden h-1.5 min-w-0 flex-1 appearance-none overflow-hidden rounded-full bg-zinc-800 sm:block [&::-moz-progress-bar]:bg-emerald-500 [&::-webkit-progress-bar]:bg-zinc-800 [&::-webkit-progress-value]:bg-emerald-500"
											max={100}
											value={stage.progress ?? undefined}
										/>
										<span className="tabular-nums">
											{percent(stage.progress)}
										</span>
									</>
								) : null}
								<span
									className={
										stage.status === "ERROR" ? "text-red-300" : "text-zinc-400"
									}
								>
									{statusLabel(stage.status, t)}
								</span>
							</div>
							<div className="col-span-2 sm:col-span-1 sm:text-right">
								<Stamp at={stage.observedAt} />
							</div>
						</li>
					))}
					{manifests.map((manifest) => (
						<li
							key={`${manifest.manifestId}:${manifest.status}`}
							className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5"
						>
							<span>{t("jobs.manifestNotification")}</span>
							<CopyableId
								value={manifest.manifestId}
								label={t("jobs.manifestNotification")}
							/>
							<span
								className={
									manifest.status === "ERROR" ? "text-red-300" : "text-zinc-300"
								}
							>
								{statusLabel(manifest.status, t)}
							</span>
							<Stamp at={manifest.observedAt} />
						</li>
					))}
				</ul>
			) : null}
		</div>
	);
	const title = t("jobs.encoderProgress");
	return active ? (
		<section aria-label={title} className="border-zinc-800 border-y py-3">
			<div className="flex items-center gap-2">
				<h2 className="font-medium text-sm text-zinc-200">{title}</h2>
				<HelpOverlay labelFor={title}>
					{t("jobs.encoderProgressHelp")}
				</HelpOverlay>
			</div>
			{body}
		</section>
	) : (
		<details className="text-sm text-zinc-300">
			<summary className="cursor-pointer">{t("jobs.encoderHistory")}</summary>
			{body}
		</details>
	);
}
