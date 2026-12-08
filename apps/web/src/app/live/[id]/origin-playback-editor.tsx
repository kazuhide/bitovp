"use client";

import {
	type LiveOriginPlayback,
	liveOriginPlaybackSchema,
} from "@bitovp/core";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { OriginPlaybackFields } from "@/app/live/origin-playback-fields";
import { Button } from "@/components/ui/button";
import { ApiError, apiFetch } from "@/lib/api";
import { RoleAccess } from "@/lib/auth/use-role-access";
import { useT } from "@/lib/i18n/context";

type Edit = {
	previousOriginPlayback: LiveOriginPlayback;
	originPlayback: LiveOriginPlayback;
};

export function OriginPlaybackEditor({
	channelId,
	value,
	onChanged,
}: {
	channelId: string;
	value: LiveOriginPlayback;
	onChanged: () => void;
}) {
	const { t } = useT();
	const [edit, setEdit] = useState<Edit | null>(null);
	const save = useMutation({
		mutationFn: (edit: Edit) =>
			apiFetch(`/api/live-channels/${channelId}`, {
				method: "PATCH",
				body: JSON.stringify(edit),
			}),
		onSuccess: () => {
			setEdit(null);
			onChanged();
		},
		onError: (error) => {
			if (error instanceof ApiError && error.status === 409) onChanged();
		},
	});
	const conflict = save.error instanceof ApiError && save.error.status === 409;
	return (
		<RoleAccess control="live.channel.origin-playback">
			{edit ? (
				<div className="mt-3 space-y-3">
					<OriginPlaybackFields
						value={edit.originPlayback}
						disabled={save.isPending}
						onChange={(originPlayback) => setEdit({ ...edit, originPlayback })}
					/>
					{save.isError ? (
						<p role="alert" className="text-red-400 text-xs">
							{t(conflict ? "liveOrigin.changed" : "liveOrigin.saveFailed")}
						</p>
					) : null}
					<div className="flex flex-wrap gap-2">
						<Button
							type="button"
							onClick={() => save.mutate(edit)}
							disabled={
								save.isPending ||
								conflict ||
								!liveOriginPlaybackSchema.safeParse(edit.originPlayback).success
							}
						>
							{t(save.isPending ? "common.saving" : "common.save")}
						</Button>
						<Button
							type="button"
							variant="secondary"
							disabled={save.isPending}
							onClick={() => setEdit(null)}
						>
							{t("common.cancel")}
						</Button>
					</div>
				</div>
			) : (
				<Button
					className="mt-2"
					type="button"
					variant="secondary"
					onClick={() => {
						save.reset();
						setEdit({ previousOriginPlayback: value, originPlayback: value });
					}}
				>
					{t("liveOrigin.title")}
				</Button>
			)}
		</RoleAccess>
	);
}
