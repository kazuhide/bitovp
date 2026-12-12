"use client";

import {
	type AisaFrameCandidate,
	type AisaFramingAspect,
	type AisaPreviewGeometry,
	type AisaReviewReference,
	aisaFramingAspects,
	collectAisaMarkers,
	collectAisaReview,
	compareAisaCatalogMetadata,
	compareAisaRatingPolicy,
	formatAisaMarkers,
	MAX_AISA_REVIEW_REFERENCE_BYTES,
	type NormalizedCropRect,
	parseAisaReviewReference,
	type SceneAnalysisDocument,
	suggestAisaFrameCrop,
	suggestAisaFrames,
} from "@bitovp/core";
import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { SelectNative } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";

type InsightsProps = {
	document: SceneAnalysisDocument;
	geometry?: AisaPreviewGeometry;
	reference?: { title: string; description: string };
	onSeek?: (time: number) => void;
};

function markerTime(seconds: number) {
	const milliseconds = Math.round(seconds * 1000);
	const parts = [
		Math.floor(milliseconds / 3_600_000),
		Math.floor(milliseconds / 60_000) % 60,
		Math.floor(milliseconds / 1000) % 60,
	];
	return `${parts.map((part) => String(part).padStart(2, "0")).join(":")}.${String(milliseconds % 1000).padStart(3, "0")}`;
}

function SeekTime({
	time,
	onSeek,
}: {
	time: number;
	onSeek?: InsightsProps["onSeek"];
}) {
	const { t } = useT();
	return onSeek ? (
		<Button
			size="sm"
			variant="ghost"
			className="h-7 font-mono tabular-nums"
			aria-label={t("library.seek", { seconds: time })}
			onClick={() => onSeek(time)}
		>
			{markerTime(time)}
		</Button>
	) : (
		<span className="font-mono tabular-nums">{markerTime(time)}</span>
	);
}

