"use client";

import { useQueryClient } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import Link from "next/link";
import { CopyableId } from "@/components/copyable-id";
import { Button } from "@/components/ui/button";
import { InfoHint } from "@/components/ui/info-hint";
import { ApiError } from "@/lib/api";
import { SESSION_QUERY_KEY, useSession } from "@/lib/auth/use-session";
import { useT } from "@/lib/i18n/context";
import { draftIdentity } from "@/lib/wizard-draft";

export function useNativeOperationIdentity() {
	const session = useSession();
	const query = useQueryClient();
	const principal = draftIdentity(session.data);
	const admin =
		session.data?.role === "ADMIN" ||
		session.data?.mode === "password" ||
		session.data?.mode === "none";
	const identity = principal && admin ? JSON.stringify(principal) : null;
	const canSubmit =
		!!identity &&
		session.isSuccess &&
		!session.isFetching &&
		query.getQueryState(SESSION_QUERY_KEY)?.isInvalidated === false;
	return { identity, canSubmit };
}

export function NativeEncodingHeader({
	title,
	root = false,
	help,
}: {
	title: string;
	root?: boolean;
	help?: string;
}) {
	const { t } = useT();
	return (
		<header className="space-y-2">
			<nav
				aria-label={t("nav.settings")}
				className="flex flex-wrap items-center gap-1.5 text-sm text-zinc-400"
			>
				<Link href="/settings" className="hover:text-zinc-100">
					{t("nav.settings")}
				</Link>
				{!root && (
					<>
						<ChevronRight aria-hidden className="h-3.5 w-3.5 shrink-0" />
						<Link
							href="/settings/encoding-native"
							className="hover:text-zinc-100"
						>
							{t("encodingNative.title")}
						</Link>
					</>
				)}
			</nav>
			<div className="flex items-center gap-2">
				<h1 className="min-w-0 wrap-anywhere font-semibold text-xl text-zinc-50">
					{title}
				</h1>
				{help && <InfoHint labelFor={title} text={help} />}
			</div>
		</header>
	);
}

export function nativeDiagnosticCode(error: unknown) {
	if (!(error instanceof ApiError)) return;
	const details = error.details;
	const code =
		details && typeof details === "object" && "code" in details
			? details.code
			: undefined;
	return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)
		? code
		: `HTTP ${error.status}`;
}

export function NativeLoadFailure({
	message,
	error,
	reload,
	pending = false,
}: {
	message: string;
	error?: unknown;
	reload: () => void;
	pending?: boolean;
}) {
	const { t } = useT();
	const code = nativeDiagnosticCode(error);
	return (
		<div className="min-w-0 space-y-2 rounded-md border border-red-900/60 bg-red-950/30 px-3 py-2">
			<div className="flex flex-wrap items-center gap-2">
				<p role="alert" className="min-w-0 text-red-300 text-sm">
					{message}
				</p>
				<Button
					variant="secondary"
					size="sm"
					disabled={pending}
					onClick={reload}
				>
					{t("common.retry")}
				</Button>
			</div>
			{code && <NativeErrorCode code={code} />}
		</div>
	);
}

export function NativeErrorCode({ code }: { code: string }) {
	const { t } = useT();
	const label = t("encodingNative.errorCode");
	return (
		<details className="text-xs text-zinc-400">
			<summary className="cursor-pointer">{label}</summary>
			<div className="mt-1">
				<CopyableId value={code} label={label} />
			</div>
		</details>
	);
}
