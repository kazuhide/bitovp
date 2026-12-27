"use client";

import { useEffect, useState } from "react";
import { ApiError } from "./api";
import {
	type CreationBody,
	type CreationCompatibility,
	type CreationSeed,
	CreationSubmissionError,
	createSubmissionClient,
	type LiveReceiptMetadata,
} from "./creation-submission";
import {
	CREATE_SESSION_CHANGED,
	creationErrorCode,
} from "./creation-submission-contract";
import { useVerifiedCreationScope } from "./creation-submission-scope";
import { useT } from "./i18n/context";
import type { WizardDraftKind } from "./wizard-draft";

const submissionMessages = {
	pendingReservation: "liveKeys.pendingReceipt",
	legacyRelay: "liveKeys.matchPrevious",
	removedReceipt: "liveKeys.removedReceipt",
	response: "creationSubmission.responseUnavailable",
	pendingLimit: "creationSubmission.pendingLimit",
	storage: "creationSubmission.storageUnavailable",
	legacyReceipt: "creationSubmission.legacyReceiptUnavailable",
} as const;

export type LiveWizardReceiptStatus =
	| "checking"
	| "clear"
	| "pending"
	| "unavailable";

export function useCreationSubmission(
	kind: WizardDraftKind,
	context: string,
	prepareSeed = false,
	onRemoved?: (receipt: LiveReceiptMetadata) => Promise<void>,
) {
	const { t } = useT();
	const { session, scopeKey, authorize } = useVerifiedCreationScope(
		kind,
		context,
	);

	const [prepared, setPrepared] = useState<{
		scopeKey: string;
		seed?: CreationSeed;
		error?: ApiError;
	}>();
	const seedScopeKey = prepareSeed ? scopeKey : null;
	useEffect(() => {
		if (!seedScopeKey) return;
		try {
			const seed = createSubmissionClient(JSON.parse(seedScopeKey), {
				storage: sessionStorage,
			}).getSeed();
			setPrepared({ scopeKey: seedScopeKey, seed });
		} catch {
			setPrepared({
				scopeKey: seedScopeKey,
				error: new ApiError(409, t("creationSubmission.storageUnavailable")),
			});
		}
	}, [seedScopeKey, t]);
	const seed =
		prepared?.scopeKey === seedScopeKey ? (prepared.seed ?? null) : null;
	const seedError =
		prepared?.scopeKey === seedScopeKey ? (prepared.error ?? null) : null;
	function liveReceiptStatus(): LiveWizardReceiptStatus {
		if (kind !== "live" || !context.startsWith("wizard:")) return "clear";
		if (session.fetchStatus === "paused") return "unavailable";
		if (session.status === "pending" || session.isFetching) return "checking";
		if (!scopeKey) return "unavailable";
		try {
			const { identity } = authorize();
			return createSubmissionClient([...identity, kind, context], {
				storage: sessionStorage,
			}).hasPendingLegacyLiveRequest()
				? "pending"
				: "clear";
		} catch {
			return "unavailable";
		}
	}
	function reservationClient() {
		if (kind !== "live" || !scopeKey) return null;
		try {
			const { identity } = authorize();
			return createSubmissionClient([...identity, kind, context], {
				storage: sessionStorage,
			});
		} catch {
			return null;
		}
	}
	function wizardClient(target: string) {
		if (
			kind !== "live" ||
			!context.startsWith("wizard:") ||
			!target.startsWith("wizard:")
		)
			throw new CreationSubmissionError("storage");
		const { identity, headers, beforeSend } = authorize();
		return createSubmissionClient([...identity, kind, target], {
			storage: sessionStorage,
			headers,
			beforeSend,
		});
	}
	function reservationState() {
		try {
			const client = reservationClient();
			return {
				hasLegacyLiveReceipt: client?.hasLegacyLiveReceipt() ?? false,
				canInspectSingleLegacyWizard:
					client?.canInspectSingleLegacyWizard() ?? false,
				canStartSeparateRelay: client?.canStartSeparateRelay() ?? false,
				canRetryLegacyRelay: client?.canRetryLegacyRelay() ?? false,
				hasReservationReceipt: client?.hasReservationReceipt() ?? false,
				needsReservationLookup: client?.needsReservationLookup() ?? false,
			};
		} catch {
			// The normal submit path reports inaccessible or damaged storage.
			return {
				hasLegacyLiveReceipt: false,
				canInspectSingleLegacyWizard: false,
				canStartSeparateRelay: false,
				canRetryLegacyRelay: false,
				hasReservationReceipt: false,
				needsReservationLookup: false,
			};
		}
	}
	return {
		...reservationState(),
		previewLiveTemplate(intent: unknown, build: CreationBody) {
			return reservationClient()?.previewLiveTemplate(intent, build);
		},
		liveWizardRequests(target = context) {
			try {
				return wizardClient(target).liveWizardRequests();
			} catch {
				return null;
			}
		},
		async inspectLiveWizard(
			target: string,
			requestKey: string,
			restored?: { request: unknown; equivalentLiveRequest?: unknown },
		) {
			// The currently open form can explain a legacy digest only in its own scope.
			const match = target === context ? restored : undefined;
			return wizardClient(target).recoverReservedLive(
				match?.request,
				undefined,
				match?.equivalentLiveRequest,
				undefined,
				requestKey,
			);
		},
		async recoverReservedLive(
			intent?: unknown,
			buildBody?: CreationBody,
			equivalentLiveRequest?: unknown,
			relayRootBuild?: CreationBody,
			wizardRequestKey?: string,
		) {
			const { identity, headers, beforeSend } = authorize();
			try {
				return await createSubmissionClient([...identity, kind, context], {
					storage: sessionStorage,
					headers,
					beforeSend,
				}).recoverReservedLive(
					intent,
					buildBody,
					equivalentLiveRequest,
					relayRootBuild,
					wizardRequestKey,
				);
			} catch (error) {
				if (
					error instanceof CreationSubmissionError &&
					error.reason === "removedReceipt"
				) {
					if (error.removed) await onRemoved?.(error.removed);
					throw new ApiError(410, t("liveKeys.removedReceipt"));
				}
				if (
					error instanceof CreationSubmissionError &&
					error.reason === "legacyRelay"
				)
					throw new ApiError(409, t("liveKeys.matchPrevious"));
				throw new ApiError(409, t("liveKeys.pendingReceipt"));
			}
		},
		liveReceiptStatus: liveReceiptStatus(),
		retryLiveReceipt: session.refetch,
		seed,
		seedError,
		async submit<T>(
			intent: unknown,
			buildBody?: CreationBody,
			compatibility?: CreationCompatibility,
			checkCurrent?: () => void,
		): Promise<T> {
			const { identity, headers, beforeSend: checkSession } = authorize();
			function beforeSend() {
				checkSession();
				checkCurrent?.();
			}
			if (prepareSeed && !seed)
				throw (
					seedError ??
					new ApiError(409, t("creationSubmission.sessionUnavailable"))
				);
			try {
				return await createSubmissionClient([...identity, kind, context], {
					storage: sessionStorage,
					headers,
					beforeSend,
				}).submit<T>(intent, buildBody, compatibility);
			} catch (error) {
				if (creationErrorCode(error) === CREATE_SESSION_CHANGED)
					throw new ApiError(409, t("creationSubmission.sessionUnavailable"));
				if (error instanceof CreationSubmissionError && error.removed)
					await onRemoved?.(error.removed);
				if (error instanceof CreationSubmissionError)
					throw new ApiError(
						error.reason === "removedReceipt" ? 410 : 409,
						t(submissionMessages[error.reason]),
					);
				if (error instanceof DOMException && error.name === "SecurityError")
					throw new ApiError(409, t("creationSubmission.storageUnavailable"));
				throw error;
			}
		},
	};
}
