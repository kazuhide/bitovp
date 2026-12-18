"use client";

import {
	type RemediationLoudnessRecipe,
	type RemediationRecipe,
	remediationLoudnessRecipeSchema,
	remediationRecipeSchema,
} from "@bitovp/core";
import { localGpuAllowsRemediation } from "@bitovp/core/local-gpu";
import type { FileQcJob, RemediationStatus } from "@bitovp/db";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { type FormEvent, type ReactNode, useId, useRef, useState } from "react";
import { z } from "zod";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input, SelectNative } from "@/components/ui/input";
import { ApiError, apiFetch } from "@/lib/api";
import { useMutationAccess } from "@/lib/auth/use-role-access";
import { useLocalGpuEnabled } from "@/lib/feature-flags/context";
import { formatDateTime } from "@/lib/format";
import { useT } from "@/lib/i18n/context";

type RemediationJob = {
	id: string;
	status: RemediationStatus;
	dstKey: string;
	outputQcJobId: string | null;
	verification?: {
		verdict: NonNullable<FileQcJob["verdict"]>;
		findings: number;
		loudness: { stream: number; centiLufs: number }[];
	};
	createdAt: string;
	finishedAt: string | null;
	error: string | null;
};
type RemediationHistory = { jobs: RemediationJob[] };
type Kind = RemediationRecipe["kind"];
const kinds = remediationRecipeSchema.options.map(
	(option) => option.shape.kind.value,
);
const singleAudioRecommendation = z.tuple([
	z.object({ recipe: remediationLoudnessRecipeSchema }),
]);

function active(status: RemediationStatus) {
	return status === "PENDING" || status === "RUNNING" || status === "VERIFYING";
}

const loudnessDefaults = remediationLoudnessRecipeSchema.parse({
	kind: "LOUDNESS_2PASS_NORMALIZE",
});
const initialDraft = {
	kind: "" as Kind | "",
	audioStreamIndex: "",
	targetLufs: String(loudnessDefaults.targetLufs),
	truePeakDbtp: String(loudnessDefaults.truePeakDbtp),
	targetLra: String(loudnessDefaults.targetLra),
	order: "tff",
	width: "1920",
	height: "1080",
	timecode: "",
	audioStreamIndexes: "",
	codec: "H264_INTRA_8BIT",
};

function numeric(value: string) {
	return value === "" ? Number.NaN : Number(value);
}

function recipeCandidate(draft: typeof initialDraft): unknown {
	const { kind } = draft;
	switch (kind) {
		case "LOUDNESS_2PASS_NORMALIZE":
			return {
				kind,
				audioStreamIndex:
					draft.audioStreamIndex === ""
						? undefined
						: Number(draft.audioStreamIndex),
				targetLufs: numeric(draft.targetLufs),
				truePeakDbtp: numeric(draft.truePeakDbtp),
				targetLra: numeric(draft.targetLra),
			};
		case "INVERSE_TELECINE":
			return { kind, order: draft.order };
		case "PILLARBOX_SCALE_PAD":
			return {
				kind,
				width: numeric(draft.width),
				height: numeric(draft.height),
			};
		case "REMUX_TIMECODE":
			return { kind, timecode: draft.timecode.trim() };
		case "REMUX_AUDIO_PASSTHROUGH":
			return {
				kind,
				audioStreamIndexes: draft.audioStreamIndexes.split(",").map((item) => {
					const index = item.trim();
					return /^\d+$/u.test(index) ? Number(index) : Number.NaN;
				}),
			};
		case "NORMALIZE_INTERMEDIATE_CODEC":
			return { kind, codec: draft.codec };
		default:
			return { kind };
	}
}

