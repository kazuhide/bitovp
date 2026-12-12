"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";
import { ApiError } from "./api";
import type { SessionDto } from "./auth/dto";
import { SESSION_QUERY_KEY, useSession } from "./auth/use-session";
import { CREATE_SESSION_HEADER } from "./creation-submission-contract";
import { useT } from "./i18n/context";
import { draftIdentity, type WizardDraftKind } from "./wizard-draft";

/** Capture one mounted organization and principal. Every transport rechecks
 * the live query before using that capture. */
export function useVerifiedCreationScope(
	kind: WizardDraftKind,
	context: string,
) {
	// The page gate can populate a fresh cache before this form mounts. Its
	// observer still needs its own completed read before it can bind identity.
	const session = useSession({ refetchOnMount: "always" });
	const queryClient = useQueryClient();
	const { t } = useT();
	const identity =
		session.status === "success" &&
		session.isFetchedAfterMount &&
		session.fetchStatus !== "paused" &&
		!session.isFetching
			? draftIdentity(session.data)
			: null;
	const identityKey = identity ? JSON.stringify(identity) : null;
	const boundIdentity = useRef<string | null>(null);
	if (identityKey && !boundIdentity.current)
		boundIdentity.current = identityKey;
	const owner = boundIdentity.current;
	const verified = useRef(identity);
	verified.current = identity;
	const currentScope = useRef<string | null>(null);
	const scopeKey = identity
		? JSON.stringify([...identity, kind, context])
		: null;
	currentScope.current = scopeKey;
	function sessionStillVerified(verifiedOwner: string | null) {
		// TanStack resumes mutations before paused queries and before React
		// necessarily commits an observer update. Read the live query here.
		const state = queryClient.getQueryState<SessionDto>(SESSION_QUERY_KEY);
		return (
			state?.status === "success" &&
			state.fetchStatus === "idle" &&
			!state.isInvalidated &&
			JSON.stringify(draftIdentity(state.data)) === verifiedOwner
		);
	}
	function authorize() {
		const current = verified.current;
		const unavailable = () =>
			new ApiError(409, t("creationSubmission.sessionUnavailable"));
		if (!current || JSON.stringify(current) !== owner) throw unavailable();
		const scope = [...current, kind, context];
		const expectedScope = JSON.stringify(scope);
		const beforeSend = () => {
			if (
				currentScope.current !== expectedScope ||
				!sessionStillVerified(owner)
			)
				throw unavailable();
		};
		beforeSend();
		return {
			identity: current,
			headers: { [CREATE_SESSION_HEADER]: JSON.stringify(current) },
			beforeSend,
		};
	}
	return {
		session,
		scopeKey: identityKey === owner ? scopeKey : null,
		authorize,
	};
}
