"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { canAccess, roleViewFromSession } from "@/lib/auth/audience";
import type { SessionDto } from "@/lib/auth/dto";
import { useRoleAccess } from "@/lib/auth/use-role-access";
import { SESSION_QUERY_KEY, useSession } from "@/lib/auth/use-session";

function subscribe(listener: () => void) {
	document.addEventListener("visibilitychange", listener);
	return () => document.removeEventListener("visibilitychange", listener);
}

function principal(session: SessionDto | undefined): string | null {
	if (
		!session ||
		session.organizationUnavailable ||
		session.isImpersonating ||
		!canAccess(
			{ audience: "customer", minRole: "OPERATOR" },
			roleViewFromSession(session),
		)
	)
		return null;
	if (
		session.mode === "users" &&
		(!session.organizationId || !session.effectiveUserId)
	)
		return null;
	return JSON.stringify([
		session.mode,
		session.organizationId,
		session.actorUserId,
		session.effectiveUserId,
		session.role,
	]);
}

export type SendAccess = { scope: string; current: () => boolean };

export function useSendOperator(): SendAccess | null {
	const allowed = useRoleAccess("OPERATOR");
	const session = useSession();
	const client = useQueryClient();
	const visible = useSyncExternalStore(
		subscribe,
		() => !document.hidden,
		() => false,
	);
	const scope = principal(session.data);
	if (
		!visible ||
		!allowed ||
		!scope ||
		!session.isSuccess ||
		session.fetchStatus !== "idle"
	)
		return null;
	return {
		scope,
		current() {
			const state = client.getQueryState<SessionDto>(SESSION_QUERY_KEY);
			return (
				!document.hidden &&
				state?.status === "success" &&
				state.fetchStatus === "idle" &&
				!state.isInvalidated &&
				principal(state.data) === scope
			);
		},
	};
}
