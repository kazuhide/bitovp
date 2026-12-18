"use client";

import type { VodInputFavoriteWire } from "@bitovp/core/vod-input-timeline";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { useLocalGpuAllows } from "@/lib/feature-flags/context";
import { ClipInspector } from "./clip-inspector";
import { EditorToolbar } from "./editor-toolbar";
import { ImagePlacementDialog } from "./image-placement-dialog";
import { taskErrorText } from "./labels";
import { PrepareTimelineControl } from "./prepare-timeline-control";
import {
	buildPreparedImagePlacement,
	preparedImageFile,
} from "./prepared-image-placement";
import { PreviewMonitor } from "./preview-monitor";
import { availableSourceDuration } from "./source-availability";
import { SourceBin } from "./source-bin";
import { SourceInsertionControls } from "./source-insertion-controls";
import { timelinePreparationKey } from "./timeline-preparation";
import { TimelineTracks } from "./timeline-tracks";
import type { VodInputTimelineEditorProps } from "./types";
import { useInputTimelineWorkbench } from "./use-input-timeline-workbench";

export type {
	InputTimelineReadiness,
	VodInputTimelineEditorProps,
} from "./types";

export function VodInputTimelineEditor(props: VodInputTimelineEditorProps) {
	const { sources, onAddSource, disabled = false, previewNotice } = props;
	const canPrepareImage = useLocalGpuAllows("IMAGE_PREPARE");
	const w = useInputTimelineWorkbench(props);
	const [image, setImage] = useState<{
		favorite: VodInputFavoriteWire;
		documentKey: string;
	} | null>(null);
	const document = w.document;
	const selectedFact = w.state.facts.find(
		(source) => source.key === w.selected?.sourceKey,
	);
	return (
		<section
			ref={w.container}
			tabIndex={-1}
			aria-label={w.l.title}
			className="min-w-0 space-y-3 rounded-md border border-zinc-800 p-3"
			onKeyDown={w.onKeyDown}
		>
			{previewNotice === undefined && (
				<PrepareTimelineControl
					document={document}
					probeId={w.state.probeId}
					facts={w.state.facts}
					output={props.imageOutput}
					settings={props.preparationSettings}
					rejected={props.preparationRejected}
					preparationKey={timelinePreparationKey(
						document,
						sources,
						props.imageOutput ?? { credentialId: "", bucket: "", prefix: "" },
						w.state.probeId,
						props.preparationSettings,
					)}
					ready={w.state.ready}
					disabled={disabled || w.dragging}
					onChange={props.onPreparationChange}
				/>
			)}
			<div className="grid min-w-0 grid-cols-1 gap-3 lg:grid-cols-[minmax(140px,0.8fr)_minmax(0,2fr)_minmax(110px,0.65fr)]">
				<SourceBin
					sources={sources}
					facts={w.state.facts}
					selectedKey={w.mode === "source" ? w.sourceKey : null}
					disabled={disabled || w.dragging}
					canAdd={w.canQuickAdd}
					onAddSource={onAddSource}
					onAdd={w.add}
					onSelect={w.selectSource}
					onUseFavorite={props.onUseFavorite}
					canUseLogo={props.canUseLogo}
					canUseMedia={props.canUseMedia}
					onPrepareImage={
						props.onImportPreparedSource
							? (favorite) =>
									setImage({
										favorite,
										documentKey: JSON.stringify(w.document),
									})
							: undefined
					}
				/>
				<div className="min-w-0">
					{previewNotice === undefined ? (
						<PreviewMonitor
							task={w.state.preview.ready ?? w.state.preview.previous}
							stale={w.state.preview.stale}
							pending={w.state.probe.pending || w.state.preview.pending}
							mode={w.mode}
							positionMs={
								w.mode === "source" ? w.sourcePosition : w.editor.positionMs
							}
							durationMs={w.previewDurationMs}
							whole={w.whole}
							fullAllowed={w.state.fullAllowed}
							onWhole={w.setWhole}
							onMode={w.setMode}
							onPosition={w.onPlayback}
							onSeek={w.sourceSeek}
							onError={w.mediaError}
						/>
					) : (
						<p className="rounded border border-zinc-800 p-3 text-sm text-zinc-400">
							{previewNotice}
						</p>
					)}
					{w.mode === "source" && w.selectedSource && (
						<SourceInsertionControls
							key={w.selectedSource.key}
							availableDurationMs={w.insertion.availableDurationMs}
							range={w.insertion.range}
							targetLabel={w.targetLabel}
							selected={w.selected}
							appendPositionMs={w.insertion.appendPositionMs}
							canAppend={w.insertion.canAppend}
							canReplace={w.insertion.canReplace}
							error={w.insertion.replaceError ?? w.insertion.appendError}
							disabled={disabled || w.dragging}
							onRange={w.insertion.setRange}
							onAppend={() => w.insertion.append()}
							onReplace={w.insertion.replace}
							onInvalid={w.invalid}
						/>
					)}
				</div>
				{w.selected ? (
					<ClipInspector
						key={`${w.editor.selectedTrack}:${w.selected.id}:${w.selected.inMs}:${w.selected.outMs}`}
						clip={w.selected}
						source={selectedFact}
						availableDurationMs={
							selectedFact
								? availableSourceDuration(
										selectedFact,
										w.linked ? "both" : w.editor.selectedTrack,
										document.audioEnabled,
									)
								: 0
						}
						name={w.names[w.selected.sourceKey] ?? w.selected.sourceKey}
						disabled={disabled || w.dragging}
						onChange={w.changeRange}
						onError={w.invalid}
					/>
				) : (
					<div className="text-xs text-zinc-400">{w.l.addClip}</div>
				)}
			</div>
			<EditorToolbar
				disabled={disabled || w.dragging}
				canUndo={w.editor.canUndo}
				canRedo={w.editor.canRedo}
				canSplit={w.canSplit}
				canMoveEarlier={w.canMoveEarlier}
				canMoveLater={w.canMoveLater}
				canDelete={!!w.selected}
				audioEnabled={document.audioEnabled}
				linked={w.linked}
				linkAvailable={w.linkAvailable}
				targetLabel={w.targetLabel}
				onLinked={w.setLinked}
				onUndo={w.editor.undo}
				onRedo={w.editor.redo}
				onSplit={w.split}
				onEarlier={() => w.move(-1)}
				onLater={() => w.move(1)}
				onDelete={() => w.selected && w.remove(w.selected.id)}
				onAudio={w.toggleAudio}
			/>
			<TimelineTracks
				document={document}
				facts={w.state.facts}
				names={w.names}
				selectedId={w.editor.selectedId}
				selectedTrack={w.editor.selectedTrack}
				linked={w.linkPreference}
				positionMs={w.editor.positionMs}
				disabled={disabled}
				onSelect={w.selectClip}
				onSelectTrack={w.selectTrack}
				onSeek={w.seek}
				onChange={w.commit}
				onDelete={w.remove}
				onError={w.invalid}
				onDragging={w.setDragging}
			/>
			{w.state.probe.pending && (
				<p role="status" className="text-xs text-zinc-400">
					{w.l.preparing}
				</p>
			)}
			{canPrepareImage && image && props.onImportPreparedSource && (
				<ImagePlacementDialog
					favorite={image.favorite}
					initialOutput={props.imageOutput}
					credentials={props.imageCredentials ?? []}
					positionMs={w.editor.positionMs}
					durationMs={w.document.durationMs}
					disabled={disabled || w.dragging}
					onClose={() => setImage(null)}
					onPlace={(prepared, placement, kind) => {
						if (JSON.stringify(w.document) !== image.documentKey || disabled)
							throw new Error("IMAGE_EDIT_CHANGED");
						const file = preparedImageFile(
							sources,
							prepared,
							kind,
							image.favorite.label,
						);
						const next = buildPreparedImagePlacement(
							w.document,
							prepared,
							placement,
							w.state.facts,
							() => crypto.randomUUID(),
						);
						props.onImportPreparedSource?.(file);
						if (!w.commitPrepared(next)) throw new Error("IMAGE_EDIT_CHANGED");
					}}
				/>
			)}
			{w.error && (
				<div
					role="alert"
					className="flex flex-wrap items-center gap-2 text-xs text-amber-300"
				>
					<span>{taskErrorText(w.error, w.l)}</span>
					{w.canRetry && (
						<Button
							size="sm"
							variant="ghost"
							disabled={disabled || (!w.state.probeError && !w.state.probeId)}
							onClick={w.retry}
						>
							{w.state.probeError ? w.l.retrySources : w.l.retry}
						</Button>
					)}
				</div>
			)}
		</section>
	);
}
