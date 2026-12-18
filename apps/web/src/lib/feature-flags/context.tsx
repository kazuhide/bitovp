"use client";

import { DEFAULT_FEATURE_FLAGS, type FeatureFlags } from "@bitovp/core";
import { type LocalGpuOperation, localGpuAllows } from "@bitovp/core/local-gpu";
import { createContext, type ReactNode, useContext } from "react";

/**
 * : the flags are resolved on the SERVER (root layout) and handed
 * down, so the nav never flashes a QC entry that then disappears and no client
 * fetch waterfall stands between a page and knowing what exists.
 *
 * The default value is the same DEFAULT_FEATURE_FLAGS the server falls back to,
 * which makes a component rendered outside the provider (a unit test, a
 * storybook-style harness) behave like a fresh deployment rather than throw.
 */
const FeatureFlagsContext = createContext<
	FeatureFlags & {
		encodingExperiments: boolean;
		vodClipping: boolean;
		localGpuEnabled: boolean;
	}
>({
	...DEFAULT_FEATURE_FLAGS,
	localGpuEnabled: true,
	encodingExperiments: false,
	vodClipping: false,
});

export function FeatureFlagsProvider({
	flags,
	localGpuEnabled = true,
	encodingExperiments = false,
	vodClipping = false,
	children,
}: {
	flags: Partial<FeatureFlags>;
	localGpuEnabled?: boolean;
	encodingExperiments?: boolean;
	vodClipping?: boolean;
	children: ReactNode;
}) {
	return (
		<FeatureFlagsContext.Provider
			value={{
				...DEFAULT_FEATURE_FLAGS,
				...flags,
				localGpuEnabled,
				encodingExperiments,
				vodClipping,
			}}
		>
			{children}
		</FeatureFlagsContext.Provider>
	);
}

export function useFeatureFlags(): FeatureFlags {
	return useContext(FeatureFlagsContext);
}

/** Sugar for the one flag every QC surface asks about. */
export function useQcVmafEnabled(): boolean {
	return useFeatureFlags().qcVmaf;
}

export function useEncodingExperimentsEnabled(): boolean {
	return useContext(FeatureFlagsContext).encodingExperiments;
}

export function useVodClippingEnabled(): boolean {
	return useContext(FeatureFlagsContext).vodClipping;
}

export function useLocalGpuEnabled(): boolean {
	return useContext(FeatureFlagsContext).localGpuEnabled;
}

export function useLocalGpuAllows(operation: LocalGpuOperation): boolean {
	return localGpuAllows(operation, useLocalGpuEnabled());
}
