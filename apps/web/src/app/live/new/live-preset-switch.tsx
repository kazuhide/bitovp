"use client";

import { useIsFetching, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import type { BitmovinAccountDto } from "@/app/settings/bitmovin/types";
import { Button } from "@/components/ui/button";
import { SESSION_QUERY_KEY } from "@/lib/auth/use-session";
import {
	CreationSubmissionError,
	type LiveReceiptMetadata,
} from "@/lib/creation-submission";
import type { useCreationSubmission } from "@/lib/creation-submission-hook";
import { useT } from "@/lib/i18n/context";
import type { useWizardDraft } from "@/lib/wizard-draft-hook";
import {
	type LivePresetHistory,
	type LivePresetSnapshot,
	livePresetContext,
	nextLivePreset,
} from "./live-preset-history";
import type { LivePreset } from "./live-presets";

type Attempt = { preset?: LivePreset; undo: boolean };
type Creation = ReturnType<typeof useCreationSubmission>;
type Receipt = NonNullable<ReturnType<Creation["liveWizardRequests"]>>[number];
type Arguments = {
	draftsPaused?: boolean;
	enabled: boolean;
	history: LivePresetHistory;
	snapshot: LivePresetSnapshot;
	creation: Creation;
	restoredIntent: () => Parameters<Creation["inspectLiveWizard"]>[2];
	draft: ReturnType<typeof useWizardDraft>;
	finish: (receipt: LiveReceiptMetadata, context?: string) => Promise<void>;
};

export function useLivePresetSwitch({
	draftsPaused,
	enabled,
	history,
	snapshot,
	creation,
	restoredIntent,
	draft,
	finish,
}: Arguments) {
	const { t } = useT();
	const queryClient = useQueryClient();
	const refreshing = useIsFetching({ queryKey: SESSION_QUERY_KEY });
	const queued = useRef<{ move: Attempt; release: () => void } | null>(null);
	const mounted = useRef(false);
	const working = useRef(false);
	const [busy, setBusy] = useState(false);
	const [attempt, setAttempt] = useState<Attempt>();
	const [note, setNote] = useState<"unavailable" | "uncertain" | "removed">();
	const [confirmed, setConfirmed] = useState<string>();
	const latest = useRef({ enabled, snapshot });
	latest.current = { enabled, snapshot };
	useEffect(() => {
		mounted.current = true;
		if (history.current) document.getElementById("lw-preset")?.focus();
		return () => {
			mounted.current = false;
		};
	}, [history.current]);

	// Reserve the action synchronously, including preflight before useMutation
	// reflects its pending state, and keep it through draft reconciliation.
	function lock(action: (release: () => void) => void) {
		if (working.current) return;
		working.current = true;
		setBusy(true);
		const release = () => {
			working.current = false;
			if (mounted.current) setBusy(false);
		};
		try {
			action(release);
		} catch (error) {
			release();
			throw error;
		}
	}

	useEffect(() => {
		if (!enabled && history.previous) history.forget();
	}, [enabled, history]);
	const context = livePresetContext(history.preset);
	const pending = enabled ? creation.liveWizardRequests() : [];
	const target = attempt && livePresetContext(attempt.preset);
	const blocked =
		target && !pending?.length
			? creation.liveWizardRequests(`wizard:${target}`)
			: undefined;
	const requests = blocked ?? pending ?? [];
	const owner = blocked ? target : undefined;

	function switchPreset(move: Attempt) {
		if (!enabled || move.preset === history.preset) return;
		lock((release) => {
			setNote(undefined);
			setAttempt(move);
			queued.current = { move, release };
		});
	}

	// Returning to Basics or remounting a preset can refresh the session.
	// Wait for verification before reading either preset’s local records.
	useEffect(() => {
		if (
			!queued.current ||
			refreshing ||
			creation.liveReceiptStatus === "checking"
		)
			return;
		const { move, release } = queued.current;
		queued.current = null;
		const next = livePresetContext(move.preset);
		function canMove() {
			const source = creation.liveWizardRequests();
			const destination = creation.liveWizardRequests(`wizard:${next}`);
			if (!enabled || !source || !destination) throw new Error();
			return source.length === 0 && destination.length === 0;
		}
		async function prepare() {
			if (!canMove()) return;
			const revision = draftsPaused
				? undefined
				: await draft.prepareLivePreset(next);
			if (!mounted.current || !canMove()) return;
			const current = latest.current;
			if (
				(!draftsPaused && !revision) ||
				!current.enabled ||
				current.snapshot.state !== snapshot.state ||
				current.snapshot.schedule !== snapshot.schedule
			)
				throw new Error();
			if (move.undo) {
				if (!history.previous) throw new Error();
				history.replace(history.previous);
			} else {
				const accounts = queryClient.getQueryState<BitmovinAccountDto[]>([
					"bitmovin-accounts",
				]);
				const account =
					accounts?.status === "success" && !accounts.isInvalidated
						? accounts.data?.find(
								(entry) => entry.id === snapshot.state.accountId,
							)
						: undefined;
				history.replace(nextLivePreset(move.preset, snapshot, account), {
					...snapshot,
					initialPrefix: history.current?.initialPrefix,
					revision: revision ?? undefined,
				});
			}
		}
		void prepare()
			.catch(() => {
				if (mounted.current) setNote("unavailable");
			})
			.finally(release);
	});

	function inspect(receipt: Receipt) {
		lock((release) => {
			setNote(undefined);
			const scope = `wizard:${owner ?? context}`;
			async function check() {
				try {
					const channel = await creation.inspectLiveWizard(
						scope,
						receipt.requestKey,
						owner ? undefined : restoredIntent(),
					);
					if (!mounted.current) return;
					await finish(channel, owner);
					if (!owner) history.forget();
					setConfirmed(channel.id);
					setAttempt(undefined);
				} catch (error) {
					if (!mounted.current) return;
					if (
						error instanceof CreationSubmissionError &&
						error.reason === "removedReceipt"
					) {
						if (error.removed) await finish(error.removed, owner);
						setNote("removed");
						setAttempt(undefined);
					} else setNote("uncertain");
				}
			}
			void check().finally(release);
		});
	}

	return {
		busy,
		lock,
		canSwitch: !busy && !pending?.length,
		canSubmit:
			!busy &&
			(!pending?.length ||
				(pending.length === 1 && pending[0]?.lookupMiss === true)),
		select: (preset?: LivePreset) => switchPreset({ preset, undo: false }),
		undo: history.previous
			? () => switchPreset({ preset: history.previous?.preset, undo: true })
			: undefined,
		notice:
			enabled && (requests.length || note || confirmed) ? (
				<div className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-control-edge px-3 py-2 text-sm text-zinc-200">
					{requests.length > 0 ? (
						<>
							<span>
								{owner && attempt
									? t("wizardSwitch.target", {
											preset: attempt.preset
												? t(`live.setup.${attempt.preset}`)
												: t("live.setup.standard"),
										})
									: t("wizardSwitch.pending")}
							</span>
							{requests.map((receipt, index) => (
								<Button
									key={receipt.requestKey}
									disabled={busy}
									variant="secondary"
									size="sm"
									onClick={() => inspect(receipt)}
								>
									{t("wizardSwitch.inspect")} ·{" "}
									{t(`wizardSwitch.${receipt.kind}`)}
									{requests.length > 1 ? ` (${index + 1})` : ""}
								</Button>
							))}
						</>
					) : null}
					{note && <span role="alert">{t(`wizardSwitch.${note}`)}</span>}
					{attempt && note === "unavailable" && (
						<Button
							variant="secondary"
							size="sm"
							disabled={busy}
							onClick={() => switchPreset(attempt)}
						>
							{t("common.retry")}
						</Button>
					)}
					{confirmed && (
						<Link href={`/live/${confirmed}`} className="underline">
							{t("wizardSwitch.open")}
						</Link>
					)}
				</div>
			) : null,
	};
}
