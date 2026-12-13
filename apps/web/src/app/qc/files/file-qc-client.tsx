"use client";

import { useInfiniteQuery } from "@tanstack/react-query";
import { AudioLines } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import { apiFetch } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { useT } from "@/lib/i18n/context";
import { AdmReview } from "./adm-review";
import { FileQcState } from "./file-qc-badges";
import { type FileQcListItem, isActiveFileQcStatus } from "./file-qc-shared";

export type FileQcJobPage = { items: FileQcListItem[]; nextCursor?: string };

export function FileQcClient() {
	const { t } = useT();
	const [inspectAdm, toggleAdm] = useState(false);
	const jobs = useInfiniteQuery({
		queryKey: ["file-qc-jobs"],
		queryFn: ({ pageParam }) =>
			apiFetch<FileQcJobPage>(
				pageParam
					? `/api/file-qc/jobs?cursor=${encodeURIComponent(pageParam)}`
					: "/api/file-qc/jobs",
			),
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
					<Button
						variant="secondary"
						size="sm"
						aria-expanded={inspectAdm}
						onClick={() => toggleAdm((value) => !value)}
					>
						<AudioLines aria-hidden size={15} />
						{t("fileQc.adm.title")}
					</Button>
					<Link
						className={buttonVariants({ variant: "secondary", size: "sm" })}
						href="/qc/profiles"
					>
						{t("fileQc.profiles.title")}
					</Link>
					<Link
						className={buttonVariants({ variant: "secondary", size: "sm" })}
						href="/storage"
					>
						{t("fileQc.browse")}
					</Link>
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
			{inspectAdm ? <AdmReview /> : null}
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
			{jobs.isSuccess && rows.length === 0 ? (
				<p className="text-zinc-400 text-sm">{t("fileQc.empty")}</p>
			) : null}
			{rows.length > 0 ? (
				<ul className="divide-y divide-zinc-800 rounded-md border border-zinc-800">
					{rows.map((job) => (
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
