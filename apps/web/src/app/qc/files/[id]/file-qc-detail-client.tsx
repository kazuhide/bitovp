"use client";

import {
	fileQcReferenceRule,
	fileQcReviewedInterval,
	standardFileQcProfileSchema,
	supportsFileQcRemediationOutputProfile,
} from "@bitovp/core";
import {
	useInfiniteQuery,
	useIsMutating,
	useMutation,
	useQueryClient,
} from "@tanstack/react-query";
import { FileJson, FileText, Mail, RefreshCw } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useId, useState } from "react";
import { z } from "zod";
import { FileQcStartDialog } from "@/app/storage/file-qc-start-dialog";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Field, FieldRow, FieldRowAction } from "@/components/ui/field";
import { Input, SelectNative } from "@/components/ui/input";
import { apiFetch } from "@/lib/api";
import { useMutationAccess } from "@/lib/auth/use-role-access";
import { formatBytes } from "@/lib/format";
import { useNamespace, useT } from "@/lib/i18n/context";
import { bindPassiveRequestUrl } from "@/lib/passive-request";
import { FileQcState } from "../file-qc-badges";
import {
	type FileQcDetail,
	type FileQcFindingItem,
	isActiveFileQcStatus,
	reportLocation,
} from "../file-qc-shared";
import { GateStatus } from "../stage-review";
import { FileQcRemediationPanel } from "./file-qc-remediation-panel";
import { QcDownload } from "./qc-download";
import { findingLabel } from "./review-label";
import { ReviewStudio, reviewAudioKey } from "./review-studio";
import { SceneAssessment } from "./scene-assessment";

const structuralTrack = z.object({
	index: z.int().nonnegative(),
	codec: z.string().nullish(),
});
const trackSummary = z.object({
	video: z.array(
		structuralTrack.extend({
			width: z.int().positive().nullish(),
			height: z.int().positive().nullish(),
			attachedPicture: z.boolean().optional(),
		}),
	),
	audio: z.array(
		structuralTrack.extend({ channels: z.int().positive().nullish() }),
	),
});
const observations = z.object({
	stream: z.int().nonnegative(),
	cropSampleCount: z.int().nonnegative(),
	activeArea: z.object({
		version: z.literal(1),
		observations: z.int().nonnegative(),
		unknown: z.object({
			signal: z.int().nonnegative(),
			format: z.int().nonnegative(),
			clock: z.int().nonnegative(),
		}),
	}),
});
function InspectionSummary({ job }: { job: FileQcDetail }) {
	const { t } = useT();
	if (job.status !== "FINISHED") return null;
	if (job.mode === "FAST_STRUCTURAL") {
		const tracks = trackSummary.safeParse(job.structuralProbe).data;
		if (!tracks) return null;
		const video = tracks.video.filter((v) => !v.attachedPicture);
		if (!video.length && !tracks.audio.length) return null;
		return (
			<ul className="space-y-1 text-sm text-zinc-200 tabular-nums">
				{video.map((track) => (
					<li key={track.index}>
						{t("fileQc.workflow.video", { stream: track.index })} ·{" "}
						{track.codec?.toUpperCase() ?? t("fileQc.unresolved")}{" "}
						{track.width && track.height
							? `${track.width} × ${track.height}`
							: null}
					</li>
				))}
				{tracks.audio.map((track) => (
					<li key={track.index}>
						{t("fileQc.workflow.audio", { stream: track.index })} ·{" "}
						{track.codec?.toUpperCase() ?? t("fileQc.unresolved")}{" "}
						{track.channels ? `${track.channels} ch` : null}
					</li>
				))}
			</ul>
		);
	}
	const data = z
		.object({ video: z.array(z.unknown()) })
		.safeParse(job.signalSummary).data;
	return (
		data?.video.map((track) => {
			const row = observations.safeParse(track).data;
			if (!row) return null;
			const { signal, format, clock } = row.activeArea.unknown;
			const unknown = signal + format + clock;
			return (
				<p key={row.stream} className="text-sm text-zinc-200 tabular-nums">
					{t("fileQc.workflow.area", {
						stream: row.stream,
						count: row.activeArea.observations,
						breakdown:
							unknown > 0 ? t("fileQc.workflow.areaUnknown", { unknown }) : "",
						samples: row.cropSampleCount,
					})}
				</p>
			);
		}) ?? null
	);
}

