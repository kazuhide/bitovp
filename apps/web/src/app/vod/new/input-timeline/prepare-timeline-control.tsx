"use client";
import {
	getCloudTimelineRequirements,
	getVodInputTimelineDurationMs,
	MAX_VOD_INPUT_PREPARATION_DURATION_MS,
	matchesCloudTimelineFiller,
	type VodInputTimelineDocument,
	type VodInputTimelineSourceFacts,
	vodInputTimelineNeedsPreparation,
} from "@bitovp/core/vod-input-timeline";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useLocalGpuEnabled } from "@/lib/feature-flags/context";
import { useT } from "@/lib/i18n/context";
import type { ImageOutputLocation } from "./image-placement-dialog";
import { usePreparationLabels } from "./preparation-labels";
import {
	cloudTimelinePreparationKey,
	type TimelinePreparation,
	type TimelinePreparationSettings,
} from "./timeline-preparation";
import { usePreviewTask } from "./use-preview-task";

type Props = {
	document: VodInputTimelineDocument;
	probeId: string | null;
	output?: ImageOutputLocation;
	facts?: VodInputTimelineSourceFacts[];
	settings?: TimelinePreparationSettings;
	preparationKey: string;
	rejected?: boolean;
	ready: boolean;
	disabled: boolean;
	onChange?: (value: TimelinePreparation | null) => void;
};

export function PrepareTimelineControl(props: Props) {
	// A fresh edit, probe, or destination must forget the previous click.
	// Undoing the edit must not restart the old preparation.
	return (
		<PreparationActions
			key={props.ready ? props.preparationKey : null}
			{...props}
		/>
	);
}

function PreparationActions({
	document,
	probeId,
	output,
	facts,
	settings,
	preparationKey,
	rejected,
	ready,
	disabled,
	onChange,
}: Props) {
	const labels = usePreparationLabels();
	const localGpuEnabled = useLocalGpuEnabled();
	const { t } = useT();
	const required = vodInputTimelineNeedsPreparation(document);
	const pinned = settings?.encoderVersion === "3.0.0";
	const cloudEnabled = required && ready && pinned && settings.cloudSupported;
	const cloud = useMemo(
		() =>
			cloudEnabled && facts
				? getCloudTimelineRequirements(document, facts)
				: null,
		[cloudEnabled, document, facts],
	);
	const [mode, setMode] = useState<"cloud" | "file" | null>(null);
	// Removing a filter or reverting the encoder must never restart a
	// canceled cloud request. An MP4 uses neither of those settings.
	useEffect(() => {
		if (mode === "cloud" && !cloud) setMode(null);
	}, [mode, cloud]);
	const receiptKey =
		mode === "cloud" && settings
			? cloudTimelinePreparationKey(preparationKey, settings)
			: preparationKey;
	const request =
		mode && ready && probeId && output && (mode === "file" || cloud)
			? {
					kind: "TIMELINE_PREPARE" as const,
					...(mode === "cloud" ? { mode: "CLOUD_CONCATENATION" as const } : {}),
					probeId,
					document,
					output,
				}
			: null;
	const work = usePreviewTask(request, { debounceMs: 0 });
	const filler = work.ready?.result?.cloudConcatenation?.filler;
	const wrongFiller =
		mode === "cloud" &&
		work.ready &&
		(!cloud ||
			(filler
				? !matchesCloudTimelineFiller(cloud, filler)
				: cloud.fillerDurationMs > 0));
	const receipt = wrongFiller ? null : work.ready;
	const callback = useRef(onChange);
	callback.current = onChange;
	useEffect(() => {
		callback.current?.(receipt ? { key: receiptKey, task: receipt } : null);
	}, [receipt, receiptKey]);
	if (!required) return null;
	const missingOutput = !output?.credentialId || !output.bucket;
	const tooLong =
		getVodInputTimelineDurationMs(document) >
		MAX_VOD_INPUT_PREPARATION_DURATION_MS;
	const blocked =
		disabled || !ready || !probeId || missingOutput || tooLong || work.pending;
	const complete = !!receipt && !rejected;
	const error =
		work.error || (wrongFiller || rejected ? "invalidResponse" : null);
	const start = (choice: NonNullable<typeof mode>) => {
		setMode(choice);
		work.retry();
	};
	return (
		<div className="min-w-0 space-y-2 text-sm">
			<div className="flex flex-wrap items-center gap-2">
				{cloud && (
					<Button
						disabled={blocked || (complete && mode === "cloud")}
						onClick={() => start("cloud")}
					>
						{mode === "cloud" && complete
							? labels.cloudReady
							: mode === "cloud" && work.pending
								? labels.cloudPending
								: labels.cloud}
					</Button>
				)}
				<Button
					variant="secondary"
					disabled={blocked || (complete && mode === "file")}
					onClick={() => start("file")}
				>
					{mode === "file" && complete
						? labels.bakeReady
						: mode === "file" && work.pending
							? labels.bakePending
							: labels.bake}
				</Button>
				{work.pending && (
					<Button variant="ghost" onClick={() => setMode(null)}>
						{labels.cancel}
					</Button>
				)}
				{missingOutput && (
					<span className="text-zinc-400">{labels.output}</span>
				)}
				{tooLong && (
					<span role="status" className="text-amber-400">
						{labels.limit}
					</span>
				)}
				{error && (
					<span role="status" className="text-amber-400">
						{Object.hasOwn(labels.errors, error)
							? labels.errors[error as keyof typeof labels.errors]
							: labels.failed}
						{mode === "cloud" && ` ${labels.fallback}`}
					</span>
				)}
				<details className="text-xs text-zinc-400">
					<summary className="cursor-pointer">{labels.details}</summary>
					<p className="max-w-xl whitespace-normal pt-1">
						{localGpuEnabled ? labels.bakeHelp : t("localGpu.preparation")}
					</p>
				</details>
			</div>
			{settings &&
				ready &&
				!tooLong &&
				!(mode === "file" && (work.pending || complete)) && (
					<p className="text-xs text-zinc-400">
						{cloud ? (
							<>
								{labels.cloudHelp}{" "}
								{cloud.fillerDurationMs > 0 ? labels.gaps : labels.noGaps}
								{!error && !complete && ` ${labels.fallback}`}
							</>
						) : pinned ? (
							<>
								{labels.unsupported} {labels.fallback}
							</>
						) : (
							labels.version
						)}
					</p>
				)}
		</div>
	);
}
