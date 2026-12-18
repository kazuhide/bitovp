"use client";

import Link from "next/link";
import { useRoleAccess } from "@/lib/auth/use-role-access";
import { useLocalGpuAllows } from "@/lib/feature-flags/context";
import { useT } from "@/lib/i18n/context";

// A failed availability check is not a permission verdict. Only admins can
// inspect the deployment-wide configuration and worker diagnostics.
export function ClipAvailability() {
	const { t, locale } = useT();
	const canDiagnose = useRoleAccess("ADMIN");
	if (!useLocalGpuAllows("LOCAL_CLIP_PLANNING")) return null;
	return (
		<p role="status" className="max-w-prose text-sm text-zinc-400">
			{t("clipDiagnostics.unavailable")}{" "}
			{canDiagnose ? (
				<Link
					href="/settings/clip-editing"
					className="rounded text-emerald-400 underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-emerald-500"
				>
					{locale === "ja"
						? "設定と編集サービスを確認"
						: "Check settings and editing service"}
				</Link>
			) : locale === "ja" ? (
				"管理者に編集サービスの確認を依頼してください。"
			) : (
				"Ask an administrator to check the editing service."
			)}
		</p>
	);
}
