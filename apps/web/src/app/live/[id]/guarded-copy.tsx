"use client";

import { Check, Copy } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n/context";

type Props = {
	label: string;
	compact?: boolean;
	value: string;
	current: () => boolean;
	verify?: (signal: AbortSignal) => Promise<boolean>;
	onExpired?: () => void;
};

/** For run-bound copies, re-check the recipient and the clock at click.
 * Callers key this control by the airing/recipient and public destination. */
export function GuardedCopy({
	label,
	compact = false,
	value,
	current,
	verify,
	onExpired,
}: Props) {
	const { t } = useT();
	const [result, setResult] = useState<
		"busy" | "copied" | "failed" | "expired" | null
	>(null);
	const request = useRef<AbortController | null>(null);
	useLayoutEffect(
		() => () => {
			request.current?.abort();
		},
		[],
	);
	useEffect(() => {
		if (result !== "copied") return;
		const timer = window.setTimeout(() => setResult(null), 1500);
		return () => window.clearTimeout(timer);
	}, [result]);
	async function copy() {
		request.current?.abort();
		const controller = new AbortController();
		request.current = controller;
		setResult("busy");
		let verified = current();
		if (verified && verify) {
			try {
				verified = await verify(
					AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
				);
			} catch {
				verified = false;
			}
		}
		if (controller.signal.aborted) return;
		if (!verified || !current()) {
			setResult("expired");
			onExpired?.();
			return;
		}
		let written = false;
		try {
			await navigator.clipboard.writeText(value);
			written = true;
		} catch {
			/* A private browser or an HTTP evaluation host may deny it. */
		}
		if (controller.signal.aborted) return;
		if (!current()) {
			setResult("expired");
			onExpired?.();
			return;
		}
		setResult(written ? "copied" : "failed");
	}
	return (
		<span className="inline-flex min-w-0 flex-wrap items-center gap-2">
			<Button
				size="sm"
				variant={compact ? "ghost" : "secondary"}
				aria-label={label}
				disabled={result === "busy"}
				onClick={copy}
			>
				{compact ? (
					result === "copied" ? (
						<Check aria-hidden className="size-3.5 text-emerald-400" />
					) : (
						<Copy aria-hidden className="size-3.5" />
					)
				) : (
					label
				)}
			</Button>
			<span
				role="status"
				className={
					compact && result === "copied" ? "sr-only" : "text-xs text-zinc-300"
				}
			>
				{result === "copied"
					? t("common.copied")
					: result === "failed"
						? t("liveSend.copyFailed")
						: result === "expired"
							? t("liveSend.expired")
							: null}
			</span>
		</span>
	);
}
