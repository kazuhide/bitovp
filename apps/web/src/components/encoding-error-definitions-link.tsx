"use client";

import Link from "next/link";
import { useT } from "@/lib/i18n/context";

export function EncodingErrorDefinitionsLink({
	bitmovinAccountId,
	code,
}: {
	bitmovinAccountId: string | null | undefined;
	code?: number;
}) {
	const { t } = useT();
	if (!bitmovinAccountId) return null;
	const params = new URLSearchParams({ bitmovinAccountId });
	if (code !== undefined) params.set("code", String(code));
	return (
		<Link
			href={`/settings/error-definitions?${params}`}
			className="inline-flex min-h-9 items-center rounded text-xs text-zinc-400 underline underline-offset-4 hover:text-zinc-200 focus-visible:outline-2 focus-visible:outline-emerald-500"
		>
			{code === undefined
				? t("errorDefinitions.lookup")
				: t("errorDefinitions.lookupCode", { code })}
		</Link>
	);
}