const detailKey = (id: string) => ["file-qc-detail", id] as const;
const audioInventory = z.object({
	audio: z.array(z.object({ index: z.number().int().nonnegative() })),
});
const remediationProfileSnapshot = z.object({
	formatVersion: z.literal(1),
	rules: z.object({ standardProfile: standardFileQcProfileSchema }),
});
const reviewStatuses = [
	"OPEN",
	"CONFIRMED",
	"WAIVED",
	"FALSE_POSITIVE",
] as const;
const matchedIntake = z.object({
	referenceComparison: z.object({
		status: z.enum(["MATCHED", "CINEMATIC_MATCH"]),
		originalSeverity: z.enum(["WARN", "ERROR"]),
		matchedIntakeReportId: z.uuid(),
	}),
});

const verifiedProvenance = z.object({
	target: z.object({
		sha256: z.string(),
		objectVersion: z.string().optional(),
		profileDigest: z.string(),
	}),
	runtime: z.object({
		ffmpegVersion: z.string().nullish(),
		ffprobeVersion: z.string().nullish(),
		mediaInfoVersion: z.string().nullish(),
	}),
});

const constraintsSchema = z.object({
	artifactConstraintResults: z.array(
		z.object({
			id: z.string(),
			path: z.string(),
			requirement: z.string(),
			outcome: z.union([
				z.enum(["pass", "unmeasuredFail", "skippedOptional"]),
				z.object({ fail: z.object({ reason: z.string() }) }),
			]),
		}),
	),
});

function Fact({ title, children }: { title: string; children: ReactNode }) {
	const { t } = useT();
	return (
		<div className="min-w-0">
			<dt className="text-xs text-zinc-400">{title}</dt>
			<dd className="wrap-anywhere text-sm text-zinc-200">
				{children ?? t("fileQc.unresolved")}
			</dd>
		</div>
	);
}

function JsonDetails({ title, value }: { title: string; value: unknown }) {
	const { t } = useT();
	return (
		<details className="rounded-md border border-zinc-800 px-3 py-2">
			<summary className="cursor-pointer text-sm text-zinc-200">
				{title}
			</summary>
			{value === null || value === undefined ? (
				<p className="mt-2 text-xs text-zinc-400">{t("fileQc.unresolved")}</p>
			) : (
				<pre className="wrap-anywhere mt-2 max-h-80 overflow-auto whitespace-pre-wrap text-xs text-zinc-400">
					{JSON.stringify(value, null, 2)}
				</pre>
			)}
		</details>
	);
}

type Draft = {
	failed?: boolean;
	reviewStatus: FileQcFindingItem["reviewStatus"];
	note: string;
	intentional: boolean;
};
type DraftProps = {
	onSaved: (item: FileQcFindingItem) => void;
	draft?: Draft;
	updateDraft: (value: Draft | undefined) => void;
};

