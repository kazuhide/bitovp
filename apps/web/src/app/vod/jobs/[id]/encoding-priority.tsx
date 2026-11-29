"use client";

import { useMutation } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ApiError, apiFetch } from "@/lib/api";
import {
	ENCODING_PRIORITY_DEFAULT,
	ENCODING_PRIORITY_MAX,
	ENCODING_PRIORITY_MIN,
	reprioritizeSchema,
} from "@/lib/encoding-actions";
import { useT } from "@/lib/i18n/context";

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
		const remaining = expiresAt - Date.now();
		if (remaining <= 0) return;
		const timeout = setTimeout(() => setExpiredAt(expiresAt), remaining);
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
