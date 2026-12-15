"use client";

import { Check, Copy } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { useClipboardCopy } from "@/components/copy-button";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n/context";
import { moqPlaybackPath } from "@/lib/moq-player/playback-path";

export function MoqRunLinks({
	channelId,
	runId,
	standalone,
}: {
	channelId: string;
	runId: string;
	standalone: boolean;
}) {
	const { t } = useT();
	const path = moqPlaybackPath(channelId, runId);
	const [origin, setOrigin] = useState("");
	useEffect(() => setOrigin(window.location.origin), []);
	const { copied, copy } = useClipboardCopy(path ? origin + path : "");
	if (!path) return null;
	return (
		<div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs sm:ml-auto">
			{standalone ? null : (
				<Link
					href={path}
					className="text-zinc-300 underline underline-offset-2 hover:text-zinc-100"
				>
					{t("moqPlayback.openPlayer")}
				</Link>
			)}
			<Button
				type="button"
				variant="ghost"
				size="sm"
				className="h-auto min-h-8 max-w-full whitespace-normal text-left"
				disabled={!origin}
				onClick={copy}
			>
				{copied ? (
					<Check aria-hidden className="size-3.5 text-emerald-400" />
				) : (
					<Copy aria-hidden className="size-3.5" />
				)}
				<span aria-live="polite">
					{t(copied ? "common.copied" : "moqPlayback.copyHistory")}
				</span>
			</Button>
		</div>
	);
}
