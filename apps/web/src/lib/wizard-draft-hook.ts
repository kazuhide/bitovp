"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import type { LiveWizardState } from "@/app/live/new/build-live-plan";
import { useSession } from "./auth/use-session";
import {
	canonicalJson,
	creationIntentDigest,
	synchronousSha256,
} from "./creation-submission-digest";
import {
	copiedJobDraftSlot,
	discardWizardDraft,
	draftIdentity,
	draftKey,
	type LiveDraftMigration,
	previousLiveSlot,
	projectWizardDraft,
	readWizardDraftRecord,
	restoreLiveWizardDraft,
	type WizardDraft,
	type WizardDraftKind,
	wizardDraftReadSlot,
	writeWizardDraft,
} from "./wizard-draft";

import { withWizardDraftLock } from "./wizard-draft-lock";

// A Live receipt covers the projected value, independent of wizard step
// and save time. Metadata-only restores use an empty baseline.
function liveDraftValue(record: string | undefined) {
	return record ? canonicalJson(JSON.parse(record).value) : null;
}

// Older drafts may omit values that the restore path fills from pristine
// defaults. Derive the entire restored projection, never just a subset of it.
function restoredLiveProjection(base: unknown, draft: WizardDraft) {
	if (
		!base ||
		typeof base !== "object" ||
		!("output" in base) ||
		!("start" in base)
	)
		return null;
	const state = restoreLiveWizardDraft(base as LiveWizardState, draft);
	return canonicalJson(projectWizardDraft("live", state));
}

function matchesDraft(
	slot: string,
	expected: string | null | undefined,
	mode: "visible" | "physical" = "visible",
): boolean {
	try {
		const current = mode === "physical" ? slot : wizardDraftReadSlot(slot);
		return localStorage.getItem(current) === expected;
	} catch {
		return false;
	}
}

/** In-memory generation proof for exactly one Live preset undo. */
export type LiveDraftRevision = {
	key: string;
	original: string | null;
	working: string | null;
	writeKey: string;
	resolved: boolean;
	accepted: boolean;
};