function FindingReview({
	draft,
	updateDraft,
	onSaved,
	id,
	finding,
	canConfirmIntent,
}: DraftProps & {
	id: string;
	finding: FileQcFindingItem;
	canConfirmIntent: boolean;
}) {
	const { t } = useT();
	const canReview = useMutationAccess("qc.files.review");
	const queryClient = useQueryClient();
	const controlId = useId();
	const values = draft ?? {
		reviewStatus: finding.reviewStatus,
		note: finding.reviewNote ?? "",
		intentional: finding.confirmedIntentional === true,
	};
	const { reviewStatus, note, intentional } = values;
	const mutationKey = ["file-qc-review", id, finding.id, finding.reviewedAt];
	const saving = useIsMutating({ mutationKey }) > 0;
	const confirmedIntentional =
		canConfirmIntent && reviewStatus === "CONFIRMED" && intentional;
	const review = useMutation({
		mutationKey,
		mutationFn: () =>
			apiFetch<FileQcFindingItem>(
				`/api/file-qc/jobs/${id}/findings/${finding.id}`,
				{
					method: "PATCH",
					body: JSON.stringify({
						reviewStatus,
						reviewNote: note.trim() || undefined,
						...(confirmedIntentional || finding.confirmedIntentional
							? { confirmedIntentional }
							: {}),
						expectedReviewedAt: finding.reviewedAt,
					}),
				},
			),
		onError: () => updateDraft({ ...values, failed: true }),
		onSuccess: (item) => {
			updateDraft(undefined);
			if (item?.id === finding.id && item.reviewedAt) onSaved(item);
			return Promise.all([
				queryClient.invalidateQueries({ queryKey: detailKey(id) }),
				queryClient.invalidateQueries({ queryKey: ["file-qc-jobs"] }),
				queryClient.invalidateQueries({
					queryKey: ["file-qc-intentional-reference", id],
				}),
			]);
		},
	});
	const needsReason =
		reviewStatus === "WAIVED" ||
		(reviewStatus === "FALSE_POSITIVE" && finding.severity === "WARN") ||
		confirmedIntentional;
	const changed =
		reviewStatus !== finding.reviewStatus ||
		note.trim() !== (finding.reviewNote ?? "") ||
		(canConfirmIntent &&
			confirmedIntentional !== (finding.confirmedIntentional === true));
	return canReview ? (
		<form
			className="space-y-2"
			onSubmit={(event) => {
				event.preventDefault();
				if (canReview && changed && !saving && (!needsReason || note.trim()))
					review.mutate();
			}}
		>
			<FieldRow>
				<Field
					label={t("fileQc.reviewStatus")}
					tooltip={t("fileQc.studio.reviewHint")}
					htmlFor={`${controlId}-status`}
				>
					<SelectNative
						id={`${controlId}-status`}
						value={reviewStatus}
						onChange={(event) => {
							updateDraft({
								...values,
								reviewStatus: event.target
									.value as FileQcFindingItem["reviewStatus"],
								intentional: event.target.value === "CONFIRMED" && intentional,
							});
						}}
						disabled={saving}
					>
						{reviewStatuses
							.filter(
								(status) =>
									finding.severity !== "FATAL" ||
									status === "OPEN" ||
									status === "CONFIRMED",
							)
							.map((status) => (
								<option key={status} value={status}>
									{t(`fileQc.review.${status}`)}
								</option>
							))}
					</SelectNative>
				</Field>
				{canConfirmIntent && reviewStatus === "CONFIRMED" ? (
					<label className="flex w-fit items-center gap-2 text-sm text-zinc-200">
						<input
							type="checkbox"
							className="size-4 accent-emerald-500"
							checked={intentional}
							disabled={saving}
							onChange={(event) =>
								updateDraft({ ...values, intentional: event.target.checked })
							}
						/>
						{t("fileQc.confirmIntentional")}
					</label>
				) : null}
				<Field label={t("fileQc.reviewReason")} htmlFor={`${controlId}-reason`}>
					<Input
						id={`${controlId}-reason`}
						value={note}
						onChange={(event) =>
							updateDraft({ ...values, note: event.target.value })
						}
						maxLength={1000}
						required={needsReason}
						disabled={saving}
					/>
				</Field>
				<FieldRowAction>
					<Button
						type="submit"
						size="sm"
						disabled={!changed || saving || (needsReason && !note.trim())}
					>
						{t("common.save")}
					</Button>
				</FieldRowAction>
			</FieldRow>
		</form>
	) : null;
}

