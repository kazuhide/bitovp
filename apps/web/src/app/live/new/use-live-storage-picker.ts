"use client";
import { useLayoutEffect, useRef, useState } from "react";
import type { StoragePickerSelection } from "@/components/storage-picker";
import type { LiveWizardState } from "./build-live-plan";
import { selectedStorageOutput } from "./evaluation-output";

/** Bind each dialog to its output and committed callbacks. Once closed,
 * unmounted or replaced, an old selection cannot patch a later row. */
export function useLiveStoragePicker(
	output: LiveWizardState["output"] | undefined,
	credentials: readonly { id: string; provider: string }[],
) {
	const [target, setTarget] = useState<LiveWizardState["output"]>();
	const open = !!target && output === target;
	const current = useRef<symbol | null>(null);
	const owner = Symbol();
	useLayoutEffect(() => {
		if (open) current.current = owner;
		return () => {
			current.current = null;
		};
	});
	function close() {
		if (current.current !== owner) return false;
		current.current = null;
		setTarget(undefined);
		return true;
	}
	return {
		open,
		show: () => setTarget(output),
		close,
		select: (id: string) =>
			output && selectedStorageOutput(output, credentials, id),
		accept: (selection: StoragePickerSelection) =>
			close() && output
				? selectedStorageOutput(
						output,
						credentials,
						selection.credentialId,
						selection,
					)
				: undefined,
	};
}
