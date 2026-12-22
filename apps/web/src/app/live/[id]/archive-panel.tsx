"use client";

import {
	effectiveLivePlanForRun,
	historicalLiveChannelPlanSchema,
	type LiveChannelPlan,
} from "@bitovp/core";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useId, useMemo, useState } from "react";
import {
	InspectDialog,
	type InspectTarget,
} from "@/app/storage/inspect-dialog";
import { Button } from "@/components/ui/button";
import { SelectNative } from "@/components/ui/input";
import { apiFetch } from "@/lib/api";
import { useRoleAccess } from "@/lib/auth/use-role-access";
import { localizedCustomerError } from "@/lib/customer-error";
import { useT } from "@/lib/i18n/context";
import { DetailTitle } from "./detail-typography";

type ArchiveRun = {
	id: string;
	seq: number;
	outputPrefix: string;
	status: string;
};

/** Selecting a recording never changes live controls or the Live-to-VOD target. */
export function LiveArchivePanel({
	channelId,
	plan,
	run,
}: {
	channelId: string;
	plan: unknown;
	run: ArchiveRun | null;
}) {
	const { t } = useT();
	const allowed = useRoleAccess("OPERATOR");
	const selectId = useId();
	const [selectedId, setSelectedId] = useState<string>();
	const hasArchive = useMemo(
		() =>
			allowed &&
			historicalLiveChannelPlanSchema
				.safeParse(plan)
				.data?.muxings.some((m) => m.kind === "MP4"),
		[allowed, plan],
	);
	const history = useQuery({
		// Share the channel's existing capped run history, never storage contents.
		queryKey: ["live-channel-runs", channelId, run?.id, run?.status],
		queryFn: () =>
			apiFetch<{ runs: ArchiveRun[] }>(`/api/live-channels/${channelId}/runs`),
		enabled: Boolean(hasArchive && run && run.seq > 1),
	});
	if (!hasArchive || !run) return null;
	const previous =
		history.isSuccess && Array.isArray(history.data.runs)
			? history.data.runs.filter((r) => r.id !== run.id && r.seq < run.seq)
			: [];
	const options = [run, ...previous];
	const requestedId = selectedId ?? run.id;
	const selected = options.find((r) => r.id === requestedId);
	// Older builds could reuse the original path for multiple airings.
	// A file at a shared path cannot confirm which run produced it.
	const unique =
		selected &&
		typeof selected.outputPrefix === "string" &&
		(selected.outputPrefix !== "" || selected.seq === 1) &&
		options.filter((r) => r.outputPrefix === selected.outputPrefix).length ===
			1;
	const effective = unique ? effectiveLivePlanForRun(plan, selected) : null;
	return (
		<section
			className="mt-4 space-y-2 border-t border-zinc-800 pt-4"
			aria-label={t("liveArchive.title")}
		>
			<DetailTitle>{t("liveArchive.title")}</DetailTitle>
			{run.seq > 1 && history.isPending ? (
				<p role="status" className="text-xs text-zinc-400">
					{t("runs.loading")}
				</p>
			) : null}
			{run.seq > 1 && history.isError ? (
				<div
					role="alert"
					className="flex items-center gap-2 text-xs text-amber-400"
				>
					{t("runs.loadFailed")}
					<Button
						variant="secondary"
						size="sm"
						disabled={history.isFetching}
						onClick={() => history.refetch()}
					>
						{t("common.retry")}
					</Button>
				</div>
			) : null}
			{previous.length > 0 || selectedId ? (
				<div className="flex flex-wrap items-center gap-2">
					<label htmlFor={selectId} className="text-xs text-zinc-400">
						{t("liveArchive.recordingRun")}
					</label>
					<SelectNative
						id={selectId}
						className="w-auto max-w-full"
						value={requestedId}
						onChange={(e) => setSelectedId(e.target.value)}
					>
						{!selected ? (
							<option value={requestedId} disabled>
								{t("status.readUnavailable")}
							</option>
						) : null}
						{options.map((option) => (
							<option value={option.id} key={option.id}>
								{t("runs.seq", { n: option.seq })} · {option.status}
							</option>
						))}
					</SelectNative>
				</div>
			) : (
				<p className="text-xs text-zinc-400">
					{t("runs.seq", { n: run.seq })} · {run.status}
				</p>
			)}
			{selected && effective ? (
				<ArchiveInspection
					key={selected.id}
					effective={effective}
					status={selected.status}
				/>
			) : (
				<p role="status" className="text-xs text-amber-400">
					{t("liveArchive.runUnavailable")}
				</p>
			)}
		</section>
	);
}