function FindingCard({
	draft,
	updateDraft,
	onSaved,
	id,
	finding,
	finished,
	intakeReference,
	referenceQcJobId,
}: DraftProps & {
	id: string;
	finding: FileQcFindingItem;
	finished: boolean;
	intakeReference?: boolean;
	referenceQcJobId: string | null;
}) {
	const { t } = useT();
	const label = findingLabel(finding, useNamespace("fileQc").studio.rule);
	const qualityMissing =
		finding.category === "VIDEO_TECH" &&
		finding.ruleId === "VIDEO_PERCEPTUAL_QUALITY_UNAVAILABLE";
	const match = matchedIntake.safeParse(finding.measured).data
		?.referenceComparison;
	return (
		<article className="space-y-2 px-3 py-3">
			<div className="flex flex-wrap items-center gap-2">
				<strong className="wrap-anywhere font-medium text-sm text-zinc-100">
					{label}
				</strong>

				<Badge
					tone={
						finding.severity === "INFO"
							? "neutral"
							: finding.severity === "WARN"
								? "warn"
								: "error"
					}
				>
					{t(`fileQc.severity.${finding.severity}`)}
				</Badge>
				{finding.ignoredByRegion ? <Badge>{t("fileQc.ignored")}</Badge> : null}
				<Badge>{t(`fileQc.review.${finding.reviewStatus}`)}</Badge>
				{finding.confirmedIntentional ? (
					<Badge>{t("fileQc.intentional")}</Badge>
				) : null}
			</div>
			{qualityMissing ? (
				<>
					<p className="text-sm text-zinc-200">
						{t("fileQc.workflow.qualityMissing")}{" "}
						<Link href="/qc" className="text-emerald-300 underline">
							{t("nav.vmafLab")}
						</Link>
					</p>
					<details className="wrap-anywhere text-xs text-zinc-400">
						<summary className="cursor-pointer">{finding.ruleId}</summary>
						{finding.message}
					</details>
				</>
			) : label !== finding.ruleId ? (
				<details className="wrap-anywhere text-xs text-zinc-400">
					<summary className="cursor-pointer">{finding.ruleId}</summary>
					{finding.message}
				</details>
			) : (
				<p className="wrap-anywhere text-sm text-zinc-200">{finding.message}</p>
			)}
			{match && match.matchedIntakeReportId === referenceQcJobId ? (
				<p className="flex flex-wrap gap-x-3 text-xs text-zinc-300">
					<Link
						href={`/qc/files/${match.matchedIntakeReportId}`}
						className="text-emerald-300 hover:underline"
					>
						{match.status === "CINEMATIC_MATCH"
							? t("fileQc.reference")
							: t("fileQc.matchedIntake")}
					</Link>
					<span>
						{t("fileQc.originalSeverity", {
							severity: t(`fileQc.severity.${match.originalSeverity}`),
						})}
					</span>
				</p>
			) : null}
			<dl className="flex flex-wrap gap-x-4 gap-y-1">
				{finding.streamIndex !== null ? (
					<Fact title={t("fileQc.stream")}>{finding.streamIndex}</Fact>
				) : null}
				{finding.startSec !== null ||
				finding.timecodeStart ||
				finding.startFrame !== null ? (
					<Fact title={t("fileQc.from")}>
						{[
							finding.timecodeStart,
							finding.startSec === null ? null : `${finding.startSec} s`,
							finding.startFrame === null ? null : `#${finding.startFrame}`,
						]
							.filter((value) => value !== null)
							.join(" · ")}
					</Fact>
				) : null}
				{finding.endSec !== null ||
				finding.timecodeEnd ||
				finding.endFrame !== null ? (
					<Fact title={t("fileQc.to")}>
						{[
							finding.timecodeEnd,
							finding.endSec === null ? null : `${finding.endSec} s`,
							finding.endFrame === null ? null : `#${finding.endFrame}`,
						]
							.filter((value) => value !== null)
							.join(" · ")}
					</Fact>
				) : null}
			</dl>
			{finding.reviewNote ? (
				<p className="wrap-anywhere text-xs text-zinc-400">
					{finding.reviewNote}
				</p>
			) : null}
			<div className="grid gap-2 sm:grid-cols-2">
				<JsonDetails title={t("fileQc.measured")} value={finding.measured} />
				{finding.expected === null ? null : (
					<JsonDetails title={t("fileQc.expected")} value={finding.expected} />
				)}
			</div>
			{finished ? (
				<FindingReview
					draft={draft}
					onSaved={onSaved}
					updateDraft={updateDraft}
					key={finding.reviewedAt ?? "open"}
					id={id}
					finding={finding}
					canConfirmIntent={Boolean(
						intakeReference &&
							(finding.severity === "WARN" || finding.severity === "ERROR") &&
							finding.streamIndex !== null &&
							finding.streamIndex >= 0 &&
							fileQcReferenceRule(finding.ruleId, finding.category) &&
							fileQcReviewedInterval(finding.startSec, finding.endSec),
					)}
				/>
			) : null}
		</article>
	);
}

