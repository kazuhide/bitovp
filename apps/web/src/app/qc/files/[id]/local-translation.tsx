"use client";

import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { InfoHint } from "@/components/ui/info-hint";
import { ApiError, apiFetch } from "@/lib/api";
import { useMutationAccess } from "@/lib/auth/use-role-access";
import {
	type QcTranslationBatch,
	qcTranslationBatches,
	readQcTranslations,
} from "@/lib/file-qc-translation";
import { useT } from "@/lib/i18n/context";
import { requestTranslationWindow } from "./translation-window";

type Props = {
	children?: ReactNode;
	jobId: string;
	segments: readonly { number: number; text: string }[];
	targetLanguage: string;
	onResult: (result: {
		translations: { number: number; translation: string }[];
		model: string;
	}) => void;
};
const responseSchema = z.strictObject({
	model: z.string().min(1).max(200),
	translations: z.unknown(),
});

export function LocalTranslationButton({
	children,
	jobId,
	segments,
	targetLanguage,
	onResult,
}: Props) {
	const canTranslate = useMutationAccess("qc.files.translate");
	const { locale } = useT();
	const ja = locale === "ja";
	const [isWaiting, wait] = useState(false);
	const inFlight = useRef<AbortController | null>(null);
	const [progress, setProgress] = useState<number | null>(null);
	const [error, fail] = useState("");
	const label = ja
		? "サーバー内で発話を翻訳"
		: "Translate speech on the server";
	const source = useMemo(
		() =>
			JSON.stringify([
				jobId,
				targetLanguage,
				segments.map(({ number, text }) => [number, text]),
			]),
		[jobId, targetLanguage, segments],
	);
	useEffect(() => {
		if (source && canTranslate) {
			setProgress(null);
			fail("");
		}
		return () => {
			inFlight.current?.abort();
			inFlight.current = null;
		};
	}, [source, canTranslate]);
	async function translate() {
		if (!canTranslate || inFlight.current || !z.uuid().safeParse(jobId).success)
			return;
		const controller = new AbortController();
		inFlight.current = controller;
		wait(false);
		setProgress(0);
		fail("");
		try {
			const batches = qcTranslationBatches(segments, targetLanguage);
			const translations: { number: number; translation: string }[] = [];
			let model: string | undefined;
			function appendBatch(batch: QcTranslationBatch, response: unknown) {
				const data = responseSchema.parse(response);
				if (model !== undefined && data.model !== model)
					throw new Error("Translator changed");
				const verified = readQcTranslations(
					{ translations: data.translations },
					batch.segments,
				);
				model = data.model;
				translations.push(...verified);
			}
			for (const batch of batches) {
				controller.signal.throwIfAborted();
				appendBatch(
					batch,
					await requestTranslationWindow(
						() =>
							apiFetch<unknown>(
								`/api/file-qc/jobs/${jobId}/speech-translation`,
								{
									method: "POST",
									body: JSON.stringify(batch),
									signal: controller.signal,
									cache: "no-store",
								},
							),
						controller.signal,
						wait,
					),
				);
				if (!controller.signal.aborted) setProgress(translations.length);
			}
			if (model && !controller.signal.aborted)
				onResult({ translations, model });
		} catch (e) {
			if (!controller.signal.aborted)
				fail(
					e instanceof ApiError && e.status === 429
						? ja
							? "リクエストが集中しています。少し待ってから再度お試しください。"
							: "Too many requests. Try again shortly."
						: ja
							? "全区間の翻訳を確認できませんでした。発話の長さと言語、サーバーの翻訳設定を確認してください。"
							: "Could not verify every translation. Check the speech length, language and server configuration.",
				);
		} finally {
			if (inFlight.current === controller) {
				inFlight.current = null;
				setProgress(null);
			}
		}
	}
	return canTranslate ? (
		<>
			{children}
			<div className="flex flex-wrap items-center gap-2 text-xs">
				{progress === null ? (
					<Button
						variant="secondary"
						size="sm"
						type="button"
						onClick={translate}
						disabled={!segments.length}
					>
						{label}
					</Button>
				) : (
					<>
						<span role="status" className="tabular-nums">
							{progress} / {segments.length}
							{isWaiting
								? ja
									? " · 翻訳の再開待ち"
									: " · Waiting to resume"
								: ""}
						</span>
						<Button
							type="button"
							size="sm"
							variant="ghost"
							onClick={() => inFlight.current?.abort()}
						>
							{ja ? "中止" : "Cancel"}
						</Button>
					</>
				)}
				<InfoHint
					labelFor={label}
					text={
						ja
							? "発話の文字起こしと言語を bitovp に送り、サーバー内のモデルで翻訳します。映像・音声は送りません。訳文は照合の参考に使います。"
							: "Only the transcript and language go to bitovp for translation by a local server model. Media stays here. Review the translation before relying on it."
					}
				/>
				{error && (
					<span role="alert" className="text-amber-300">
						{error}
					</span>
				)}
			</div>
		</>
	) : null;
}
