"use client";

import { isPublicationStagingKey, pinFileQcRangeSource } from "@bitovp/core";
import { type InfiniteData, useQueryClient } from "@tanstack/react-query";
import { Download } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { z } from "zod";
import { useDocumentOrganization } from "@/components/providers";
import { Button } from "@/components/ui/button";
import { InfoHint } from "@/components/ui/info-hint";
import type { SessionDto } from "@/lib/auth/dto";
import { useMutationAccess } from "@/lib/auth/use-role-access";
import { SESSION_QUERY_KEY, useSession } from "@/lib/auth/use-session";
import { formatBytes } from "@/lib/format";
import { useT } from "@/lib/i18n/context";
import { ORGANIZATION_CHANGE_KEY } from "@/lib/tenant-fetch";
import type { FileQcDetail } from "../file-qc-shared";
import { fileProof, matchReport } from "./pair-review-data";
import {
	blobLimit,
	DownloadError,
	deliveryLimit,
	downloadVerified,
	savePicker,
	type TransferStage,
} from "./qc-download-transfer";

const labels = {
	ja: {
		action: "納品ファイルを取得",
		help: "保存前に、入力と出力の QC 結果、ファイルのバージョン、サイズ、SHA-256 を確認します。取得中はこのタブを開いたままにしてください。",
		requirements:
			"バージョン管理された S3 上の MP4（H.264／AAC）が対象です。入力 QC を紐づけて「入出力の全編を検査」で出力 QC を実行し、警告を確認してください。",
		limit: "4 GiB を超えるファイルは取得できません。",
		browser:
			"このブラウザーの上限は 128 MiB です。4 GiB までは Chrome など保存先を指定できるブラウザーで取得できます。",
		cancel: "中止",
		progress: "取得中",
		confirming: "保存前に QC 結果を再確認中",
		saving: "保存中",
		held: "取得を保留しました。入力と出力の QC 結果を更新してください。",
		changed: "ファイルのバージョンが変わりました。再度 QC を実行してください。",
		denied: "取得する権限がありません。アカウントと組織を確認してください。",
		exists: "既存のファイルは上書きできません。別の名前で保存してください。",
		invalid: "ファイルの整合性を確認できなかったため、保存を中止しました。",
		failed: "取得できませんでした。接続と保存先を確認してください。",
		canceled: "取得を中止しました。",
		saved: "検証したファイルをこの端末に保存しました。",
		requested:
			"検証済みです。ブラウザーのダウンロード履歴で保存を確認してください。",
	},
	en: {
		action: "Download delivery file",
		help: "Checks both QC reports, the file version, size and SHA-256 before saving. Keep this tab open during the transfer.",
		requirements:
			"Use a versioned H.264/AAC MP4 on S3. Link the input report, run full signal checks on both files and review any warnings.",
		limit: "Files over 4 GiB cannot be downloaded.",
		browser:
			"This browser supports up to 128 MiB. For files up to 4 GiB, use a browser with direct file saving, such as Chrome.",
		cancel: "Cancel",
		progress: "Downloading",
		confirming: "Rechecking QC before saving",
		saving: "Saving",
		held: "Download on hold. Refresh the input and output QC reports.",
		changed: "File version changed. Run QC again.",
		denied: "Download denied. Check your account and organization.",
		exists: "Choose a new name to avoid overwriting an existing file.",
		invalid: "Could not verify the file. Saving stopped.",
		failed: "Could not download. Check the connection and save location.",
		canceled: "Download canceled.",
		saved: "Verified file saved on this device.",
		requested:
			"File verified. Check your browser’s downloads to confirm it was saved.",
	},
};
const output = z.object({
	profileSnapshot: z.object({
		rules: z.object({ standardProfile: z.literal("FULL_SIGNAL_REVIEW") }),
	}),
	structuralProbe: z.object({
		container: z.object({
			formats: z.array(z.string()).refine((v) => v.includes("mp4")),
			mediaInfoFormat: z.literal("MPEG-4"),
			formatProfile: z
				.enum([
					"Base Media",
					"Base Media / Version 1",
					"Base Media / Version 2",
					"JVT",
				])
				.nullable(),
		}),
		video: z
			.array(
				z.object({
					codec: z.literal("h264"),
					attachedPicture: z.literal(false),
				}),
			)
			.length(1),
		audio: z.array(z.object({ codec: z.literal("aac") })).min(1),
	}),
});

function actor(session: SessionDto | undefined, org: string) {
	return session?.mode === "users" &&
		session.authenticated &&
		session.configured &&
		!session.mustChangePassword &&
		session.isImpersonating === false &&
		session.organizationId === org &&
		session.actorUserId &&
		session.actorUserId === session.effectiveUserId
		? JSON.stringify([session.actorUserId, session.role])
		: null;
}

function eligible(job: FileQcDetail, organizationId: string) {
	const proof = fileProof(job);
	const inputId = job.referenceQcJobId;
	const identity =
		job.sourceIdentity && !job.sourceIdentity.generation
			? pinFileQcRangeSource(job.sourceIdentity)
			: null;
	if (
		!proof ||
		!identity?.versionId ||
		!identity.etag ||
		identity.size !== proof.size ||
		job.stageGate !== "PASSED" ||
		job.cancelRequestedAt ||
		!job.finishedAt ||
		(job.verdict !== "PASS" && job.verdict !== "PASS_WITH_WARNINGS") ||
		!inputId ||
		!z.uuid().safeParse(inputId).success ||
		inputId === job.id ||
		!matchReport(job, organizationId, job.id, "OUTPUT") ||
		!job.objectKey ||
		!/\.mp4$/iu.test(job.objectKey) ||
		!output.safeParse(job).success
	)
		return null;
	return { organizationId, inputId, ...proof };
}

