"use client";

import { useMutation } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { InfrastructureIdPicker } from "@/components/infrastructure-pickers";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ApiError, apiFetch } from "@/lib/api";
import {
	ENCODING_PRIORITY_DEFAULT,
	ENCODING_PRIORITY_MAX,
	ENCODING_PRIORITY_MIN,
	reprioritizeSchema,
	rescheduleSchema,
} from "@/lib/encoding-actions";
import { useT } from "@/lib/i18n/context";

export function MoveEncodingInfrastructure({
	jobId,
	bitmovinAccountId,
}: {
	jobId: string;
	bitmovinAccountId: string;
}) {
	const { t } = useT();
	const inputId = useId();
	const [opened, setOpened] = useState(false);
	const [infrastructureId, setInfrastructureId] = useState("");
	const parsed = rescheduleSchema.safeParse({
		infrastructureId: infrastructureId.trim(),
	});
	const move = useMutation({
		mutationFn: (value: string) =>
			apiFetch(`/api/encoding-jobs/${jobId}/reschedule`, {
				method: "POST",
				body: JSON.stringify({ infrastructureId: value }),
			}),
	});
	return (
		<details
			className="text-sm"
			onToggle={(event) => setOpened(event.currentTarget.open)}
		>
			<summary className="w-fit cursor-pointer text-zinc-300">
				{t("encodingActions.moveToInfrastructure")}
			</summary>
			{opened ? (
				<form
					className="mt-2 space-y-2"
					onSubmit={(event) => {
						event.preventDefault();
						if (parsed.success && !move.isPending && !move.isSuccess)
							move.mutate(parsed.data.infrastructureId);
					}}
				>
					<fieldset className="space-y-2" disabled={move.isPending}>
						<label className="text-xs" htmlFor={inputId}>
							{t("encodingActions.infrastructure")}
						</label>
						<InfrastructureIdPicker
							inputId={inputId}
							value={infrastructureId}
							bitmovinAccountId={bitmovinAccountId}
							onChange={(value) => {
								setInfrastructureId(value);
								move.reset();
							}}
						/>
						<Button
							type="submit"
							size="sm"
							disabled={!parsed.success || move.isPending || move.isSuccess}
						>
							{t("jobDetail.requestInfrastructureMove")}
						</Button>
					</fieldset>
					{move.isSuccess ? (
						<p role="status" className="text-xs text-zinc-400">
							{t("jobDetail.infrastructureMoveRequested")}
						</p>
					) : null}
					{move.isError ? (
						<p role="alert" className="text-xs text-red-400">
							{move.error instanceof ApiError
								? move.error.message
								: t("jobDetail.infrastructureMoveFailed")}
						</p>
					) : null}
				</form>
			) : null}
		</details>
	);
}

export function ChangeEncodingPriority({
	jobId,
	expiresAt,
}: {
	jobId: string;
	expiresAt: number;
}) {
	const { t } = useT();
	const inputId = useId();
	const [priority, setPriority] = useState("");
	const [expiredAt, setExpiredAt] = useState<number>();
	useEffect(() => {
		const delay = Math.max(0, expiresAt - Date.now());
		const timeout = setTimeout(() => setExpiredAt(expiresAt), delay);
		return () => clearTimeout(timeout);
	}, [expiresAt]);
	const parsed = reprioritizeSchema.safeParse({
		priority: priority.trim() ? Number(priority) : undefined,
	});
	const change = useMutation({
		mutationFn: (value: number) =>
			apiFetch<{ priority: number }>(
				`/api/encoding-jobs/${jobId}/reprioritize`,
				{
					method: "POST",
					body: JSON.stringify({ priority: value }),
				},
			),
	});
	if (expiredAt === expiresAt || expiresAt <= Date.now()) return null;
	return (
		<details className="text-sm">
			<summary className="w-fit cursor-pointer text-zinc-300">
				{t("jobDetail.changeEncodingPriority")}
			</summary>
			<form
				className="mt-2 flex flex-wrap items-end gap-2"
				onSubmit={(event) => {
					event.preventDefault();
					if (parsed.success && !change.isPending && Date.now() < expiresAt)
						change.mutate(parsed.data.priority);
				}}
			>
				<div>
					<label className="text-xs" htmlFor={inputId}>
						{t("jobDetail.encodingPriority")}
					</label>
					<Input
						id={inputId}
						type="number"
						className="w-28"
						min={ENCODING_PRIORITY_MIN}
						max={ENCODING_PRIORITY_MAX}
						placeholder={String(ENCODING_PRIORITY_DEFAULT)}
						step={1}
						value={priority}
						disabled={change.isPending}
						onChange={(event) => {
							setPriority(event.target.value);
							change.reset();
						}}
					/>
				</div>
				<Button
					type="submit"
					size="sm"
					disabled={!parsed.success || change.isPending}
				>
					{t("common.save")}
				</Button>
			</form>
			{change.isSuccess ? (
				<p role="status" className="mt-1 text-xs text-zinc-400">
					{t("jobDetail.encodingPrioritySaved", {
						priority: change.data.priority,
					})}
				</p>
			) : null}
			{change.isError ? (
				<p role="alert" className="mt-1 text-xs text-red-400">
					{change.error instanceof ApiError
						? change.error.message
						: t("jobDetail.encodingPriorityFailed")}
				</p>
			) : null}
		</details>
	);
}