function RemediationForm({
	onSubmit,
	pending,
	error,
	audioIndexes,
	suggestion,
}: {
	onSubmit: (recipe: RemediationRecipe) => void;
	pending: boolean;
	error: Error | null;
	audioIndexes: number[];
	suggestion: RemediationLoudnessRecipe | undefined;
}) {
	const { t } = useT();
	const id = useId();
	const [draft, setDraft] = useState(() =>
		suggestion?.audioStreamIndex !== undefined &&
		audioIndexes.includes(suggestion.audioStreamIndex)
			? {
					...initialDraft,
					kind: suggestion.kind,
					audioStreamIndex: String(suggestion.audioStreamIndex),
					targetLufs: String(suggestion.targetLufs),
					truePeakDbtp: String(suggestion.truePeakDbtp),
					targetLra: String(suggestion.targetLra),
				}
			: initialDraft,
	);
	const localGpuEnabled = useLocalGpuEnabled();
	const [invalid, setInvalid] = useState(false);
	const indexesHint = audioIndexes.length
		? t("fileQc.remediation.audioIndexes", { indices: audioIndexes.join(", ") })
		: undefined;

	function update<K extends keyof typeof initialDraft>(
		field: K,
		value: (typeof initialDraft)[K],
	) {
		setDraft((current) => ({ ...current, [field]: value }));
		setInvalid(false);
	}
	function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (pending) return;
		const parsed = remediationRecipeSchema.safeParse(recipeCandidate(draft));
		if (!parsed.success) {
			setInvalid(true);
			return;
		}
		onSubmit(parsed.data);
	}
	function numericField(
		field: "targetLufs" | "truePeakDbtp" | "targetLra" | "width" | "height",
	) {
		const dimension = field === "width" || field === "height";
		return (
			<Field
				key={field}
				htmlFor={`${id}-${field}`}
				label={t(`fileQc.remediation.${field}`)}
			>
				<Input
					id={`${id}-${field}`}
					type="number"
					step={dimension ? "2" : "any"}
					min={dimension ? 16 : undefined}
					max={dimension ? 8192 : undefined}
					required
					value={draft[field]}
					onChange={(event) => update(field, event.target.value)}
				/>
			</Field>
		);
	}

	let options: ReactNode = null;
	if (draft.kind === "LOUDNESS_2PASS_NORMALIZE") {
		options = (
			<>
				<Field
					htmlFor={`${id}-track`}
					label={t("fileQc.remediation.audioIndex")}
					hint={indexesHint}
				>
					{audioIndexes.length ? (
						<SelectNative
							id={`${id}-track`}
							value={draft.audioStreamIndex}
							required={audioIndexes.length > 1}
							onChange={(event) =>
								update("audioStreamIndex", event.target.value)
							}
						>
							<option value="">
								{t(
									audioIndexes.length > 1
										? "fileQc.remediation.chooseTrack"
										: "fileQc.remediation.automaticTrack",
								)}
							</option>
							{audioIndexes.map((index) => (
								<option key={index} value={index}>
									{index}
								</option>
							))}
						</SelectNative>
					) : (
						<Input
							id={`${id}-track`}
							type="number"
							min={0}
							step={1}
							value={draft.audioStreamIndex}
							onChange={(event) =>
								update("audioStreamIndex", event.target.value)
							}
						/>
					)}
				</Field>
				<div className="grid gap-2 sm:grid-cols-3">
					{(["targetLufs", "truePeakDbtp", "targetLra"] as const).map(
						numericField,
					)}
				</div>
			</>
		);
	} else if (draft.kind === "INVERSE_TELECINE") {
		options = (
			<Field htmlFor={`${id}-order`} label={t("fileQc.remediation.order")}>
				<SelectNative
					id={`${id}-order`}
					value={draft.order}
					onChange={(event) => update("order", event.target.value)}
				>
					<option value="tff">{t("fileQc.remediation.tff")}</option>
					<option value="bff">{t("fileQc.remediation.bff")}</option>
				</SelectNative>
			</Field>
		);
	} else if (draft.kind === "PILLARBOX_SCALE_PAD") {
		options = (
			<div className="grid gap-2 sm:grid-cols-2">
				{(["width", "height"] as const).map(numericField)}
			</div>
		);
	} else if (draft.kind === "REMUX_TIMECODE") {
		options = (
			<Field
				htmlFor={`${id}-timecode`}
				label={t("fileQc.remediation.timecode")}
			>
				<Input
					id={`${id}-timecode`}
					value={draft.timecode}
					placeholder="HH:MM:SS:FF"
					maxLength={11}
					required
					onChange={(event) => update("timecode", event.target.value)}
				/>
			</Field>
		);
	} else if (draft.kind === "REMUX_AUDIO_PASSTHROUGH") {
		options = (
			<Field
				htmlFor={`${id}-tracks`}
				label={t("fileQc.remediation.tracks")}
				hint={indexesHint}
			>
				<Input
					id={`${id}-tracks`}
					value={draft.audioStreamIndexes}
					placeholder="1, 2"
					required
					onChange={(event) => update("audioStreamIndexes", event.target.value)}
				/>
			</Field>
		);
	} else if (draft.kind === "NORMALIZE_INTERMEDIATE_CODEC") {
		options = (
			<Field htmlFor={`${id}-codec`} label={t("fileQc.remediation.codec")}>
				<SelectNative
					id={`${id}-codec`}
					value={draft.codec}
					onChange={(event) => update("codec", event.target.value)}
				>
					<option value="H264_INTRA_8BIT">H.264 Intra 8-bit</option>
					<option value="H264_INTRA_10BIT">H.264 Intra 10-bit</option>
				</SelectNative>
			</Field>
		);
	}

	return (
		<form
			className="space-y-3 rounded-md border border-zinc-800 p-3"
			onSubmit={submit}
		>
			<fieldset disabled={pending} className="max-w-2xl space-y-2">
				<Field
					htmlFor={`${id}-recipe`}
					label={t("fileQc.remediation.recipeLabel")}
				>
					<SelectNative
						id={`${id}-recipe`}
						required
						value={draft.kind}
						onChange={(event) =>
							update("kind", event.target.value as Kind | "")
						}
					>
						<option value="">{t("fileQc.remediation.select")}</option>
						{kinds
							.filter((kind) =>
								localGpuAllowsRemediation(kind, localGpuEnabled),
							)
							.map((kind) => (
								<option key={kind} value={kind}>
									{t(`fileQc.remediation.recipe.${kind}`)}
								</option>
							))}
					</SelectNative>
				</Field>
				{options}
			</fieldset>
			{invalid ? (
				<p role="alert" className="text-red-300 text-sm">
					{t("fileQc.remediation.invalid")}
				</p>
			) : null}
			{error ? (
				<p role="alert" className="text-red-300 text-sm">
					{t(
						error instanceof ApiError && error.status === 409
							? "fileQc.remediation.conflict"
							: "fileQc.remediation.startFailed",
					)}
				</p>
			) : null}
			<div className="flex flex-wrap items-center gap-2">
				<Button type="submit" size="sm" disabled={pending || draft.kind === ""}>
					{t(pending ? "common.loading" : "fileQc.remediation.start")}
				</Button>
				<p className="text-xs text-zinc-400">
					{t("fileQc.remediation.outputHint")}
				</p>
			</div>
		</form>
	);
}

