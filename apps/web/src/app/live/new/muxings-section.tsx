"use client";

import type { CredentialSummaryWire } from "@bitovp/core";
import { audioKeys, videoKeys } from "@/app/vod/new/build-plan";
import { CMAF_CHUNK_FIELDS } from "@/app/vod/new/cmaf-fields";
import {
	audioCopyLabel,
	videoCopyLabel,
} from "@/app/vod/new/rendition-add-controls";
import { TransportStreamFields } from "@/app/vod/new/transport-stream-fields";
import {
	COMPACT_NUMBER_INPUT_CLASS,
	OptionsGrid,
} from "@/app/vod/new/wizard-fields";
import { Field } from "@/components/ui/field";
import { Input, SelectNative } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";
import type {
	LiveAudioRendition,
	LiveVideoRendition,
	LiveWizardState,
} from "./build-live-plan";
import {
	createLiveEncryptionModel,
	LiveEncryptionOrphans,
	LiveMuxingEncryption,
} from "./encryption-section";
import { LiveMuxingFields } from "./live-rendition-fields";

/** Container and file settings share the existing rendition state. */
export function LiveMuxingsSection({
	state,
	credentials = [],
	onPatch,
}: {
	state: LiveWizardState;
	credentials?: CredentialSummaryWire[];
	onPatch: (partial: Partial<LiveWizardState>) => void;
}) {
	const { t } = useT();
	// Freeze derived identities before changing any packaging or audio relation.
	const vKeys = videoKeys(state.videos);
	const aKeys = audioKeys(state.audios);
	const stableVideos: LiveVideoRendition[] = state.videos.map(
		(video, index) => ({
			...video,
			extras: { ...video.extras, key: vKeys[index] },
		}),
	);
	const stableAudios: LiveAudioRendition[] = state.audios.map(
		(audio, index) => ({
			...audio,
			extras: { key: aKeys[index] },
		}),
	);
	const patchPackaging = (partial: Partial<LiveWizardState>) =>
		onPatch({ videos: stableVideos, audios: stableAudios, ...partial });
	const encryption = createLiveEncryptionModel(state, patchPackaging);
	const patchVideo = (index: number, partial: Partial<LiveVideoRendition>) => {
		const next = [...stableVideos];
		const current = next[index];
		if (!current) {
			return;
		}
		next[index] = { ...current, ...partial };
		patchPackaging({ videos: next });
	};
	const audioChoices = state.audios.map((audio, index) => ({
		key: aKeys[index] ?? `audio${index + 1}`,
		label: `${audio.codec} ${Math.round(audio.bitrate / 1000)}k`,
	}));
	/**
	 * This track's selection, resolved against the tracks that CURRENTLY exist —
	 * a stored key outlives the rendition it named, and a stale key is not a
	 * selection. `buildLiveChannelPlan` filters the same way.
	 */
	const selectedFor = (video: LiveVideoRendition): string | undefined =>
		(video.muxedAudioKeys ?? []).find((key) =>
			audioChoices.some((choice) => choice.key === key),
		);
	const carriedAudioKeys = new Set(
		state.videos.flatMap((video) =>
			(video.container ?? "FMP4") === "TS" ? (video.muxedAudioKeys ?? []) : [],
		),
	);

	const patchAudio = (index: number, partial: Partial<LiveAudioRendition>) => {
		const next = [...stableAudios];
		const current = next[index];
		if (!current) {
			return;
		}
		next[index] = { ...current, ...partial };
		patchPackaging({ audios: next });
	};

	const selectBundledAudio = (index: number, key: string) => {
		// Selecting a bundled track defaults to one delivery. The separate
		// checkbox remains available for an explicit standalone copy.
		patchPackaging({
			videos: stableVideos.map((video, i) =>
				i === index
					? { ...video, muxedAudioKeys: key ? [key] : undefined }
					: video,
			),
			audios: stableAudios.map((audio, i) =>
				key && aKeys[i] === key ? { ...audio, ownContainer: false } : audio,
			),
		});
	};

	return (
		<div className="space-y-3">
			<div className="max-w-xs">
				<Field
					label={t("wizard.segmentLengthS")}
					htmlFor="lw-seglen"
					help={t("liveRendition.sharedSegmentLengthHint")}
				>
					<Input
						id="lw-seglen"
						className={COMPACT_NUMBER_INPUT_CLASS}
						type="number"
						min={0}
						step="any"
						value={state.segmentLength}
						onChange={(event) =>
							patchPackaging({
								segmentLength: Math.max(0, Number(event.target.value)),
							})
						}
					/>
				</Field>
			</div>
			<section className="space-y-3" aria-labelledby="lw-video-muxings">
				<h2 id="lw-video-muxings" className="sr-only">
					{t("wizard.videoRenditions")}
				</h2>
				{state.videos.map((video, index) => (
					<section
						key={vKeys[index]}
						aria-labelledby={`lw-v-${index}-muxing-name`}
						className="space-y-3 rounded-md border border-zinc-800 p-3"
					>
						<div className="flex flex-wrap items-center gap-2">
							<h3
								id={`lw-v-${index}-muxing-name`}
								className="min-w-0 wrap-anywhere font-normal font-mono text-xs text-zinc-300"
							>
								{vKeys[index]}
							</h3>
							<span className="text-xs text-zinc-500">
								{videoCopyLabel(video, index)}
							</span>
						</div>

						<LiveMuxingFields
							idBase={`lw-v-${index}`}
							state={state}
							muxing={video.muxing}
							container={video.container ?? "FMP4"}
							alignVideoTimestamps={
								video.codec === "H264" || video.codec === "H265"
							}
							conditionalTracks={
								video.container === "TS" &&
								Boolean(
									selectedFor(video) &&
										(video.conditions ||
											state.audios.some(
												(audio, i) =>
													aKeys[i] === selectedFor(video) && audio.conditions,
											)),
								)
							}
							onMuxingChange={(muxing) => patchVideo(index, { muxing })}
						>
							<div className="flex flex-wrap items-start gap-x-4 gap-y-3">
								<Field
									label={t("wizard.container")}
									htmlFor={`lw-v-${index}-container`}
									tooltip={`${t("ui.tsHlsOnlyH264Only")} ${t("wizard.cmafCompatibility")}`}
								>
									<SelectNative
										id={`lw-v-${index}-container`}
										className="w-36 max-w-full"
										value={video.container ?? "FMP4"}
										onChange={(e) =>
											patchVideo(index, {
												container: e.target.value as "FMP4" | "CMAF" | "TS",
											})
										}
									>
										<option value="FMP4">fMP4</option>
										{video.codec === "H264" ? (
											<option value="CMAF">CMAF</option>
										) : null}
										<option value="TS">{t("ui.ts")}</option>
									</SelectNative>
								</Field>
								{(video.container ?? "FMP4") === "TS" &&
								audioChoices.length > 0 ? (
									<Field
										label={t("wizard.muxedAudio")}
										htmlFor={`lw-v-${index}-muxaudio`}
										tooltip={
											selectedFor(video)
												? t("wizardX.muxedAudioCarrying", {
														key: selectedFor(video) ?? "",
													})
												: t("wizard.muxedAudioHint")
										}
									>
										<SelectNative
											id={`lw-v-${index}-muxaudio`}
											className="w-56 max-w-full"
											value={selectedFor(video) ?? ""}
											onChange={(e) =>
												selectBundledAudio(index, e.target.value)
											}
										>
											<option value="">{t("wizard.muxedAudioNone")}</option>
											{audioChoices.map((choice) => (
												<option key={choice.key} value={choice.key}>
													{choice.key} · {choice.label}
												</option>
											))}
										</SelectNative>
									</Field>
								) : null}
							</div>
						</LiveMuxingFields>
						{video.container === "CMAF" ? (
							<OptionsGrid
								idBase={`lw-v-${index}-cmaf`}
								value={video.cmaf ?? {}}
								fields={CMAF_CHUNK_FIELDS}
								onChange={(cmaf) => patchVideo(index, { cmaf })}
							/>
						) : null}
						{video.container === "TS" ? (
							<TransportStreamFields
								idBase={`lw-v-${index}`}
								kind="TS"
								value={video.muxing ?? {}}
								trackKeys={[
									vKeys[index] ?? `video${index + 1}`,
									...(video.muxedAudioKeys ?? []).filter((key) =>
										audioChoices.some((choice) => choice.key === key),
									),
								]}
								onChange={(patch) =>
									patchVideo(index, { muxing: { ...video.muxing, ...patch } })
								}
							/>
						) : null}
						<LiveMuxingEncryption
							model={encryption}
							muxingKey={vKeys[index] ?? `video${index + 1}`}
							credentials={credentials}
						/>
					</section>
				))}
			</section>
			<section className="space-y-3" aria-labelledby="lw-audio-muxings">
				<h2 id="lw-audio-muxings" className="sr-only">
					{t("wizard.audioRenditions")}
				</h2>
				{state.audios.map((audio, index) => (
					<section
						key={aKeys[index]}
						aria-labelledby={`lw-a-${index}-muxing-name`}
						className="space-y-3 rounded-md border border-zinc-800 p-3"
					>
						<div className="flex flex-wrap items-center gap-2">
							<h3
								id={`lw-a-${index}-muxing-name`}
								className="min-w-0 wrap-anywhere font-normal font-mono text-xs text-zinc-300"
							>
								{aKeys[index]}
							</h3>
							<span className="text-xs text-zinc-500">
								{audioCopyLabel(audio, index)}
							</span>
						</div>
						<LiveMuxingFields
							idBase={`lw-a-${index}`}
							state={state}
							muxing={audio.muxing}
							container={audio.container ?? "FMP4"}
							ownsContainer={
								audio.ownContainer !== false ||
								!carriedAudioKeys.has(aKeys[index] ?? "")
							}
							onMuxingChange={(muxing) => patchAudio(index, { muxing })}
						>
							<div className="flex flex-wrap items-start gap-x-4 gap-y-3">
								<Field
									label={t("wizard.container")}
									htmlFor={`lw-a-${index}-container`}
									tooltip={`${t("ui.tsHlsOnlyAacOnly")} ${t("wizard.cmafCompatibility")}`}
								>
									<SelectNative
										id={`lw-a-${index}-container`}
										className="w-36 max-w-full"
										value={audio.container ?? "FMP4"}
										onChange={(e) =>
											patchAudio(index, {
												container: e.target.value as "FMP4" | "CMAF" | "TS",
											})
										}
									>
										<option value="FMP4">fMP4</option>
										{audio.codec === "AAC" ? (
											<option value="CMAF">CMAF</option>
										) : null}
										<option value="TS">{t("ui.ts")}</option>
									</SelectNative>
								</Field>
								<Field
									label={t("wizard.ownContainer")}
									htmlFor={`lw-a-${index}-own`}
									tooltip={
										audio.ownContainer === false
											? carriedAudioKeys.has(aKeys[index] ?? "")
												? t("wizard.ownContainerOffHint")
												: t("wizard.ownContainerOffUncarriedHint")
											: t("wizard.ownContainerOnHint")
									}
								>
									<label
										htmlFor={`lw-a-${index}-own`}
										className="flex h-9 items-center gap-2 text-xs text-zinc-300"
									>
										<input
											id={`lw-a-${index}-own`}
											type="checkbox"
											className="h-3.5 w-3.5 accent-emerald-600"
											checked={audio.ownContainer !== false}
											onChange={(e) =>
												patchAudio(index, {
													ownContainer: e.target.checked ? undefined : false,
												})
											}
										/>
										{t("wizard.ownContainerLabel")}
									</label>
								</Field>
							</div>
						</LiveMuxingFields>
						{audio.container === "CMAF" ? (
							<div className="basis-full">
								<OptionsGrid
									idBase={`lw-a-${index}-cmaf`}
									value={audio.cmaf ?? {}}
									fields={CMAF_CHUNK_FIELDS}
									onChange={(cmaf) => patchAudio(index, { cmaf })}
								/>
							</div>
						) : null}
						{audio.container === "TS" &&
						(audio.ownContainer !== false ||
							!carriedAudioKeys.has(aKeys[index] ?? "")) ? (
							<TransportStreamFields
								idBase={`lw-a-${index}`}
								kind="TS"
								value={audio.muxing ?? {}}
								trackKeys={[aKeys[index] ?? `audio${index + 1}`]}
								onChange={(patch) =>
									patchAudio(index, { muxing: { ...audio.muxing, ...patch } })
								}
							/>
						) : null}
						<LiveMuxingEncryption
							model={encryption}
							muxingKey={aKeys[index] ?? `audio${index + 1}`}
							credentials={credentials}
						/>
					</section>
				))}
			</section>
			<LiveEncryptionOrphans model={encryption} />
		</div>
	);
}