function downloadMarkers(
	markers: ReturnType<typeof collectAisaMarkers>,
	format: "json" | "xml" | "vtt",
) {
	const mime = {
		json: "application/json",
		xml: "application/xml",
		vtt: "text/vtt",
	}[format];
	const url = URL.createObjectURL(
		new Blob([formatAisaMarkers(markers, format)], { type: mime }),
	);
	const link = window.document.createElement("a");
	link.href = url;
	link.download = `aisa-markers.${format}`;
	link.click();
	window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

function TimelineMarkers({
	analysis,
	onSeek,
}: {
	analysis: SceneAnalysisDocument;
	onSeek?: InsightsProps["onSeek"];
}) {
	const { t } = useT();
	const markers = useMemo(() => collectAisaMarkers(analysis), [analysis]);
	const editTypes = ["SKIP_INTRO", "SKIP_OUTRO", "LOGO", "BUMPER"] as const;
	return (
		<section
			className="space-y-2"
			aria-label={t("library.aisaInsights.markers")}
		>
			<div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
				<h4 className="font-medium">{t("library.aisaInsights.markers")}</h4>
				{markers.chapters.length > 0 && (
					<div className="flex flex-wrap gap-1">
						{(["json", "xml", "vtt"] as const).map((format) => (
							<Button
								key={format}
								variant="secondary"
								size="sm"
								onClick={() => downloadMarkers(markers, format)}
							>
								{t(`library.aisaInsights.export.${format}`)}
							</Button>
						))}
					</div>
				)}
			</div>
			<div className="flex flex-wrap gap-2 text-xs">
				{editTypes.map((kind) => {
					const count = markers.edits.filter(
						(item) => item.kind === kind,
					).length;
					return count > 0 ? (
						<span
							key={kind}
							className="rounded border border-zinc-700 px-2 py-1"
						>
							{t(`library.aisaInsights.marker.${kind}`)} · {count}
						</span>
					) : null;
				})}
				<span className="rounded border border-zinc-700 px-2 py-1">
					{t("library.aisaInsights.marker.AD")} · {markers.adBreaks.length}
				</span>
			</div>
			{(markers.edits.length > 0 || markers.adBreaks.length > 0) && (
				<ul className="max-h-56 divide-y divide-zinc-800 overflow-auto rounded border border-zinc-800 text-sm">
					{markers.edits.map((mark) => (
						<li
							key={mark.sceneId}
							className="flex flex-wrap items-center gap-x-2 px-2 py-1"
						>
							<SeekTime time={mark.start} onSeek={onSeek} />–
							<span className="font-mono text-zinc-400">
								{markerTime(mark.end)}
							</span>
							<span>{t(`library.aisaInsights.marker.${mark.kind}`)}</span>
							<span className="break-words text-zinc-400">{mark.title}</span>
						</li>
					))}
					{markers.adBreaks.map((mark) => (
						<li
							key={mark.sceneId}
							className="flex flex-wrap items-center gap-x-2 px-2 py-1"
						>
							<SeekTime time={mark.at} onSeek={onSeek} />
							<span>
								{t("library.aisaInsights.marker.AD")} · {mark.score}
							</span>
							<span className="break-words text-zinc-400">{mark.reason}</span>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}

function rectStyle(rect: NormalizedCropRect) {
	return {
		left: `${rect.x * 100}%`,
		top: `${rect.y * 100}%`,
		width: `${rect.w * 100}%`,
		height: `${rect.h * 100}%`,
	};
}

function CropDiagram({
	candidate,
	geometry,
	aspect,
}: {
	candidate: AisaFrameCandidate;
	geometry: AisaPreviewGeometry;
	aspect: AisaFramingAspect;
}) {
	const { t } = useT();
	const { subjects, crop, openRegion } = suggestAisaFrameCrop(
		candidate,
		geometry,
		aspect,
	);
	return (
		<div className="flex flex-wrap items-start gap-3">
			<div
				className="relative h-24 w-auto max-w-full overflow-hidden rounded border border-zinc-700 bg-zinc-950"
				style={{ aspectRatio: geometry.width / geometry.height }}
				role="img"
				aria-label={t("library.aisaInsights.framingDiagram", { ratio: aspect })}
			>
				{crop && (
					<span
						className="absolute border-2 border-emerald-300"
						style={rectStyle(crop)}
					/>
				)}
				<span
					className="absolute border border-amber-300 bg-amber-400/20"
					style={rectStyle(subjects)}
				/>
				{openRegion && (
					<span
						className="absolute border border-dashed border-sky-300 bg-sky-400/20"
						style={rectStyle(openRegion)}
					/>
				)}
			</div>
			<div className="grid gap-1 text-xs text-zinc-300">
				<span className="text-amber-300">
					{t("library.aisaInsights.observedSubjects", {
						count: candidate.boxCount,
					})}
				</span>
				<span className={crop ? "text-emerald-300" : undefined}>
					{t(crop ? "library.aisaInsights.crop" : "library.aisaInsights.fit")}
				</span>
				{openRegion && (
					<span className="text-sky-300">
						{t("library.aisaInsights.openRegion")}
					</span>
				)}
			</div>
		</div>
	);
}

function FrameSuggestions({
	analysis,
	geometry,
	onSeek,
}: {
	analysis: SceneAnalysisDocument;
	geometry?: AisaPreviewGeometry;
	onSeek?: InsightsProps["onSeek"];
}) {
	const { t } = useT();
	const candidates = useMemo(() => suggestAisaFrames(analysis), [analysis]);
	const [aspect, setAspect] = useState<AisaFramingAspect>("9:16");
	return (
		<section
			className="space-y-2"
			aria-label={t("library.aisaInsights.frames")}
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<h4 className="font-medium">{t("library.aisaInsights.frames")}</h4>
				{geometry && candidates.length > 0 && (
					<SelectNative
						className="w-auto"
						value={aspect}
						aria-label={t("library.aisaInsights.ratio")}
						onChange={(event) => {
							const selected = aisaFramingAspects.find(
								(item) => item === event.currentTarget.value,
							);
							if (selected) setAspect(selected);
						}}
					>
						{aisaFramingAspects.map((item) => (
							<option key={item}>{item}</option>
						))}
					</SelectNative>
				)}
			</div>
			{candidates.length === 0 ? (
				<p className="text-sm text-zinc-400">
					{t("library.aisaInsights.noFrames")}
				</p>
			) : (
				<>
					<p className="text-xs text-zinc-400">
						{t(
							geometry
								? "library.aisaInsights.sampleHint"
								: "library.aisaInsights.geometryPending",
						)}
					</p>
					<ul className="grid gap-2">
						{candidates.map((candidate) => (
							<li
								key={candidate.sceneId}
								className="space-y-2 rounded border border-zinc-800 p-2"
							>
								<div className="flex flex-wrap items-baseline gap-x-2 text-sm">
									<SeekTime time={candidate.time} onSeek={onSeek} />
									<span className="break-words">{candidate.sceneTitle}</span>
									<span className="text-xs text-zinc-400">
										{t(`library.aisaInsights.advisory.${candidate.advisory}`)}
									</span>
								</div>
								{geometry && (
									<CropDiagram
										candidate={candidate}
										geometry={geometry}
										aspect={aspect}
									/>
								)}
							</li>
						))}
					</ul>
				</>
			)}
		</section>
	);
}

function ContentReview({
	analysis,
	onSeek,
	reference,
}: {
	analysis: SceneAnalysisDocument;
	onSeek?: InsightsProps["onSeek"];
	reference?: InsightsProps["reference"];
}) {
	const { t } = useT();
	const review = useMemo(() => collectAisaReview(analysis), [analysis]);
	const [upload, setUpload] = useState<AisaReviewReference | null>(null);
	const [referenceState, setReferenceState] = useState<
		"idle" | "reading" | "error"
	>("idle");
	const reviewReference = { ...reference, ...upload };
	const differences = compareAisaCatalogMetadata(analysis, reviewReference);
	const ratingResults = compareAisaRatingPolicy(
		analysis,
		reviewReference.acceptedRatings ?? [],
	);
	async function readReference(file: File) {
		setReferenceState("reading");
		try {
			if (file.size > MAX_AISA_REVIEW_REFERENCE_BYTES)
				throw new RangeError("Metadata too large");
			setUpload(parseAisaReviewReference(await file.text()));
			setReferenceState("idle");
		} catch {
			setUpload(null);
			setReferenceState("error");
		}
	}

	return (
		<section
			className="space-y-2 text-sm"
			aria-label={t("library.aisaInsights.review")}
		>
			<h4 className="font-medium">{t("library.aisaInsights.review")}</h4>
			{(analysis.inputLanguageCodes?.length ?? 0) > 0 && (
				<p className="text-zinc-300">
					{t("library.analysisFields.inputLanguageCodes")} ·{" "}
					{analysis.inputLanguageCodes?.join(", ")}
				</p>
			)}
			<details className="rounded border border-zinc-800 p-2">
				<summary className="cursor-pointer">
					{t("library.aisaInsights.generatedRatings")} ·{" "}
					{analysis.ratings?.length || t("library.unreported")}
				</summary>
				{analysis.ratings?.length ? (
					<dl className="mt-2 grid grid-cols-[minmax(0,1fr)_auto] gap-2">
						{analysis.ratings.map((rating, index) => (
							<div
								key={`${rating.region}-${rating.system}-${index}`}
								className="contents"
							>
								<dt className="break-words text-zinc-400">
									{rating.region} · {rating.system}
								</dt>
								<dd className="font-medium">{rating.rating}</dd>
							</div>
						))}
					</dl>
				) : null}
			</details>
			<div className="flex flex-wrap items-center gap-2 text-xs">
				<span className="font-medium">
					{t("library.aisaInsights.shotAdvisories")}
				</span>
				{(["REPORTED", "NO_FINDINGS", "BLOCKED", "UNAVAILABLE"] as const).map(
					(state) => (
						<span
							key={state}
							className="rounded border border-zinc-700 px-2 py-0.5"
						>
							{t(`library.aisaInsights.advisory.${state}`)} ·{" "}
							{review.shotCoverage[state]}
						</span>
					),
				)}
			</div>
			{(review.shotReviews.length > 0 || review.topicReviews.length > 0) && (
				<ul className="max-h-56 divide-y divide-zinc-800 overflow-auto rounded border border-zinc-800">
					{review.shotReviews.map((shot) => (
						<li
							key={`${shot.sceneId}:${shot.shotIndex}`}
							className="flex flex-wrap items-baseline gap-x-2 px-2 py-1"
						>
							<SeekTime time={shot.start} onSeek={onSeek} />
							<span className="text-amber-300">
								{t(`library.aisaInsights.advisory.${shot.state}`)}
							</span>
							<span className="break-words text-zinc-400">
								{shot.advisories
									.map(
										({ category, confidence }) => `${category} (${confidence})`,
									)
									.join(" · ")}
							</span>
						</li>
					))}
					{review.topicReviews.map((scene) => (
						<li
							key={scene.sceneId}
							className="flex flex-wrap items-center gap-x-2 px-2 py-1"
						>
							<SeekTime time={scene.start} onSeek={onSeek} />
							<span className="break-words text-zinc-300">
								{scene.topics.join(" · ")}
							</span>
						</li>
					))}
				</ul>
			)}
			<details className="rounded border border-zinc-800 p-2">
				<summary className="cursor-pointer">
					{t("library.aisaInsights.catalog")}
				</summary>
				<div className="mt-2 space-y-2">
					<label className="grid gap-1 text-sm">
						{t("library.aisaInsights.referenceFile")}
						<input
							type="file"
							accept=".json,application/json"
							className="block max-w-full text-xs text-zinc-300 file:mr-2 file:rounded file:border file:border-zinc-700 file:bg-zinc-900 file:px-2 file:py-1"
							disabled={referenceState === "reading"}
							onChange={(event) => {
								const file = event.currentTarget.files?.[0];
								event.currentTarget.value = "";
								if (file) void readReference(file);
							}}
						/>
					</label>
					<p className="break-words text-xs text-zinc-400">
						{t("library.aisaInsights.referenceHint")}
					</p>
					{referenceState === "error" && (
						<p role="alert" className="text-amber-300">
							{t("library.aisaInsights.referenceInvalid")}
						</p>
					)}
					{upload && (
						<div className="flex flex-wrap items-center gap-1">
							<span role="status" className="text-zinc-300">
								{t("library.aisaInsights.referenceLoaded")}
							</span>
							<Button
								variant="ghost"
								size="sm"
								disabled={referenceState === "reading"}
								onClick={() => setUpload(null)}
							>
								{t("library.aisaInsights.clearReference")}
							</Button>
						</div>
					)}
					<ul className="space-y-2">
						{differences.map(({ field, status, observed, expected }) => (
							<li key={field} className="break-words">
								<p>
									{t(
										field === "description"
											? "library.description"
											: `library.analysisFields.${field}`,
									)}{" "}
									· {t(`library.aisaInsights.catalogState.${status}`)}
								</p>
								{status !== "MATCH" && (
									<div className="max-h-32 overflow-auto whitespace-pre-wrap text-zinc-400">
										<p>
											{t("library.aisaInsights.catalogReference")} · {expected}
										</p>
										<p>AISA · {observed || t("library.unreported")}</p>
									</div>
								)}
							</li>
						))}
					</ul>
					{ratingResults.length > 0 && (
						<div className="space-y-1">
							<p className="font-medium">
								{t("library.aisaInsights.ratingPolicy")}
							</p>
							<ul>
								{ratingResults.map(
									({ region, system, observed, allowed, status }, index) => (
										<li
											key={`${region}:${system}:${index}`}
											className="break-words"
										>
											{region} · {system} ·{" "}
											{t(`library.aisaInsights.catalogState.${status}`)}
											<p className="text-zinc-400">
												{t("library.aisaInsights.catalogReference")} ·{" "}
												{allowed.join(", ")} / AISA ·{" "}
												{observed.join(", ") || t("library.unreported")}
											</p>
										</li>
									),
								)}
							</ul>
						</div>
					)}
				</div>
			</details>
		</section>
	);
}

export function AisaInsights({
	document,
	geometry,
	reference,
	onSeek,
}: InsightsProps) {
	const { t } = useT();
	const [open, setOpen] = useState(false);
	return (
		<details
			className="rounded-lg border border-zinc-700 bg-zinc-950/50 p-3"
			onToggle={(event) => setOpen(event.currentTarget.open)}
		>
			<summary className="cursor-pointer font-semibold focus-visible:outline-2 focus-visible:outline-emerald-400">
				{t("library.aisaInsights.title")}
			</summary>
			{open && (
				<div className="mt-3 grid gap-4 divide-y divide-zinc-800 [&>section+section]:pt-4">
					<TimelineMarkers analysis={document} onSeek={onSeek} />
					<FrameSuggestions
						analysis={document}
						geometry={geometry}
						onSeek={onSeek}
					/>
					<ContentReview
						analysis={document}
						onSeek={onSeek}
						reference={reference}
					/>
				</div>
			)}
		</details>
	);
}