/** Storage inspection is explicit and bounded; a planned filename is not proof of generation. */
function ArchiveInspection({
	effective,
	status,
}: {
	effective: LiveChannelPlan;
	status: string;
}) {
	const { t } = useT();
	const [target, setTarget] = useState<InspectTarget | null>(null);
	const inspect = useMutation({
		mutationFn: async (location: InspectTarget) => {
			// One exact-key-prefix page, only on click. The bounded probe needs
			// the listed size to aim at the true tail of a finalized MP4.
			const params = new URLSearchParams({
				bucket: location.bucket,
				prefix: location.objectKey,
				limit: "100",
			});
			const page = await apiFetch<{ objects: { key: string; size: number }[] }>(
				`/api/credentials/${location.credentialId}/storage/objects?${params}`,
				{ signal: AbortSignal.timeout(15_000) },
			);
			const matches = page.objects.filter(
				(object) => object.key === location.objectKey,
			);
			const size = matches[0]?.size;
			if (
				matches.length !== 1 ||
				size === undefined ||
				!Number.isSafeInteger(size) ||
				size <= 0
			)
				throw new Error("Archive size unavailable");
			return { ...location, objectSize: size };
		},
		onSuccess: setTarget,
	});
	const archives = effective.muxings.filter((m) => m.kind === "MP4");
	const targets = archives.flatMap((m) =>
		[
			...new Set([
				m.destination?.outputKey,
				...(effective.deliveryMirrors ?? []).map((o) => o.outputKey),
			]),
		].flatMap((key) => {
			const output = effective.outputs.find((o) => o.key === key);
			if (
				!output ||
				!["S3", "GENERIC_S3", "GCS", "AZURE"].includes(output.kind) ||
				!("bucket" in output) ||
				!m.destination
			)
				return [];
			const path = m.destination.path.replace(/^\/+|\/+$/g, "");
			return [
				{
					credentialId: output.credentialId,
					bucket: output.bucket,
					objectKey: path ? `${path}/${m.filename}` : m.filename,
					filename: m.filename,
				},
			];
		}),
	);
	return (
		<>
			<p className="text-xs text-zinc-400">
				{t("liveArchive.verifyAfterStop")}
			</p>
			{inspect.isError ? (
				<p role="alert" className="text-xs text-red-400">
					{localizedCustomerError(t, inspect.error, "storage.listFailed")}
				</p>
			) : null}
			<ul className="space-y-2">
				{targets.map(({ filename, ...location }) => (
					<li
						key={`${location.credentialId}:${location.bucket}:${location.objectKey}`}
						className="flex flex-wrap items-center justify-between gap-2"
					>
						<span className="min-w-0 break-all text-sm text-zinc-300">
							{location.bucket}/{location.objectKey}
						</span>
						<Button
							size="sm"
							variant="secondary"
							disabled={status !== "STOPPED" || inspect.isPending}
							aria-label={`${t("storage.inspect")} ${filename}`}
							onClick={() => inspect.mutate(location)}
						>
							{t(inspect.isPending ? "common.loading" : "storage.inspect")}
						</Button>
					</li>
				))}
			</ul>
			<InspectDialog target={target} onClose={() => setTarget(null)} />
		</>
	);
}
