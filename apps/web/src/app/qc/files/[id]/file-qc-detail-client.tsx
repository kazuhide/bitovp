"use client";

import {
	fileQcReferenceRule,
	fileQcReviewedInterval,
	standardFileQcProfileSchema,
	supportsFileQcRemediationOutputProfile,
} from "@bitovp/core";
import {
	useInfiniteQuery,
	useMutation,
	useQueryClient,
} from "@tanstack/react-query";
import Link from "next/link";
import { type ReactNode, useId, useRef, useState } from "react";
import { z } from "zod";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Field, FieldRow, FieldRowAction } from "@/components/ui/field";
import { Input, SelectNative } from "@/components/ui/input";
import { apiFetch } from "@/lib/api";
import { useMutationAccess } from "@/lib/auth/use-role-access";
import { formatBytes } from "@/lib/format";
import { useT } from "@/lib/i18n/context";
import { bindPassiveRequestUrl } from "@/lib/passive-request";
import { FileQcState } from "../file-qc-badges";
import {
	type FileQcDetail,
	type FileQcFindingItem,
	fileQcPlaybackRange,
	fileQcPlaybackVideo,
	isActiveFileQcStatus,
} from "../file-qc-shared";
import { FileQcFindingPlayback } from "./file-qc-finding-playback";
import { FileQcRemediationPanel } from "./file-qc-remediation-panel";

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
const severities = ["FATAL", "ERROR", "WARN", "INFO"] as const;
const matchedIntake = z.object({
	referenceComparison: z.object({
		status: z.literal("MATCHED"),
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

function FindingReview({
	id,
	finding,
	canConfirmIntent,
}: {
	id: string;
	finding: FileQcFindingItem;
	canConfirmIntent: boolean;
}) {
	const { t } = useT();
	const canReview = useMutationAccess("qc.files.review");
	const queryClient = useQueryClient();
	const controlId = useId();
	const [reviewStatus, setReviewStatus] = useState(finding.reviewStatus);
	const [note, setNote] = useState(finding.reviewNote ?? "");
	const [intentional, setIntentional] = useState(
		finding.confirmedIntentional === true,
	);
	const confirmedIntentional =
		canConfirmIntent && reviewStatus === "CONFIRMED" && intentional;
	const review = useMutation({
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
		onSuccess: () =>
			Promise.all([
				queryClient.invalidateQueries({ queryKey: detailKey(id) }),
				queryClient.invalidateQueries({
					queryKey: ["file-qc-intentional-reference", id],
				}),
			]),
	});
	const needsReason = reviewStatus === "WAIVED" || confirmedIntentional;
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
				if (
					canReview &&
					changed &&
					!review.isPending &&
					(!needsReason || note.trim())
				)
					review.mutate();
			}}
		>
			<FieldRow>
				<Field label={t("fileQc.reviewStatus")} htmlFor={`${controlId}-status`}>
					<SelectNative
						id={`${controlId}-status`}
						value={reviewStatus}
						onChange={(event) => {
							setReviewStatus(
								event.target.value as FileQcFindingItem["reviewStatus"],
							);
							if (event.target.value !== "CONFIRMED") setIntentional(false);
						}}
						disabled={review.isPending}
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
							disabled={review.isPending}
							onChange={(event) => setIntentional(event.target.checked)}
						/>
						{t("fileQc.confirmIntentional")}
					</label>
				) : null}
				<Field label={t("fileQc.reviewReason")} htmlFor={`${controlId}-reason`}>
					<Input
						id={`${controlId}-reason`}
						value={note}
						onChange={(event) => setNote(event.target.value)}
						maxLength={1000}
						required={needsReason}
						disabled={review.isPending}
					/>
				</Field>
				<FieldRowAction>
					<Button
						type="submit"
						size="sm"
						disabled={
							!changed || review.isPending || (needsReason && !note.trim())
						}
					>
						{t("common.save")}
					</Button>
				</FieldRowAction>
			</FieldRow>
			{review.isError ? (
				<p role="alert" className="basis-full text-red-300 text-xs">
					{t("fileQc.reviewFailed")}
				</p>
			) : null}
		</form>
	) : null;
}

