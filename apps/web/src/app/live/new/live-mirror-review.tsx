"use client";

import { type LiveChannelPlan, liveMirrorAccess } from "@bitovp/core";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import type { SessionDto } from "@/lib/auth/dto";
import { useT } from "@/lib/i18n/context";
import {
	type LiveMirrorAction,
	liveMirrorConfirmation,
} from "@/lib/live-mirror-confirmation";
import { draftIdentity } from "@/lib/wizard-draft";

/** Keep acknowledgements only in this view. Changing the principal, action,
 * template revision, plan or any effective path invalidates the checkbox. */
export function useLiveMirrorReview(
	plan: LiveChannelPlan | null,
	source: LiveMirrorAction,
) {
	const { t } = useT();
	const access = plan?.deliveryMirrors?.length ? liveMirrorAccess(plan) : null;
	const session = useQuery({
		queryKey: ["auth", "session"],
		queryFn: () =>
			apiFetch<SessionDto>("/api/auth/session", { cache: "no-store" }),
		enabled: source.action === "save" && !!access?.requiresConfirmation,
		staleTime: 15_000,
	});
	const identity = draftIdentity(session.data);
	const [accepted, setAccepted] = useState<string>();
	const [org, principal] = identity ?? [];
	const actor =
		principal === "main:password"
			? "session"
			: principal === "main:none"
				? "none"
				: `user:${principal}`;
	const token =
		access?.requiresConfirmation && org && plan
			? liveMirrorConfirmation(plan, [org, actor], source, access.writes)
			: undefined;
	useEffect(() => {
		setAccepted((current) => (current === token ? current : undefined));
	}, [token]);
	const checked = !!token && accepted === token;
	const error = access?.issues[0];
	const ready = !error && (!access?.requiresConfirmation || checked);
	const keys = new Set(plan?.deliveryMirrors?.map((row) => row.outputKey));
	const writes = access?.writes.filter((w) => keys.has(w.key));
	const panel =
		writes?.length || error ? (
			<div className="min-w-0 space-y-2 text-sm">
				<details
					open={access?.requiresConfirmation || !!error}
					className="rounded-md border border-zinc-700 px-3 py-2"
				>
					<summary className="cursor-pointer font-medium">
						{t("liveMirror.details")}
					</summary>
					<ul className="mt-2 max-h-64 divide-y divide-zinc-800 overflow-y-auto">
						{writes?.map((w) => (
							<li
								key={JSON.stringify([w.key, w.step])}
								className="flex flex-wrap items-baseline justify-between gap-x-4 py-2 text-xs"
							>
								<span className="min-w-0 break-all">
									<strong>{w.key}</strong> ·{" "}
									{w.role === "COPY"
										? t("liveMirror.copy")
										: t("liveMirror.direct")}{" "}
									· {w.step}
									<br />
									<code className="text-zinc-300">
										{w.bucket}/{w.path}
									</code>
								</span>
								<strong
									className={
										w.acl === "PRIVATE" ? "text-zinc-300" : "text-amber-300"
									}
								>
									{w.acl}
								</strong>
							</li>
						))}
					</ul>
				</details>
				{error ? (
					<p role="alert" className="text-amber-300">
						{error.code === "LIVE_MIRROR_PRIVATE_CONFLICT"
							? t("liveMirror.privateConflict")
							: error.code === "LIVE_MIRROR_ACL_OVERLAP"
								? t("liveMirror.accessOverlap")
								: t("liveMirror.unresolved")}
					</p>
				) : access?.requiresConfirmation ? (
					<label className="flex items-start gap-2 text-amber-300">
						<input
							type="checkbox"
							className="mt-0.5 h-4 w-4 shrink-0 accent-emerald-600"
							disabled={!token}
							checked={checked}
							onChange={(event) =>
								setAccepted(event.target.checked ? token : undefined)
							}
						/>
						{t("liveMirror.confirm")}
					</label>
				) : null}
			</div>
		) : null;
	return {
		ready,
		panel,
		writes,
		confirmation: checked ? token : undefined,
		reset: () => setAccepted(undefined),
	};
}