export function useWizardDraft({
	kind,
	context,
	liveRecoveryContext = context,
	liveRestoreBase,
	legacyCopiedJobId,
	livePreset,
	value,
	step,
	onRestore,
	canRestore,
}: {
	kind: WizardDraftKind;
	context: string | null;
	liveRecoveryContext?: string | null;
	liveRestoreBase?: LiveWizardState;
	legacyCopiedJobId?: string;
	livePreset?: { resume?: LiveDraftRevision };
	value: unknown;
	step: number;
	onRestore: (draft: WizardDraft) => void;
	/** Check that the requesting form is still current after waiting for the lock. */
	canRestore?: () => boolean;
}) {
	const session = useSession();
	// A warm cache, background read or failed read cannot authorize storage.
	const cachedIdentity = draftIdentity(session.data);
	const identity =
		session.status === "success" &&
		session.isFetchedAfterMount &&
		session.fetchStatus !== "paused" &&
		!session.isFetching
			? cachedIdentity
			: null;
	const identityKey = identity ? JSON.stringify(identity) : null;
	const boundIdentity = useRef<string | null>(null);
	if (identityKey && !boundIdentity.current)
		boundIdentity.current = identityKey;
	// Never migrate a mounted user's form to another user's/organization's draft.
	const canonicalKey =
		identity && identityKey === boundIdentity.current && context !== null
			? draftKey(identity, kind, context)
			: null;
	const [copySlot, setCopySlot] = useState<{
		canonicalKey: string;
		key: string;
	}>();
	const key = legacyCopiedJobId
		? copySlot?.canonicalKey === canonicalKey
			? copySlot.key
			: null
		: canonicalKey;
	useEffect(() => {
		if (!legacyCopiedJobId || !canonicalKey || !identityKey) return;
		let slot = canonicalKey;
		try {
			slot = copiedJobDraftSlot(
				JSON.parse(identityKey),
				legacyCopiedJobId,
				canonicalKey,
				localStorage,
			);
		} catch {
			// The browser can deny even access to the storage object.
		}
		setCopySlot((current) =>
			current?.canonicalKey === canonicalKey
				? current
				: { canonicalKey, key: slot },
		);
	}, [legacyCopiedJobId, canonicalKey, identityKey]);
	const currentKey = useRef(key);
	currentKey.current = key;
	// An in-flight submission may finish while the same bound user refreshes.
	// This scope is used only for completing that submission's local draft.
	const completionKey = useRef<string | null>(null);
	const completionIdentity =
		session.status === "success" &&
		cachedIdentity &&
		JSON.stringify(cachedIdentity) === boundIdentity.current
			? cachedIdentity
			: null;
	const completionContext =
		completionIdentity && context !== null
			? draftKey(completionIdentity, kind, context)
			: null;
	// Importing a document suspends autosave. The original wizard slot
	// remains available only for authenticated, digest-bound cleanup.
	const recoveryKey =
		kind === "live" && completionIdentity && liveRecoveryContext !== null
			? draftKey(completionIdentity, kind, liveRecoveryContext)
			: null;
	const currentRecoveryKey = useRef(recoveryKey);
	currentRecoveryKey.current = recoveryKey;
	completionKey.current = legacyCopiedJobId
		? copySlot?.canonicalKey === completionContext
			? copySlot.key
			: null
		: completionContext;
	const mounted = useRef(false);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);
	const completed = useRef<string | null>(null);
	// This editor's debounce must not overwrite a saved edit while a Live
	// receipt is being checked. Other tabs keep their own timers and locks.
	const recoveries = useRef(new Map<symbol, string>());
	const observed = useRef(new Map<string, string | null>());
	const accepted = useRef(new Map<string, string | null>());
	const lastWritten = useRef(
		new Map<string, { form: string; record: string }>(),
	);
	const initialized = useRef<string | null>(null);
	const unchanged = useCallback(
		(slot: string) => matchesDraft(slot, observed.current.get(slot)),
		[],
	);
	const [loaded, setLoaded] = useState<{
		key: string;
		writeKey: string;
		pendingKey: string;
		retained: WizardDraft | null;
		pending: WizardDraft | null;
		pendingLegacyRevision?: string;
		migration?: LiveDraftMigration;
		conflicted?: boolean;
		baseline: string;
		// A receipt check can leave the editor mounted (e.g. a deleted
		// channel). Ignore step navigation, but save the next actual edit.
		recoveredValue?: string;
	}>();
	const latest = useRef<typeof loaded>(undefined);
	const present = useCallback((next: NonNullable<typeof loaded>) => {
		latest.current = next;
		setLoaded(next);
	}, []);
	const offerChangedDraft = useCallback(
		(state: NonNullable<typeof loaded>, slot: string) => {
			if (unchanged(slot)) return false;
			const saved = readWizardDraftRecord(slot, kind);
			observed.current.set(slot, saved?.serialized ?? null);
			if (!saved) return false;
			present({
				...state,
				pendingKey: slot,
				pending: saved.draft,
				pendingLegacyRevision: saved.legacySlot ? saved.serialized : undefined,
				conflicted: true,
				writeKey: slot,
			});
			return true;
		},
		[kind, unchanged, present],
	);
	const saveForm = useCallback(
		(state: NonNullable<typeof loaded>, contents: string) => {
			const snapshot = JSON.parse(contents);
			const key = state.key;
			const workingKey = `${key}:working`;
			// A separate Live working copy may belong to another editor.
			// Only VOD redirects autosaves to an existing recovery slot.
			const slot =
				kind === "vod" &&
				state.writeKey === key &&
				readWizardDraftRecord(workingKey, kind)
					? workingKey
					: state.writeKey;
			// Navigation alone must not recreate a Live value discarded by a
			// sibling. A subsequent real edit is still eligible for autosave.
			if (
				kind === "live" &&
				matchesDraft(slot, null) &&
				liveDraftValue(lastWritten.current.get(slot)?.form) ===
					liveDraftValue(contents)
			)
				return;
			if (offerChangedDraft(state, slot)) return;
			const written = writeWizardDraft(
				slot,
				kind,
				snapshot.value,
				snapshot.step,
				undefined,
				Date.now(),
				slot === state.pendingKey ? state.migration : undefined,
			);
			if (written) {
				observed.current.set(slot, written);
				accepted.current.set(slot, written);
				lastWritten.current.set(slot, {
					form: contents,
					record: written,
				});
				if (state.retained)
					accepted.current.set(key, observed.current.get(key) ?? null);
			}
		},
		[kind, offerChangedDraft],
	);
	const serialized = JSON.stringify({
		value: projectWizardDraft(kind, value),
		step,
	});
	const initial = useRef(serialized);
	// The pristine form supplies defaults missing from older projections.
	// Never use the current (possibly edited) form as the restore baseline.
	const initialLive = useRef(
		kind === "live" && !liveRestoreBase ? value : null,
	);
	const form = useRef(serialized);
	form.current = serialized;
	useEffect(() => {
		if (!key || completed.current === key || initialized.current === key)
			return;
		const baseline = livePreset ? initial.current : form.current;
		let active = true;
		withWizardDraftLock(key, () => {
			if (!active || currentKey.current !== key || completed.current === key)
				return;
			initialized.current = key;
			const original = readWizardDraftRecord(key, kind);
			const workingKey = `${key}:working`;
			const working = readWizardDraftRecord(workingKey, kind);
			observed.current.set(key, original?.serialized ?? null);
			observed.current.set(workingKey, working?.serialized ?? null);
			const resume = livePreset?.resume;
			const restoring =
				resume?.key === key &&
				resume.resolved &&
				resume.original === observed.current.get(key) &&
				resume.working === observed.current.get(workingKey);
			// A fresh working form must never claim the saved original on undo.
			if (restoring && resume.accepted) {
				accepted.current.set(
					resume.writeKey,
					observed.current.get(resume.writeKey) ?? null,
				);
			}
			const legacyOriginal =
				original?.draft.legacyVodFilters || original?.draft.legacyRenditions;
			const useWorking =
				!!working &&
				(!original || legacyOriginal || working.savedAt >= original.savedAt);
			const offer = restoring ? null : useWorking ? working : original;
			const pendingKey = useWorking ? workingKey : key;
			const writeKey = kind === "vod" && working ? workingKey : pendingKey;
			present({
				key,
				writeKey: restoring ? resume.writeKey : writeKey,
				pendingKey,
				retained: working && original && legacyOriginal ? original.draft : null,
				pending: offer?.draft ?? null,
				pendingLegacyRevision: offer?.legacySlot ? offer.serialized : undefined,
				baseline,
			});
		});
		return () => {
			active = false;
		};
	}, [key, kind, present, livePreset]);
	useEffect(() => {
		if (
			!key ||
			loaded?.key !== key ||
			loaded.pending ||
			completed.current === key ||
			serialized === loaded.baseline ||
			(livePreset &&
				liveDraftValue(serialized) === liveDraftValue(loaded.baseline) &&
				!lastWritten.current.size) ||
			(loaded.recoveredValue !== undefined &&
				liveDraftValue(serialized) === loaded.recoveredValue)
		)
			return;
		let active = true;
		const timer = setTimeout(
			() =>
				withWizardDraftLock(key, () => {
					if (
						!active ||
						latest.current !== loaded ||
						Array.from(recoveries.current.values()).includes(key) ||
						currentKey.current !== key ||
						completed.current === key
					)
						return;
					saveForm(loaded, serialized);
				}),
			300,
		);
		return () => {
			active = false;
			clearTimeout(timer);
		};
	}, [key, serialized, loaded, saveForm, livePreset]);
	async function reconcileLiveReceipt(
		recoveryKey: string,
		digest: string,
		ownerKey = recoveryKey,
	) {
		// Snapshot both generations of the original and working copies before
		// awaiting a digest. A newer draft can hide a separate submission
		// from an older tab, even though both share the same lock.
		const now = Date.now();
		const snapshot = (slot: string) =>
			readWizardDraftRecord(slot, kind, undefined, now, "snapshot");
		const slots = [recoveryKey, `${recoveryKey}:working`].map((slot) => {
			const existing = snapshot(slot);
			const legacySlot = previousLiveSlot(slot);
			const legacy =
				legacySlot && (existing?.legacySlot ? existing : snapshot(legacySlot));
			return { slot, existing, legacySlot, legacy };
		});
		const activeOffer =
			latest.current?.key === recoveryKey ? latest.current : null;
		const offered = activeOffer?.pending;
		const legacyKey = previousLiveSlot(recoveryKey);
		const matchesReceipt = async (value: unknown) =>
			(await creationIntentDigest([recoveryKey, value])) === digest;
		const matchesLegacyReceipt = async (revision?: string) => {
			// Pre-v4 receipts used the old root key (also for :working) and
			// the stored projection before conversion to mirrorSet.
			if (!legacyKey || !revision) return false;
			const original = JSON.parse(revision);
			return (
				original.version < 4 &&
				(await creationIntentDigest([legacyKey, original.value])) === digest
			);
		};
		// The offered revision may have been replaced before lookup began.
		// Match it independently so a sibling edit can replace a stale offer.
		const offeredRevision =
			activeOffer && observed.current.get(activeOffer.pendingKey);
		let matchesOffer =
			offered &&
			((await matchesReceipt(offered.value)) ||
				(await matchesLegacyReceipt(activeOffer.pendingLegacyRevision)));
		let submittedValue =
			matchesOffer && offered ? canonicalJson(offered.value) : null;
		const restoredProjections = new Map<string, string>();
		const copies: { slot: string; source: string; serialized: string }[] = [];
		for (const { slot, existing, legacySlot, legacy } of slots) {
			const current =
				existing && !existing.legacySlot
					? JSON.parse(existing.serialized)
					: null;
			// A sibling may have saved a different step or replaced the legacy
			// slot. The original receipt can still identify the editor's form.
			// This comparison only suppresses a redundant save. Removal below
			// requires the original revision and a locked recheck of its bytes.
			if (
				current?.version === 4 &&
				current.legacyReceipt === digest &&
				current.legacyRevision &&
				current.legacyProjection
			)
				restoredProjections.set(slot, current.legacyProjection);
			if (existing && (await matchesReceipt(existing.draft.value))) {
				submittedValue ??= canonicalJson(existing.draft.value);
				copies.push({
					slot,
					source: existing.legacySlot ?? slot,
					serialized: existing.serialized,
				});
			} else if (
				legacySlot &&
				legacy &&
				(await matchesLegacyReceipt(legacy.serialized))
			) {
				const projected = canonicalJson(legacy.draft.value);
				if (existing?.legacySlot) {
					const restored =
						recoveryKey === ownerKey
							? restoredLiveProjection(
									liveRestoreBase ?? initialLive.current,
									legacy.draft,
								)
							: null;
					submittedValue ??= restored ?? projected;
				} else if (existing && current) {
					// Migration keeps the old revision even after edits. Require both
					// the original bytes and the unchanged projected form.
					const saved = canonicalJson(current.value);
					const migrated =
						current.version === 4 &&
						current.legacyRevision === synchronousSha256(legacy.serialized);
					// An edit can remain saved while the editor returns to the
					// submitted value. Verify the two projections independently.
					if (migrated && current.legacyProjection)
						restoredProjections.set(slot, current.legacyProjection);
					if (
						migrated &&
						(current.legacyProjection
							? current.legacyProjection === synchronousSha256(saved)
							: saved === projected)
					) {
						submittedValue ??= saved;
						copies.push({
							slot,
							source: slot,
							serialized: existing.serialized,
						});
						if (
							offered &&
							activeOffer.pendingKey === slot &&
							offeredRevision === existing.serialized
						)
							matchesOffer = true;
					}
				}
				copies.push({
					slot,
					source: legacySlot,
					serialized: legacy.serialized,
				});
			}
		}
		const reconcile = () => {
			// Recheck and remove only the exact physical record under the lock.
			for (const { slot, source, serialized } of copies) {
				if (!matchesDraft(source, serialized, "physical")) continue;
				discardWizardDraft(source);
				if (observed.current.get(slot) !== serialized) continue;
				observed.current.set(slot, null);
				accepted.current.delete(slot);
				lastWritten.current.delete(slot);
			}
			const active = latest.current;
			if (!mounted.current || active?.key !== recoveryKey) return;
			// Recovery can navigate away before the next debounce. Keep a real
			// edit, never step-only navigation, an untouched form or a draft
			// another tab replaced or already cleared. saveForm rechecks the slot.
			const currentForm = form.current;
			const currentValue = liveDraftValue(currentForm);
			const restored = restoredProjections.get(active.writeKey);
			const matchesCurrent =
				completionKey.current === recoveryKey &&
				(currentValue === submittedValue ||
					(restored !== undefined &&
						currentValue !== null &&
						restored === synchronousSha256(currentValue)));
			if (
				completionKey.current === recoveryKey &&
				!active.pending &&
				completed.current !== recoveryKey &&
				!matchesCurrent &&
				currentValue !== liveDraftValue(active.baseline) &&
				!slots.some(
					({ slot }) =>
						liveDraftValue(lastWritten.current.get(slot)?.form) ===
						currentValue,
				)
			) {
				saveForm(active, currentForm);
				if (latest.current !== active) return;
			}
			const removeOffer = matchesOffer && active.pending === offered;
			if (!matchesCurrent && !removeOffer) return;
			// Clearing a not-yet-restored offer leaves the original empty form
			// on screen. Do not turn that default into a new saved draft.
			const baseline = matchesCurrent ? currentForm : active.baseline;
			const next = {
				...active,
				baseline,
				recoveredValue: liveDraftValue(baseline) ?? undefined,
				pending: removeOffer ? null : active.pending,
			};
			if (
				removeOffer &&
				(offerChangedDraft(next, `${recoveryKey}:working`) ||
					offerChangedDraft(next, recoveryKey))
			)
				return;
			present(next);
		};
		// The editor can change while a lookup is in flight. If no saved copy
		// yielded the submitted value, check the latest form before flushing.
		// Never await a digest inside the IndexedDB transaction.
		let checkedForm: string | null = null;
		const needsCheck = () =>
			submittedValue === null &&
			completionKey.current === recoveryKey &&
			checkedForm !== form.current;
		let retry: boolean;
		do {
			retry = false;
			if (needsCheck()) {
				checkedForm = form.current;
				if (await matchesReceipt(JSON.parse(checkedForm).value))
					submittedValue = liveDraftValue(checkedForm);
			}
			await withWizardDraftLock(recoveryKey, () => {
				if (currentRecoveryKey.current !== ownerKey) return;
				if (needsCheck()) retry = true;
				else reconcile();
			});
		} while (retry);
	}
	const available = key !== null && loaded?.key === key && !!loaded.pending;
	// Starting fresh writes to :working. When a newer original is offered,
	// a separate working draft has never been selected for replacement.
	const canContinueLive =
		available &&
		!!livePreset &&
		(loaded.pendingKey !== key || !observed.current.get(`${key}:working`));
	return {
		available,
		canContinueLive,
		/** Resolve target availability and flush the captured source before remount.
		 * Never await another lock inside a draft transaction. */
		async prepareLivePreset(
			targetContext: string,
		): Promise<LiveDraftRevision | null> {
			if (!livePreset || !key || !identity || kind !== "live") return null;
			const target = draftKey(identity, kind, targetContext);
			let readable = false;
			await withWizardDraftLock(target, () => {
				localStorage.getItem(target);
				localStorage.getItem(`${target}:working`);
				readable = true;
			});
			if (!readable) return null;
			let revision: LiveDraftRevision | null = null;
			await withWizardDraftLock(key, () => {
				const active = latest.current;
				if (
					!mounted.current ||
					currentKey.current !== key ||
					form.current !== serialized ||
					active?.key !== key ||
					completed.current === key ||
					recoveries.current.size
				)
					return;
				const working = `${key}:working`;
				for (const slot of [working, key]) {
					if (!unchanged(slot)) {
						offerChangedDraft(active, slot);
						return;
					}
				}
				const currentValue = liveDraftValue(serialized);
				const dirty = currentValue !== liveDraftValue(active.baseline);
				const recovered = active.recoveredValue === currentValue;
				if (active.pending && (active.conflicted || dirty)) return;
				const saved = lastWritten.current.get(active.writeKey);
				// The last saved edit can differ from the form that was just
				// recovered. A preset switch must respect the autosave guard.
				if (!recovered && (dirty || saved) && saved?.form !== serialized) {
					saveForm(active, serialized);
					if (lastWritten.current.get(active.writeKey)?.form !== serialized)
						return;
				}
				if (!unchanged(key) || !unchanged(working)) return;
				revision = {
					key,
					original: observed.current.get(key) ?? null,
					working: observed.current.get(working) ?? null,
					writeKey: active.writeKey,
					// Undo must offer the preserved revision instead of claiming
					// it for the submitted form.
					resolved:
						!active.pending &&
						!(recovered && observed.current.get(active.writeKey)),
					accepted: accepted.current.has(active.writeKey),
				};
			});
			return revision;
		},
		continueLive() {
			if (!canContinueLive) return;
			withWizardDraftLock(key, () => {
				const working = `${key}:working`;
				if (
					!mounted.current ||
					currentKey.current !== key ||
					latest.current !== loaded ||
					offerChangedDraft(loaded, working) ||
					offerChangedDraft(loaded, key)
				)
					return;
				// Keep the original while the operator starts afresh. Only an
				// explicit choice authorizes a new edit in the working slot.
				present({ ...loaded, pending: null, writeKey: working });
			});
		},
		// Store only the digest of the already projected form, bound to the
		// original account and draft slot. Never persist an unredacted plan.
		liveSubmissionDigest() {
			return kind === "live" && key
				? creationIntentDigest([key, JSON.parse(serialized).value])
				: undefined;
		},
		async finishRecoveredLive(digest: string, otherContext?: string) {
			if (
				!recoveryKey ||
				kind !== "live" ||
				recoveryKey !== currentRecoveryKey.current
			)
				return;
			if (otherContext && completionIdentity) {
				await reconcileLiveReceipt(
					draftKey(completionIdentity, "live", otherContext),
					digest,
					recoveryKey,
				);
				return;
			}
			const attempt = Symbol();
			const startingState = latest.current;
			recoveries.current.set(attempt, recoveryKey);
			try {
				await reconcileLiveReceipt(recoveryKey, digest);
			} finally {
				recoveries.current.delete(attempt);
				// Re-arm the debounce if the check did not replace the editor
				// state, including a failed lock or a failed digest.
				if (
					mounted.current &&
					startingState?.key === recoveryKey &&
					latest.current === startingState &&
					currentRecoveryKey.current === recoveryKey
				)
					present({ ...startingState });
			}
		},
		pending: available ? loaded?.pending : null,
		retained: key && key === loaded?.key ? loaded.retained : null,
		restore(retainOriginal = false) {
			if (!key || !available || !loaded?.pending) return;
			const offered = loaded.pending;
			withWizardDraftLock(key, () => {
				if (
					!mounted.current ||
					latest.current?.pending !== offered ||
					currentKey.current !== key ||
					completed.current === key ||
					canRestore?.() === false
				)
					return;
				// Recheck the offer when it is selected. Another tab may have saved
				// from the same preset while its legacy recovery dialog was open.
				if (offerChangedDraft(loaded, `${key}:working`)) return;
				if (offerChangedDraft(loaded, loaded.pendingKey)) return;
				accepted.current.set(
					loaded.pendingKey,
					observed.current.get(loaded.pendingKey) ?? null,
				);
				if (loaded.retained)
					accepted.current.set(key, observed.current.get(key) ?? null);
				onRestore(offered);
				// Keep the original v1 record in place, with its original expiry. A
				// separate scoped slot receives normal autosaves after metadata recovery.
				if (
					retainOriginal &&
					(offered.legacyVodFilters || offered.legacyRenditions)
				) {
					present({
						...loaded,
						pending: null,
						writeKey: `${key}:working`,
						baseline: "",
						retained: offered,
					});
				} else {
					// Capture the restore projection before any edit or delayed save.
					// A later page can supply different defaults for omitted fields.
					const original = loaded.pendingLegacyRevision;
					const restored =
						original &&
						restoredLiveProjection(
							liveRestoreBase ?? initialLive.current,
							offered,
						);
					present({
						...loaded,
						pending: null,
						migration:
							original && restored
								? {
										legacyRevision: synchronousSha256(original),
										legacyProjection: synchronousSha256(restored),
										legacyReceipt: synchronousSha256(
											canonicalJson([
												previousLiveSlot(key),
												JSON.parse(original).value,
											]),
										),
									}
								: undefined,
					});
				}
			});
		},
		discard() {
			if (!key || loaded?.key !== key || !loaded.pending) return;
			const offered = loaded.pending;
			const expected = observed.current.get(loaded.pendingKey);
			withWizardDraftLock(key, () => {
				if (
					!mounted.current ||
					latest.current?.pending !== offered ||
					currentKey.current !== key ||
					completed.current === key
				)
					return;
				const legacy =
					loaded.pending?.legacyVodFilters || loaded.pending?.legacyRenditions;
				const workingKey = `${key}:working`;
				const working = legacy ? readWizardDraftRecord(workingKey, kind) : null;
				const keptAsRecovery = !!working;
				if (legacy)
					observed.current.set(workingKey, working?.serialized ?? null);
				if (
					!keptAsRecovery &&
					!matchesDraft(loaded.pendingKey, expected) &&
					offerChangedDraft(loaded, loaded.pendingKey)
				)
					return;
				if (!keptAsRecovery && matchesDraft(loaded.pendingKey, expected)) {
					discardWizardDraft(loaded.pendingKey);
					observed.current.set(loaded.pendingKey, null);
				}
				present({
					...loaded,
					writeKey: legacy ? workingKey : loaded.writeKey,
					retained: keptAsRecovery ? loaded.pending : loaded.retained,
					pending: null,
				});
			});
		},
		afterSubmission() {
			if (!loaded) return;
			// Removal uses only the key already bound to this form, including a
			// successful submit during session refresh or imported-plan mode.
			const workingKey = `${loaded.key}:working`;
			const expectedWorking = accepted.current.get(workingKey) ?? null;
			const expectedOriginal = accepted.current.get(loaded.key);
			// The debounce can save the submitted form while its request is in flight.
			function submitted(slot: string, expected: string | null | undefined) {
				const written = lastWritten.current.get(slot);
				return (
					matchesDraft(slot, expected) ||
					(written?.form === serialized && matchesDraft(slot, written.record))
				);
			}
			return () => {
				completed.current = loaded.key;
				return withWizardDraftLock(loaded.key, () => {
					const active = latest.current;
					const currentForm = form.current;
					if (
						active?.key === loaded.key &&
						!active.pending &&
						completionKey.current === loaded.key &&
						currentForm !== serialized
					) {
						// A sibling can submit and remove a revision we already saved.
						// Flush only a revision that has never been written by this form.
						const alreadyWritten = [loaded.key, workingKey].some(
							(slot) => lastWritten.current.get(slot)?.form === currentForm,
						);
						if (!alreadyWritten) saveForm(active, currentForm);
						return;
					}

					if (kind === "live" && loaded.writeKey === loaded.key) {
						// Submitting the original leaves an independent working copy alone.
						if (submitted(loaded.key, expectedOriginal))
							discardWizardDraft(loaded.key);
					} else if (
						matchesDraft(workingKey, null) ||
						submitted(workingKey, expectedWorking)
					) {
						// A newer working form still owns its legacy recovery record.
						discardWizardDraft(workingKey);
						if (
							(kind === "vod" || loaded.retained) &&
							submitted(loaded.key, expectedOriginal)
						)
							discardWizardDraft(loaded.key);
					}
					if (mounted.current && active?.key === loaded.key)
						present({ ...active, pending: null, retained: null });
				});
			};
		},
	};
}