function FindingCard({
	id,
	finding,
	finished,
	intakeReference,
	referenceQcJobId,
	assetOrganizationId,
	previewOpen,
	setPreview,
}: {
	id: string;
	finding: FileQcFindingItem;
	finished: boolean;
	intakeReference?: boolean;
	referenceQcJobId: string | null;
	assetOrganizationId?: string;
	previewOpen: boolean;
	setPreview?: (findingId: string | null) => void;
}) {
	const { t } = useT();
	const previewButton = useRef<HTMLButtonElement>(null);
	const match = matchedIntake.safeParse(finding.measured).data
		?.referenceComparison;
	const thumbnail =
		finding.hasEvidenceThumbnail && assetOrganizationId
			? bindPassiveRequestUrl(
					`/api/file-qc/jobs/${id}/findings/${finding.id}/thumbnail`,
					assetOrganizationId,
				)
			: null;
	return (
		<li className="space-y-2 px-3 py-3">
			<div className="flex flex-wrap items-center gap-2">
				<strong className="wrap-anywhere font-medium text-sm text-zinc-100">
					{finding.ruleId}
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
			<p className="wrap-anywhere text-sm text-zinc-200">{finding.message}</p>
			{match && match.matchedIntakeReportId === referenceQcJobId ? (
				<p className="flex flex-wrap gap-x-3 text-xs text-zinc-300">
					<Link
						href={`/qc/files/${match.matchedIntakeReportId}`}
						className="text-emerald-300 hover:underline"
					>
						{t("fileQc.matchedIntake")}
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
			{thumbnail ? (
				// Evidence is served by the tenant-pinned route and bypasses the shared image cache.
				// biome-ignore lint/performance/noImgElement: do not cache private evidence through the image optimizer.
				<img
					src={thumbnail}
					alt={t("fileQc.thumbnail")}
					loading="lazy"
					className="w-full max-w-xs rounded object-contain"
				/>
			) : null}
			{assetOrganizationId && setPreview ? (
				<>
					<Button
						ref={previewButton}
						type="button"
						size="sm"
						variant="secondary"
						aria-expanded={previewOpen}
						onClick={() => setPreview(previewOpen ? null : finding.id)}
					>
						{t("fileQc.playFinding")}
					</Button>
					{previewOpen ? (
						<FileQcFindingPlayback
							jobId={id}
							findingId={finding.id}
							organizationId={assetOrganizationId}
							label={finding.ruleId}
							onClose={() => {
								setPreview(null);
								previewButton.current?.focus();
							}}
						/>
					) : null}
				</>
			) : null}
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
		</li>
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
	const canStart = useMutationAccess("qc.files.start");
	const [severity, setSeverity] = useState<string>("");
	const [previewFindingId, setPreviewFindingId] = useState<string | null>(null);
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
	const visibleFindings = severity
		? findings.filter((finding) => finding.severity === severity)
		: findings;
	const active = job && isActiveFileQcStatus(job.status);
	const finished = job?.status === "FINISHED";
	const audio = audioInventory.safeParse(job?.structuralProbe);
	const remediationProfile = remediationProfileSnapshot.safeParse(
		job?.profileSnapshot,
	);
	const provenance = verifiedProvenance.safeParse(job?.provenance);
	const versionId = job?.sourceIdentity?.versionId;
	const structureVersionId = versionId === "null" ? undefined : versionId;
	const playbackVideo =
		canPreviewEvidence &&
		assetOrganizationId &&
		job?.canPreviewFindings &&
		job.objectKey
			? fileQcPlaybackVideo(job.objectKey, job.structuralProbe)
			: null;
	const constraints = constraintsSchema.safeParse(job?.signalSummary);
	const structureOnly = job?.mode === "FAST_STRUCTURAL";
	const downloads = [
		{ format: "json", label: t("fileQc.json") },
		{ format: "pdf", label: t("fileQc.pdf") },
		{
			format: locale === "ja" ? "notice-ja" : "notice-en",
			label: t("fileQc.notice"),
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
							<p className="wrap-anywhere mb-2 text-sm text-zinc-400">
								{job.bucket ? <>{job.bucket} · </> : null}
								{t(`fileQc.direction.${job.direction}`)}
							</p>
							<div aria-live="polite">
								<FileQcState {...job} />
							</div>
						</div>
						<div className="flex flex-wrap gap-2">
							{canStart && job.intentionalIntake?.hasConfirmedFindings ? (
								<Link
									href="/storage"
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
								onClick={() => detail.refetch()}
							>
								{t("fileQc.refresh")}
							</Button>
						</div>
					</header>
					{job.status === "ERROR" ? (
						<p role="alert" className="text-red-300 text-sm">
							{t("fileQc.processingFailed")}{" "}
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
					{finished && assetOrganizationId ? (
						<div className="flex flex-wrap gap-2">
							{downloads
								.filter(({ format }) => !structureOnly || format === "json")
								.map(({ format, label }) => (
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
										{label}
									</a>
								))}
						</div>
					) : null}
					<section className="space-y-2 rounded-md border border-zinc-800 p-3">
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
										ffprobe {job.acquisition.tools.ffprobeVersion} · MediaInfo{" "}
										{job.acquisition.tools.mediaInfoVersion}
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
							<p className="text-sm text-zinc-400">{t("fileQc.unresolved")}</p>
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
					{!structureOnly ? (
						<section className="space-y-2">
							<FieldRow className="justify-between">
								<h2 className="font-medium text-sm text-zinc-100">
									{t("fileQc.findings")}
								</h2>
								{findings.length > 0 ? (
									<Field
										label={t("fileQc.filterSeverity")}
										htmlFor="file-qc-severity"
									>
										<SelectNative
											id="file-qc-severity"
											value={severity}
											onChange={(event) => setSeverity(event.target.value)}
										>
											<option value="">{t("fileQc.allSeverities")}</option>
											{severities.map((value) => (
												<option key={value} value={value}>
													{t(`fileQc.severity.${value}`)}
												</option>
											))}
										</SelectNative>
									</Field>
								) : null}
							</FieldRow>
							{visibleFindings.length > 0 ? (
								<ul className="divide-y divide-zinc-800 rounded-md border border-zinc-800">
									{visibleFindings.map((finding) => (
										<FindingCard
											key={finding.id}
											id={id}
											finding={finding}
											finished={finished}
											intakeReference={job.intentionalIntake !== undefined}
											referenceQcJobId={job.referenceQcJobId}
											assetOrganizationId={assetOrganizationId}
											previewOpen={previewFindingId === finding.id}
											setPreview={
												playbackVideo &&
												fileQcPlaybackRange(playbackVideo, finding)
													? setPreviewFindingId
													: undefined
											}
										/>
									))}
								</ul>
							) : (
								<p className="text-sm text-zinc-400">
									{t(
										!finished
											? "fileQc.unresolved"
											: findings.length
												? "fileQc.noMatchingFindings"
												: "fileQc.noFindings",
									)}
								</p>
							)}
							{detail.hasNextPage ? (
								<Button
									variant="secondary"
									size="sm"
									disabled={detail.isFetchingNextPage}
									onClick={() => detail.fetchNextPage()}
								>
									{t("fileQc.more")}
								</Button>
							) : null}
						</section>
					) : null}
				</>
			) : null}
		</section>
	);
}
