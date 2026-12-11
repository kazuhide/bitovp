"use client";

import { deriveProviderLifecycle } from "@bitovp/core";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { activityQuery } from "@/lib/activity-query";
import { apiFetch } from "@/lib/api";
import { useT } from "@/lib/i18n/context";
import { MoqPlayerPreview } from "./moq-player-preview";

export function MoqStandalone({
	channelId,
	runId,
}: {
	channelId: string;
	runId: string;
}) {
	const { t } = useT();
	const active = useQuery({
		queryKey: ["moq-live-run-active", channelId, runId],
		...activityQuery("live", {
			channelId,
			runId,
			kinds: ["channel"],
			watch: (data) =>
				(data as { followRun?: boolean } | undefined)?.followRun === true,
		}),
		queryFn: async () => {
			const row = await apiFetch<{
				name?: string;
				status?: string;
				currentRun?: {
					id?: string;
					status?: string;
					endedAt?: string | null;
					providerStatus?: string | null;
					providerTerminalAt?: string | null;
				} | null;
			}>(`/api/live-channels/${channelId}`);
			const run = row.currentRun;
			// Restart updates the channel before the Worker clears the run's end.
			const mayResume =
				row.status === "PROVISIONING" ||
				(row.status === "ERROR" && run?.status === "ERROR");
			const followRun =
				run?.id === runId &&
				row.status !== "STOPPED" &&
				run.status !== "STOPPED" &&
				deriveProviderLifecycle(run, Date.now()) !== "TERMINAL" &&
				(!run.endedAt || mayResume);
			return {
				name: typeof row.name === "string" ? row.name : null,
				followRun,
				isCurrent:
					followRun && row.status === "RUNNING" && run.status === "RUNNING",
			};
		},
	});
	return (
		<section className="mx-auto min-w-0 max-w-7xl space-y-4">
			<header className="min-w-0 space-y-1">
				<Link
					href={`/live/${channelId}`}
					className="inline-flex min-h-7 items-center gap-1.5 text-xs text-zinc-400 hover:text-zinc-200"
				>
					<ArrowLeft aria-hidden className="size-3.5" />
					{t("moqPlayback.backToChannel")}
				</Link>
				<h1 className="break-words font-semibold text-xl text-zinc-100">
					{t("moqPlayback.title")}
				</h1>
				{active.data?.name ? (
					<p className="break-words text-sm text-zinc-400">
						{active.data.name}
					</p>
				) : null}
			</header>
			{active.isPending ? (
				<p role="status" className="text-sm text-zinc-400">
					{t("moqPlayback.loading")}
				</p>
			) : active.isError ? (
				<p role="alert" className="text-sm text-zinc-400">
					{t("moqPlayback.unavailable")}
				</p>
			) : null}
			<MoqPlayerPreview
				channelId={channelId}
				runId={runId}
				active={active.data?.isCurrent === true}
				standalone
			/>
		</section>
	);
}