export function FileQcDetailClient({
	id,
	assetOrganizationId,
	canPreviewEvidence = false,
}: {
	id: string;
	assetOrganizationId?: string;
	canPreviewEvidence?: boolean;
}) {
	const { t, locale } = useT();
	const queryClient = useQueryClient();
	const canCancel = useMutationAccess("qc.files.cancel");
	const savingReview =
		useIsMutating({ mutationKey: ["file-qc-review", id] }) > 0;
	const canStart = useMutationAccess("qc.files.start");
	// Moving through the navigator unmounts the editor. Keep unsaved text only
	// for this organization, job and exact review revision, never in storage.
	const [drafts, setDrafts] = useState<Map<string, Draft>>(() => {
		return new Map();
	});
	const [savedKey, setSavedKey] = useState<string>();
	function draftKey(item: FileQcFindingItem) {
		return JSON.stringify([assetOrganizationId, id, item.id, item.reviewedAt]);
	}
	const detail = useInfiniteQuery({
		queryKey: detailKey(id),
		queryFn: ({ pageParam }) =>
			apiFetch<FileQcDetail>(
				`/api/file-qc/jobs/${id}${pageParam ? `?findingCursor=${encodeURIComponent(pageParam)}` : ""}`,
			),
		initialPageParam: "",
		getNextPageParam: (page) => page.nextFindingCursor,
		refetchInterval: (query) => {
			const job = query.state.data?.pages[0];
			return job && isActiveFileQcStatus(job.status) ? 3000 : false;
		},
	});
	const cancel = useMutation({
		mutationFn: () =>
			apiFetch(`/api/file-qc/jobs/${id}/cancel`, { method: "POST" }),
		onSuccess: () =>
			Promise.all([
				queryClient.invalidateQueries({ queryKey: detailKey(id) }),
				queryClient.invalidateQueries({ queryKey: ["file-qc-jobs"] }),
			]),
	});
	const job = detail.data?.pages[0];
	const findings = detail.data?.pages.flatMap((page) => page.findings) ?? [];
	// Appending a page clears a refetch error but leaves earlier pages
	// stale. Recover those pages with Refresh before appending or exporting.
	const updating = savingReview || detail.fetchStatus !== "idle";
	const summaryPending = detail.isRefetchError
		? "refresh"
		: updating || detail.isError
			? "pending"
			: undefined;
	const active = job && isActiveFileQcStatus(job.status);
	const finished = job?.status === "FINISHED";
	const audio = audioInventory.safeParse(job?.structuralProbe);
	const remediationProfile = remediationProfileSnapshot.safeParse(
		job?.profileSnapshot,
	);
	const provenance = verifiedProvenance.safeParse(job?.provenance);
	const versionId = job?.sourceIdentity?.versionId;
	const structureVersionId = versionId === "null" ? undefined : versionId;
	const constraints = constraintsSchema.safeParse(job?.signalSummary);
	const structureOnly = job?.mode === "FAST_STRUCTURAL";
	const [inspectId, inspect] = useState<string>();
	const target =
		canStart && job ? reportLocation(job, assetOrganizationId) : null;
	const downloads = [
		{ format: "json", Icon: FileJson, label: t("fileQc.json") },
		{ format: "pdf", Icon: FileText, label: t("fileQc.pdf") },
		{
			format: locale === "ja" ? "notice-ja" : "notice-en",
			label: t("fileQc.notice"),
			Icon: Mail,
		},
	];
	return (
		<section className="space-y-4">
			<Link
				href="/qc/files"
				className="text-sm text-emerald-300 hover:underline"
			>
				{t("fileQc.title")}
			</Link>
			{detail.isPending ? (
				<p role="status" className="text-sm text-zinc-400">
					{t("common.loading")}
				</p>
			) : null}
			{detail.isError ? (
				<p role="alert" className="text-red-300 text-sm">
					{t("fileQc.loadFailed")}
				</p>
			) : null}
			{job ? (
				<>
					<header className="flex flex-wrap items-start justify-between gap-3">
						<div className="min-w-0">
							<h1 className="wrap-anywhere mb-2 font-semibold text-xl text-zinc-50">
								{job.objectKey ?? t("fileQc.detail")}
							</h1>
							<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
								<p className="wrap-anywhere text-sm text-zinc-400">
									{job.bucket ? <>{job.bucket} · </> : null}
									{t(`fileQc.direction.${job.direction}`)}
								</p>
								<div aria-live="polite">
									<FileQcState {...job} />
									{canStart &&
									job.stageGate &&
									!detail.isRefetchError &&
									!detail.isFetching &&
									!summaryPending ? (
										<GateStatus
											gate={job.stageGate}
											status={job.status}
											verdict={job.verdict}
											direction={job.direction}
										/>
									) : null}
								</div>
							</div>
						</div>
						<div className="flex flex-wrap gap-2">
							{finished &&
							job.id === id &&
							job.direction === "OUTPUT" &&
							assetOrganizationId ? (
								<QcDownload
									job={job}
									organizationId={assetOrganizationId}
									pending={!!summaryPending}
								/>
							) : null}
							{finished && assetOrganizationId ? (
								<div className="flex flex-wrap gap-2">
									{downloads
										.filter(({ format }) => !structureOnly || format === "json")
										.map(({ format, label, Icon }) => (
											<a
												key={format}
												download
												className={buttonVariants({
													variant: "secondary",
													size: "sm",
												})}
												href={bindPassiveRequestUrl(
													`/api/file-qc/jobs/${id}/report?format=${format}`,
													assetOrganizationId,
												)}
											>
												<Icon size={14} aria-hidden />
												{label}
											</a>
										))}
								</div>
							) : null}
							{target && (structureOnly || job.direction === "INTAKE") ? (
								<Button size="sm" onClick={() => inspect(job.id)}>
									{structureOnly
										? t("fileQc.workflow.runFull")
										: locale === "ja"
											? "入力 QC を再実行"
											: "Run intake QC again"}
								</Button>
							) : null}
							{target ? (
								<Link
									href={`/storage?qcFolder=${job.id}`}
									className={buttonVariants({
										variant: "secondary",
										size: "sm",
									})}
								>
									{t("fileQc.workflow.folder")}
								</Link>
							) : null}
							{canStart && job.intentionalIntake ? (
								<Link
									href={`/storage?qcInput=${job.id}`}
									className={buttonVariants({
										variant: "secondary",
										size: "sm",
									})}
								>
									{t("fileQc.chooseOutputCopy")}
								</Link>
							) : null}
							{active && canCancel && !job.cancelRequestedAt ? (
								<Button
									variant="destructive"
									size="sm"
									disabled={cancel.isPending}
									onClick={() => {
										if (canCancel) cancel.mutate();
									}}
								>
									{t("fileQc.cancelJob")}
								</Button>
							) : null}
							<Button
								variant="ghost"
								size="sm"
								disabled={detail.isFetching}
								onClick={() => {
									void detail.refetch();
									// Keep successful series cached. A transient failure should
									// be recoverable without dropping unsaved review notes.
									void queryClient.refetchQueries({
										queryKey: reviewAudioKey(assetOrganizationId, job.id),
										type: "active",
										predicate: (query) => query.state.status === "error",
									});
								}}
							>
								<RefreshCw aria-hidden size={14} />
								{t("fileQc.refresh")}
							</Button>
						</div>
					</header>
					{(structureOnly || job.direction === "INTAKE") &&
					inspectId === job.id &&
					target ? (
						<FileQcStartDialog
							target={target}
							inspection={structureOnly ? job : undefined}
							onClose={() => inspect(undefined)}
						/>
					) : null}
					{!structureOnly &&
					canStart &&
					finished &&
					job.stageGate !== "UNVERSIONED" &&
					!structureVersionId &&
					!job.sourceIdentity?.generation &&
					job.objectKey ? (
						<p className="text-sm text-amber-300">
							{t("fileQc.workflow.unversioned")}
						</p>
					) : null}
					{job.status === "ERROR" ? (
						<p role="alert" className="text-red-300 text-sm">
							{t(
								job.error === "FILE_QC_INTAKE_APPROVAL_CHANGED"
									? "fileQc.approvalChanged"
									: "fileQc.processingFailed",
							)}{" "}
							{job.error ? <code>{job.error}</code> : null}
						</p>
					) : null}
					{cancel.isError ? (
						<p role="alert" className="text-red-300 text-sm">
							{t("fileQc.cancelFailed")}
						</p>
					) : null}
					{active && job.progressPct > 0 ? (
						<progress
							className="w-full"
							aria-label={t(`fileQc.status.${job.status}`)}
							value={job.progressPct}
							max={100}
						>
							{job.progressPct}%
						</progress>
					) : null}
					{!structureOnly && (finished || findings.length > 0) ? (
						<ReviewStudio
							key={JSON.stringify([id, assetOrganizationId])}
							job={job}
							findings={findings}
							summaryPending={summaryPending}
							saved={
								savedKey && !drafts.has(savedKey) && !summaryPending
									? findings.find((item) => draftKey(item) === savedKey)
									: undefined
							}
							organizationId={assetOrganizationId}
							canPreview={finished && canPreviewEvidence}
							failedSaves={findings.filter(
								(item) => drafts.get(draftKey(item))?.failed,
							)}
							more={
								detail.hasNextPage ? (
									<Button
										variant="secondary"
										size="sm"
										disabled={updating || detail.isRefetchError}
										onClick={() =>
											detail.fetchNextPage({ cancelRefetch: false })
										}
									>
										{t("fileQc.more")}
									</Button>
								) : null
							}
							renderDetail={(finding) => (
								<>
									{finished && assetOrganizationId && job.objectKey && (
										<SceneAssessment
											key={JSON.stringify([
												assetOrganizationId,
												id,
												finding.id,
											])}
											item={finding}
											id={id}
											org={assetOrganizationId}
										/>
									)}
									<FindingCard
										onSaved={(item) => setSavedKey(draftKey(item))}
										draft={drafts.get(draftKey(finding))}
										updateDraft={(value) =>
											setDrafts((previous) => {
												const next = new Map(previous);
												if (value) next.set(draftKey(finding), value);
												else next.delete(draftKey(finding));
												return next;
											})
										}
										key={finding.id}
										id={id}
										finding={finding}
										finished={finished}
										intakeReference={job.intentionalIntake !== undefined}
										referenceQcJobId={job.referenceQcJobId}
									/>
								</>
							)}
						/>
					) : null}
					<InspectionSummary job={job} />
					<details
						open={structureOnly ? true : undefined}
						className="rounded-md border border-zinc-800 px-3 py-2"
					>
						<summary className="cursor-pointer text-sm font-medium text-zinc-200">
							{locale === "ja" ? "技術情報" : "Technical details"}
						</summary>
						<div className="mt-2 space-y-2">
							<section className="space-y-2">
								<h2 className="font-medium text-sm text-zinc-100">
									{t("fileQc.provenance")}
								</h2>
								{structureOnly && job.acquisition ? (
									<>
										<p className="text-sm text-zinc-400">
											{t("fileQc.notAssessed")}
										</p>
										<dl className="grid gap-2 sm:grid-cols-2">
											<Fact
												title={t(
													structureVersionId
														? "fileQc.inspectionVersionId"
														: "fileQc.inspectionEtag",
												)}
											>
												<code>
													{structureVersionId ??
														job.sourceIdentity?.etag ??
														t("fileQc.unresolved")}
												</code>
											</Fact>
											<Fact title={t("fileQc.toolVersions")}>
												ffprobe {job.acquisition.tools.ffprobeVersion} ·
												MediaInfo {job.acquisition.tools.mediaInfoVersion}
											</Fact>
											<Fact title={t("fileQc.structureBytesRead")}>
												{formatBytes(job.acquisition.bytesTransferred)}
											</Fact>
											<Fact title={t("fileQc.structureRangeRequests")}>
												{job.acquisition.requests.range}
											</Fact>
										</dl>
									</>
								) : provenance.success ? (
									<dl className="grid gap-2 sm:grid-cols-2">
										<Fact title="SHA-256">
											<code>{provenance.data.target.sha256}</code>
										</Fact>
										{provenance.data.target.objectVersion ? (
											<Fact title={t("fileQc.sourceVersion")}>
												<code>{provenance.data.target.objectVersion}</code>
											</Fact>
										) : null}
										<Fact title={t("fileQc.profileDigest")}>
											<code>{provenance.data.target.profileDigest}</code>
										</Fact>
										<Fact title={t("fileQc.toolVersions")}>
											{[
												["FFmpeg", provenance.data.runtime.ffmpegVersion],
												["ffprobe", provenance.data.runtime.ffprobeVersion],
												["MediaInfo", provenance.data.runtime.mediaInfoVersion],
											]
												.map(
													([name, version]) =>
														`${name} ${version ?? t("fileQc.unresolved")}`,
												)
												.join(" · ")}
										</Fact>
									</dl>
								) : (
									<p className="text-sm text-zinc-400">
										{t("fileQc.unresolved")}
									</p>
								)}
							</section>
							<JsonDetails
								title={t("fileQc.measurements")}
								value={job.structuralProbe}
							/>
							{!structureOnly ? (
								<JsonDetails
									title={t("fileQc.signals")}
									value={job.signalSummary}
								/>
							) : null}
						</div>
					</details>
					{job.recommendedActions !== null ? (
						<JsonDetails
							title={t("fileQc.actions")}
							value={job.recommendedActions}
						/>
					) : null}
					{constraints.success &&
					constraints.data.artifactConstraintResults.length > 0 ? (
						<section className="space-y-2">
							<h2 className="font-medium text-sm text-zinc-100">
								{t("fileQc.specResults")}
							</h2>
							<ul className="divide-y divide-zinc-800 rounded-md border border-zinc-800">
								{constraints.data.artifactConstraintResults.map(
									({ id: ruleId, requirement, path, outcome }) => {
										const result =
											typeof outcome === "string" ? outcome : "fail";
										return (
											<li
												key={ruleId}
												className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
											>
												<div className="wrap-anywhere text-sm text-zinc-200">
													{requirement}
													<div className="text-xs text-zinc-400">{path}</div>
												</div>
												<Badge
													tone={
														result === "pass"
															? "ok"
															: result === "skippedOptional"
																? "warn"
																: "error"
													}
												>
													{t(`fileQc.constraint.${result}`)}
												</Badge>
											</li>
										);
									},
								)}
							</ul>
						</section>
					) : null}
					{finished && !structureOnly ? (
						<FileQcRemediationPanel
							id={id}
							allowStart={
								remediationProfile.success &&
								supportsFileQcRemediationOutputProfile(
									remediationProfile.data.rules.standardProfile,
								)
							}
							recommendedActions={job.recommendedActions}
							audioIndexes={
								audio.success ? audio.data.audio.map(({ index }) => index) : []
							}
						/>
					) : null}
				</>
			) : null}
		</section>
	);
}
