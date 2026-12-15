"use client";

import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n/context";

export function CopyCurlButton({ command }: { command: string }) {
	const { t } = useT();
	const [copied, setCopied] = useState(false);
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(
		() => () => {
			if (timer.current) {
				clearTimeout(timer.current);
			}
		},
		[],
	);
	return (
		<button
			type="button"
			aria-label={t("jobDetail.copyAsCurl")}
			onClick={async () => {
				try {
					await navigator.clipboard.writeText(command);
				} catch {
					return; // clipboard denied (permissions/insecure context)
				}
				setCopied(true);
				if (timer.current) {
					clearTimeout(timer.current);
				}
				timer.current = setTimeout(() => setCopied(false), 1500);
			}}
			className="inline-flex items-center gap-1.5 rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-300 transition-colors hover:bg-zinc-800"
		>
			{copied ? (
				<Check aria-hidden className="h-3 w-3 text-emerald-400" />
			) : (
				<Copy aria-hidden className="h-3 w-3 text-zinc-500" />
			)}
			{t("jobDetail.copyAsCurl")}
		</button>
	);
}
