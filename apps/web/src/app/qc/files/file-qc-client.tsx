"use client";

import { useInfiniteQuery } from "@tanstack/react-query";
import { AudioLines } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { OperationsScope } from "@/components/operations-scope";
import { Button, buttonVariants } from "@/components/ui/button";
import { apiFetch } from "@/lib/api";
import { useMutationAccess } from "@/lib/auth/use-role-access";
import { formatDateTime } from "@/lib/format";
import { useNamespace, useT } from "@/lib/i18n/context";
import type { OperationsFilter } from "@/lib/operations-filter";
import { clock } from "./[id]/review-clock";
import { findingLabel } from "./[id]/review-label";
import { AdmReview } from "./adm-review";
import { FileQcState } from "./file-qc-badges";
import { type FileQcListItem, isActiveFileQcStatus } from "./file-qc-shared";
import { PackageReview, PackageToggle } from "./package-review";
import { allFiles, QueueFilters, visibleJobs } from "./stage-review";

export type FileQcJobPage = { items: FileQcListItem[]; nextCursor?: string };

function QueueSummary({
	summary,
}: {
	summary: NonNullable<FileQcListItem["queueSummary"]>;
}) {
	const { t } = useT();
	const labels = useNamespace("fileQc").studio.rule;
	return (
		<p className="wrap-anywhere mt-1 flex flex-wrap items-baseline gap-x-2 text-xs text-zinc-300">
			<span>{t("fileQc.queueSummary.count", { count: summary.count })}</span>
			<span
				className={
					summary.severity === "WARN" ? "text-amber-300" : "text-red-300"
				}
			>
				{t(`fileQc.severity.${summary.severity}`)} ·{" "}
				{findingLabel(summary, labels)}
			</span>
			{summary.unmeasured ? (
				<span>{t("fileQc.studio.unmeasured")}</span>
			) : summary.startSec !== null ? (
				<span className="font-mono tabular-nums">
					{clock(summary.startSec * 1000)}
				</span>
			) : null}
			<span>
				{summary.confirmedIntentional
					? t("fileQc.queueSummary.intentional")
					: t(`fileQc.review.${summary.reviewStatus}`)}
			</span>
		</p>
	);
}

export function FileQcClient({
	operations,
}: {
	operations?: OperationsFilter;
} = {}) {
	const { t } = useT();
	const canStart = useMutationAccess("qc.files.start");
	const [filter, change] = useState(allFiles);
	const [packages, showPackages] = useState(false);
	const [inspectAdm, toggleAdm] = useState(false);
	const jobs = useInfiniteQuery({
		queryKey: operations ? ["file-qc-jobs", operations] : ["file-qc-jobs"],
		queryFn: ({ pageParam }) => {
			const params = new URLSearchParams(operations);
			params.set("includeSummary", "1");
			if (pageParam) params.set("cursor", pageParam);
			return apiFetch<FileQcJobPage>(`/api/file-qc/jobs?${params}`);
		},
		initialPageParam: "",
		getNextPageParam: (page) => page.nextCursor,
		refetchInterval: (query) =>
			query.state.data?.pages.some((page) =>
				page.items.some((item) => isActiveFileQcStatus(item.status)),
			)
				? 3000
				: false,
	});
	const rows = jobs.data?.pages.flatMap((page) => page.items) ?? [];
	const visible = visibleJobs(rows, filter);
	const empty = !operations && jobs.isSuccess && rows.length === 0;
	return (
		<section className="space-y-4">
			<header className="flex flex-wrap items-center justify-between gap-3">
				<div>
					<Link href="/qc" className="text-sm text-emerald-400 hover:underline">
						{t("qc.title")}
					</Link>
					<h1 className="mt-1 font-semibold text-xl text-zinc-50">
						{t("fileQc.title")}
					</h1>
				</div>
				<div className="flex flex-wrap gap-2">
					<PackageToggle
						open={packages}
						toggle={() => showPackages((value) => !value)}
					/>
					{!empty ? (
						<Button
							variant="secondary"
							size="sm"
							aria-expanded={inspectAdm}
							onClick={() => toggleAdm((value) => !value)}
						>
							<AudioLines aria-hidden size={15} />
							{t("fileQc.adm.title")}
						</Button>
					) : null}
					<Link
						className={buttonVariants({ variant: "secondary", size: "sm" })}
						href="/qc/profiles"
					>
						{t("fileQc.profiles.title")}
					</Link>
					{!empty && canStart ? (
						<Link
							className={buttonVariants({ variant: "secondary", size: "sm" })}
							href="/storage"
						>
							{t("fileQc.browse")}
						</Link>
					) : null}
					<Button
						variant="ghost"
						size="sm"
						onClick={() => jobs.refetch()}
						disabled={jobs.isFetching}
					>
						{t("fileQc.refresh")}
					</Button>
				</div>
			</header>
			{packages ? <PackageReview /> : null}
			{operations ? (
				<OperationsScope
					filter={operations}
					unavailable={jobs.isError}
					empty={jobs.isSuccess && !rows.length}
				/>
			) : null}
			{empty ? (
				<div className="space-y-3 rounded-md border border-zinc-800 p-4">
					<p className="text-zinc-400 text-sm">{t("fileQc.empty")}</p>
					<div className="grid max-w-xl gap-2 sm:grid-cols-2">
						{canStart ? (
							<Link
								className={buttonVariants({ variant: "secondary" })}
								href="/storage"
							>
								{t("fileQc.workflow.openVideo")}
							</Link>
						) : null}
						<Button
							variant="secondary"
							aria-expanded={inspectAdm}
							onClick={() => toggleAdm((value) => !value)}
						>
							<AudioLines aria-hidden size={15} />
							{t("fileQc.workflow.openWav")}
						</Button>
					</div>
				</div>
			) : null}
			{inspectAdm ? <AdmReview /> : null}
			{rows.length > 0 ? (
				<QueueFilters
					filter={filter}
					change={change}
					rows={rows}
					visible={visible.length}
					more={jobs.hasNextPage}
				/>
			) : null}
			{jobs.isError ? (
				<p role="alert" className="text-red-300 text-sm">
					{t("fileQc.loadFailed")}
				</p>
			) : null}
			{jobs.isPending ? (
				<p role="status" className="text-zinc-400 text-sm">
					{t("common.loading")}
				</p>
			) : null}
			{rows.length > 0 ? (
				<ul className="divide-y divide-zinc-800 rounded-md border border-zinc-800">
					{visible.map((job) => (
						<li
							key={job.id}
							className="flex flex-wrap items-center justify-between gap-2 px-4 py-3"
						>
							<div className="min-w-0">
								<Link
									href={`/qc/files/${job.id}`}
									className="wrap-anywhere font-medium text-emerald-300 text-sm hover:underline"
								>
									{job.objectKey ?? t("fileQc.detail")}
								</Link>
								<p className="wrap-anywhere mt-0.5 text-xs text-zinc-400">
									{job.bucket ? <>{job.bucket} · </> : null}
									{t(`fileQc.direction.${job.direction}`)} ·{" "}
									{formatDateTime(job.createdAt)}
								</p>
								{canStart && job.queueSummary ? (
									<QueueSummary summary={job.queueSummary} />
								) : null}
							</div>
							<FileQcState {...job} />
						</li>
					))}
				</ul>
			) : null}
			{jobs.hasNextPage ? (
				<Button
					variant="secondary"
					size="sm"
					onClick={() => jobs.fetchNextPage()}
					disabled={jobs.isFetchingNextPage}
				>
					{t("fileQc.more")}
				</Button>
			) : null}
		</section>
	);
}
