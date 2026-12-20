"use client";

import { useState } from "react";
import type { BitmovinAccountDto } from "@/app/settings/bitmovin/types";
import { useSession } from "@/lib/auth/use-session";
import { renameLiveOutputBase } from "@/lib/output-path";
import { draftIdentity } from "@/lib/wizard-draft";
import type { LiveDraftRevision } from "@/lib/wizard-draft-hook";
import type { LiveWizardState } from "./build-live-plan";
import { isStorageLivePreset } from "./evaluation-presets";
import { syncArchivePath } from "./live-output-model";
import {
	atCmafIngestRoot,
	type LivePreset,
	newLiveState,
} from "./live-presets";
import type { ScheduleDraft } from "./schedule-section";

export type LivePresetSnapshot = {
	preset?: LivePreset;
	/** Generated once at selection, before the user can edit the output. */
	initialPrefix?: string;
	state: LiveWizardState;
	schedule?: ScheduleDraft;
	nameEdited: boolean;
	revision?: LiveDraftRevision;
};

type Selection = {
	owner: string;
	current: LivePresetSnapshot;
	previous?: LivePresetSnapshot;
};

export function livePresetContext(preset?: LivePreset) {
	return preset ? `preset:${preset}` : "new";
}

function fresh(preset?: LivePreset) {
	const prefix =
		isStorageLivePreset(preset) || preset === "mediapackage-v1"
			? `live/${crypto.randomUUID()}`
			: undefined;
	return { state: newLiveState(preset, prefix), initialPrefix: prefix };
}

export function nextLivePreset(
	preset: LivePreset | undefined,
	source: LivePresetSnapshot,
	account?: BitmovinAccountDto,
): LivePresetSnapshot {
	const { state, initialPrefix } = fresh(preset);
	if (account && account.id === source.state.accountId) {
		state.accountId = account.id;
		state.cloudRegion = account.defaults?.cloudRegion ?? state.cloudRegion;
		state.encoderVersion =
			account.defaults?.encoderVersion ?? state.encoderVersion;
	}
	if (source.nameEdited) {
		if (preset !== "mediapackage-v1" && !atCmafIngestRoot(state)) {
			state.output.basePath = renameLiveOutputBase(
				state.output.basePath,
				state.name,
				source.state.name,
			);
		}
		state.name = source.state.name;
	}
	return {
		preset,
		initialPrefix,
		state: syncArchivePath(state),
		nameEdited: source.nameEdited,
	};
}

/** This slot lives above the keyed form, never in browser history or storage. */
export function useLivePresetHistory(
	initialPreset?: LivePreset,
	replaceHref?: (href: string) => void,
) {
	const session = useSession();
	const owner = JSON.stringify(draftIdentity(session.data));
	const [selection, setSelection] = useState<Selection>();
	const preset = selection ? selection.current.preset : initialPreset;
	if (selection && selection.owner !== owner) {
		// Do not render another user's captured fields, even for one frame.
		setSelection({
			owner,
			current: { preset, ...fresh(preset), nameEdited: false },
		});
	}
	return {
		preset,
		owner: selection?.owner,
		current: selection?.current,
		previous: selection?.previous,
		replace(current: LivePresetSnapshot, previous?: LivePresetSnapshot) {
			const href = current.preset
				? `/live/new?preset=${current.preset}`
				: "/live/new";
			if (replaceHref) replaceHref(href);
			else window.history.replaceState(null, "", href);
			setSelection({ owner, current, previous });
		},
		forget() {
			setSelection((entry) =>
				entry?.previous ? { ...entry, previous: undefined } : entry,
			);
		},
	};
}

export type LivePresetHistory = ReturnType<typeof useLivePresetHistory>;
