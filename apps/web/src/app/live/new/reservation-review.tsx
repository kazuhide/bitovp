"use client";
import { useEffect, useState } from "react";
import { inspectKey } from "@/app/live/[id]/stream-key-metadata";
import { Button } from "@/components/ui/button";
import { canAccess, roleViewFromSession } from "@/lib/auth/audience";
import { useSession } from "@/lib/auth/use-session";
import { useT } from "@/lib/i18n/context";
import type { StreamKeyDto } from "@/lib/live-runtime/schemas";
import { isAvailable, isKeyId, type Reservation } from "./static-key-choice";

// Once selected, inspect the ID directly. A list may be partial, stale,
// or contain an identically named reservation for a different studio.
export function useReservationReview(
	account: string,
	keys: Reservation[],
	confirm: boolean,
	source: string,
) {
	const { t } = useT();
	const session = useSession();
	const user =
		session.status === "success" && !session.isFetching
			? session.data
			: undefined;
	const access =
		user &&
		!user.isImpersonating &&
		!user.organizationUnavailable &&
		canAccess(
			{ audience: "customer", minRole: "OPERATOR" },
			roleViewFromSession(user),
		)
			? {
					scope: [
						user.mode,
						user.organizationId,
						user.actorUserId,
						user.effectiveUserId,
						user.role,
					],
				}
			: null;
	const [retry, setRetry] = useState(0);
	const [approved, setApproved] = useState("");
	const [result, setResult] = useState<{
		scope: string;
		names?: Record<string, string>;
	}>();
	const ids = JSON.stringify(keys.map((k) => k.id));
	// Consent belongs to this ordered assignment, including gaps occupied
	// by generated inputs. Reusing the same reservation on a different
	// sender (or importing a new document) requires a fresh inspection.
	const scope = JSON.stringify([
		access?.scope,
		source,
		account,
		keys.map((k) => [k.point, k.name, k.id]),
		retry,
	]);
	const required = keys.length > 0;
	const valid =
		Boolean(access) &&
		isKeyId(account) &&
		keys.every((k) => isKeyId(k.id)) &&
		new Set(keys.map((k) => k.id)).size === keys.length;
	useEffect(() => {
		setApproved("");
		setResult(undefined);
		if (!valid || !required) return;
		const controller = new AbortController();
		const { signal } = controller;
		async function check() {
			const names: Record<string, string> = {};
			for (const id of JSON.parse(ids) as string[]) {
				const response = await inspectKey(account, id, signal);
				if (!response.ok) throw new Error();
				const row: StreamKeyDto = await response.json();
				if (!isAvailable(row) || row.id.toLowerCase() !== id) throw new Error();
				names[id] = row.name || `…${id.slice(-6)}`;
			}
			if (!signal.aborted) setResult({ scope, names });
		}
		void check().catch(() => {
			if (!signal.aborted) setResult({ scope });
		});
		return () => controller.abort();
	}, [scope, required, valid, ids, account]);
	const current = result?.scope === scope ? result : undefined;
	const names = current?.names;
	const ready =
		!required || Boolean(valid && names && (!confirm || approved === scope));
	const status =
		!required || names ? null : valid && !current ? (
			<p role="status">{t("liveKeys.checking")}</p>
		) : (
			<div role="alert" className="space-x-2 text-sm text-amber-300">
				{t("liveKeys.unavailable")}{" "}
				{valid ? (
					<Button
						size="sm"
						variant="secondary"
						onClick={() => setRetry((n) => n + 1)}
					>
						{t("common.retry")}
					</Button>
				) : null}
			</div>
		);
	const panel = !required ? null : (
		<div className="space-y-2 rounded-md border border-zinc-800 p-3 text-sm">
			<p className="font-medium">{t("liveKeys.review")}</p>
			<code className="break-all text-xs">{account}</code>
			{keys.map(({ name, id }, index) => (
				<p key={JSON.stringify([name, id, index])} className="break-all">
					{name} · {names?.[id]} <code className="text-xs">{id}</code>
				</p>
			))}
			{status}
			{names && confirm ? (
				<label className="flex items-center gap-2">
					<input
						type="checkbox"
						checked={approved === scope}
						onChange={(e) => setApproved(e.target.checked ? scope : "")}
					/>
					{t("liveKeys.confirm")}
				</label>
			) : null}
		</div>
	);
	return { required, ready, status, panel, names: names ?? {} };
}