type Props = { job: FileQcDetail; organizationId: string; pending: boolean };
export function QcDownload({ job, organizationId, pending }: Props) {
	const access = useMutationAccess("qc.files.download");
	const session = useSession();
	const organization = useDocumentOrganization();
	const owner = session.isSuccess && actor(session.data, organizationId);
	if (
		!owner ||
		(organization && organization !== organizationId) ||
		job.direction !== "OUTPUT" ||
		job.status !== "FINISHED" ||
		job.encodingJobId !== null ||
		job.fullRemediationScan ||
		(job.objectKey && isPublicationStagingKey(job.objectKey))
	)
		return null;

	const target = pending ? null : eligible(job, organizationId);
	const scope = JSON.stringify([
		owner,
		job.id,
		target,
		job.finishedAt,
		job.verdict,
		job.sourceIdentity,
		job.provenance,
	]);
	return access ? (
		<DownloadButton key={scope} owner={owner} job={job} target={target} />
	) : null;
}

type Result = DownloadError["code"] | "saved" | "requested" | "canceled";
function DownloadButton({
	owner,
	job,
	target,
}: {
	owner: string;
	job: FileQcDetail;
	target: ReturnType<typeof eligible>;
}) {
	const m = labels[useT().locale];
	const query = useQueryClient();
	const active = useRef<AbortController | null>(null);
	const [stage, progress] = useState<TransferStage | null>(null);
	const [result, setResult] = useState<Result | null>(null);
	const blocked = !target
		? "requirements"
		: target.size > deliveryLimit
			? "limit"
			: target.size > blobLimit && !savePicker()
				? "browser"
				: null;
	useLayoutEffect(
		() => () => {
			active.current?.abort();
			active.current = null;
		},
		[],
	);
	async function start() {
		if (!target || blocked || active.current) return;
		const { organizationId } = target;
		const controller = new AbortController();
		const { signal } = controller;
		active.current = controller;
		const url = window.location.href;
		const stop = () => controller.abort();
		const hide = () => {
			if (document.hidden) stop();
		};
		const change = (event: StorageEvent) => {
			if (event.key === ORGANIZATION_CHANGE_KEY) stop();
		};
		// A query cache update may precede React's next commit. Check the same
		// authenticated session and report again at both POSTs and before save.
		function check() {
			const session = query.getQueryState<SessionDto>(SESSION_QUERY_KEY);
			const detail = query.getQueryState<InfiniteData<FileQcDetail>>([
				"file-qc-detail",
				job.id,
			]);
			if (
				active.current !== controller ||
				document.hidden ||
				location.href !== url ||
				session?.status !== "success" ||
				actor(session.data, organizationId) !== owner ||
				(detail &&
					(detail.status !== "success" ||
						detail.fetchStatus !== "idle" ||
						detail.data?.pages[0] !== job))
			)
				stop();
			signal.throwIfAborted();
		}
		document.addEventListener("visibilitychange", hide);
		window.addEventListener("pagehide", stop);
		window.addEventListener("popstate", stop);
		window.addEventListener("storage", change);
		setResult(null);
		progress(0);
		try {
			const outcome = await downloadVerified({
				name: `bitovp-${job.id}.mp4`,
				size: target.size,
				expected: target.sha256,
				signal,
				check,
				progress(value) {
					if (!signal.aborted) progress(value);
				},
				post(request) {
					check();
					return fetch(`/api/file-qc/jobs/${job.id}/delivery`, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							"x-bitovp-expected-org": target.organizationId,
						},
						mode: "same-origin",
						credentials: "same-origin",
						redirect: "error",
						cache: "no-store",
						signal,
						body: JSON.stringify({ ...target, ...request }),
					});
				},
			});
			if (active.current === controller) setResult(outcome);
		} catch (error) {
			if (active.current === controller)
				setResult(
					signal.aborted ||
						(error instanceof DOMException && error.name === "AbortError")
						? "canceled"
						: error instanceof DownloadError
							? error.code
							: "failed",
				);
		} finally {
			document.removeEventListener("visibilitychange", hide);
			window.removeEventListener("pagehide", stop);
			window.removeEventListener("popstate", stop);
			window.removeEventListener("storage", change);
			if (active.current === controller) {
				active.current = null;
				progress(null);
			}
		}
	}
	const success = result === "saved" || result === "requested";
	return (
		<div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
			{stage === null ? (
				<>
					<Button size="sm" disabled={!!blocked} onClick={start}>
						<Download size={14} aria-hidden />
						{m.action}
					</Button>
					<InfoHint labelFor={m.action} text={blocked ? m[blocked] : m.help} />
				</>
			) : (
				<>
					{typeof stage === "number" ? (
						<>
							<progress
								className="h-2 w-24 accent-emerald-500"
								aria-label={m.progress}
								max={100}
								value={stage}
							/>
							<span className="text-xs text-zinc-300 tabular-nums">
								{stage}% · {formatBytes(target?.size ?? 0)}
							</span>
						</>
					) : (
						<span role="status" className="text-xs text-zinc-300">
							{m[stage]}
						</span>
					)}
					{stage !== "saving" ? (
						<Button
							variant="secondary"
							size="sm"
							onClick={() => active.current?.abort()}
						>
							{m.cancel}
						</Button>
					) : null}
				</>
			)}
			{result ? (
				<span
					role={success || result === "canceled" ? "status" : "alert"}
					className={success ? "text-emerald-300" : "text-amber-200"}
				>
					{m[result]}
				</span>
			) : null}
		</div>
	);
}