export function FileQcRemediationPanel({
	id,
	audioIndexes,
	allowStart,
	recommendedActions,
}: {
	id: string;
	audioIndexes: number[];
	allowStart: boolean;
	recommendedActions?: unknown;
}) {
	const { t } = useT();
	const suggested = singleAudioRecommendation.safeParse(recommendedActions);
	const canOperate = useMutationAccess("qc.files.remediation");
	const queryClient = useQueryClient();
	const endpoint = `/api/file-qc/jobs/${id}/remediations`;
	const queryKey = ["file-qc-remediations", id];
	const attempt = useRef<{ recipe: string; requestId: string } | null>(null);
	const [cancelRequested, setCancelRequested] = useState<ReadonlySet<string>>(
		() => new Set(),
	);
	const history = useQuery({
		queryKey,
		queryFn: () => apiFetch<RemediationHistory>(endpoint),
		refetchInterval: (query) =>
			query.state.data?.jobs?.some((job) => active(job.status)) ? 3000 : false,
	});
	const launch = useMutation({
		mutationFn: (recipe: RemediationRecipe) => {
			const normalized = JSON.stringify(recipe);
			if (attempt.current?.recipe !== normalized)
				attempt.current = {
					recipe: normalized,
					requestId: crypto.randomUUID(),
				};
			return apiFetch<Pick<RemediationJob, "id" | "status" | "outputQcJobId">>(
				`/api/file-qc/jobs/${id}/remediations`,
				{
					method: "POST",
					body: JSON.stringify({
						recipe,
						requestId: attempt.current.requestId,
					}),
				},
			);
		},
		onSuccess: async () => {
			attempt.current = null;
			await queryClient.invalidateQueries({ queryKey });
		},
	});
	const cancel = useMutation({
		mutationFn: (remediationId: string) =>
			apiFetch<Pick<RemediationJob, "id" | "status">>(
				`/api/file-qc/jobs/${id}/remediations/${remediationId}/cancel`,
				{ method: "POST" },
			),
		onSuccess: async (result) => {
			setCancelRequested((current) => new Set([...current, result.id]));
			await queryClient.invalidateQueries({ queryKey });
		},
	});
	const jobs = history.data?.jobs ?? [];
	return (
		<section className="space-y-2">
			<header className="flex flex-wrap items-center justify-between gap-2">
				<h2 className="font-medium text-sm text-zinc-100">
					{t("fileQc.remediation.title")}
				</h2>
				<Button
					variant="ghost"
					size="sm"
					disabled={history.isFetching}
					onClick={() => history.refetch()}
				>
					{t("fileQc.remediation.refresh")}
				</Button>
			</header>
			{canOperate && allowStart ? (
				<RemediationForm
					onSubmit={(recipe) => launch.mutate(recipe)}
					pending={launch.isPending}
					error={launch.error}
					audioIndexes={audioIndexes}
					suggestion={suggested.success ? suggested.data[0].recipe : undefined}
				/>
			) : null}
			{history.isPending ? (
				<p role="status" className="text-sm text-zinc-400">
					{t("common.loading")}
				</p>
			) : null}
			{history.isError ? (
				<p role="alert" className="text-red-300 text-sm">
					{t("fileQc.remediation.loadFailed")}
				</p>
			) : null}
			{history.isSuccess && jobs.length === 0 ? (
				<p className="text-sm text-zinc-400">{t("fileQc.remediation.empty")}</p>
			) : null}
			{jobs.length > 0 ? (
				<ul className="divide-y divide-zinc-800 rounded-md border border-zinc-800">
					{jobs.map((job) => {
						const running = active(job.status);
						const checkFailure = job.status === "ERROR" && !!job.outputQcJobId;
						// Older responses can include PASS before reconciliation commits.
						const result =
							job.status !== "FINISHED" && job.verification?.verdict === "PASS"
								? undefined
								: job.verification;
						const cancellation = running && cancelRequested.has(job.id);
						const code =
							job.error &&
							/^(?:REMEDIATION|FILE_QC)_[A-Z0-9_]{1,80}$/u.test(job.error)
								? job.error
								: null;
						return (
							<li key={job.id} className="space-y-2 p-3">
								<div className="flex flex-wrap items-start justify-between gap-2">
									<div className="min-w-0 space-y-1">
										<div
											className="flex flex-wrap items-center gap-2"
											aria-live="polite"
										>
											<Badge
												tone={
													job.status === "ERROR"
														? "error"
														: job.status === "FINISHED"
															? "ok"
															: "neutral"
												}
											>
												{checkFailure
													? t(
															result
																? "fileQc.workflow.notPassed"
																: "fileQc.workflow.unconfirmed",
														)
													: t(`fileQc.remediation.status.${job.status}`)}
											</Badge>
											{cancellation ? (
												<Badge tone="warn">{t("fileQc.cancelPending")}</Badge>
											) : null}
											<span className="text-xs text-zinc-400">
												{formatDateTime(job.finishedAt ?? job.createdAt)}
											</span>
										</div>
										<p className="wrap-anywhere text-sm text-zinc-200">
											{job.dstKey}
										</p>
									</div>
									{canOperate && running && !cancellation ? (
										<Button
											variant="destructive"
											size="sm"
											disabled={cancel.isPending}
											onClick={() => cancel.mutate(job.id)}
										>
											{t("fileQc.remediation.cancel")}
										</Button>
									) : null}
								</div>
								{result ? (
									<p className="flex flex-wrap gap-x-3 text-sm text-zinc-200 tabular-nums">
										<span>{t("fileQc.workflow.generated")}</span>
										{result.loudness.map(({ stream, centiLufs }) => (
											<span key={stream}>
												{t("fileQc.workflow.audio", { stream })} ·{" "}
												{(centiLufs / 100).toFixed(2)} LUFS
											</span>
										))}
										<span>
											{t("fileQc.workflow.rechecked", {
												verdict: t(`fileQc.verdict.${result.verdict}`),
												count: result.findings,
											})}
										</span>
									</p>
								) : null}
								{job.outputQcJobId ? (
									<Link
										href={`/qc/files/${job.outputQcJobId}`}
										className="text-emerald-300 text-sm hover:underline"
									>
										{t("fileQc.remediation.verification")}
									</Link>
								) : null}
								{job.status === "ERROR" && !checkFailure ? (
									<p className="text-red-300 text-xs">
										{t("fileQc.remediation.failed")}{" "}
										{code ? <code>{code}</code> : null}
									</p>
								) : null}
								{cancel.isError && cancel.variables === job.id ? (
									<p role="alert" className="text-red-300 text-xs">
										{t("fileQc.remediation.cancelFailed")}
									</p>
								) : null}
							</li>
						);
					})}
				</ul>
			) : null}
		</section>
	);
}
