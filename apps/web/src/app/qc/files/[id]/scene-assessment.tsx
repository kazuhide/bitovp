"use client";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { InfoHint } from "@/components/ui/info-hint";
import { apiFetch } from "@/lib/api";
import { useMutationAccess } from "@/lib/auth/use-role-access";
import { assessmentSchema, ruleSchema } from "@/lib/file-qc-assessment";
import { useT } from "@/lib/i18n/context";
import type { FileQcFindingItem } from "../file-qc-shared";

export function SceneAssessment({
	item,
	id,
	org,
}: {
	item: FileQcFindingItem;
	id: string;
	org: string;
}) {
	const ja = useT().locale === "ja";
	const authorized = useMutationAccess("qc.files.assess");
	const findingId = item.id;
	const request = useQuery({
		queryKey: ["qc-scene", org, id, findingId, item.reviewedAt],
		enabled: false,
		gcTime: 0,
		retry: false,
		queryFn: async ({ signal }) => {
			const data = assessmentSchema.parse(
				await apiFetch(
					`/api/file-qc/jobs/${id}/findings/${findingId}/assessment`,
					{
						method: "POST",
						body: JSON.stringify({ organizationId: org }),
						signal,
					},
				),
			);
			if (
				data.jobId !== id ||
				data.findingId !== findingId ||
				data.organizationId !== org
			)
				throw new Error("Scene changed");
			return data;
		},
	});
	if (
		item.ignoredByRegion ||
		!ruleSchema.safeParse(item.ruleId).success ||
		item.startSec == null ||
		item.endSec == null ||
		item.category === "ARTIFACT_SPEC"
	)
		return null;
	const name = ja ? "過去の判断とAIの見解" : "History and AI review";
	const data = request.data;
	const history = data?.previous;
	const advice = data?.advice;
	return authorized ? (
		<section
			aria-label={name}
			className="flex flex-wrap items-center gap-2 px-3 py-1.5 text-xs text-zinc-300"
		>
			<Button
				type="button"
				size="sm"
				variant="secondary"
				disabled={request.isFetching}
				onClick={() => void request.refetch()}
			>
				{request.isFetching ? (ja ? "確認中…" : "Checking…") : name}
			</Button>
			<InfoHint
				labelFor={name}
				text={
					ja
						? "同じファイル、検査条件、区間での過去の判断を集計します。ローカルAIは測定値をもとに確認箇所を提案します。判定は変わりません。"
						: "Shows prior decisions for this exact file, profile and interval. The local model uses measurements to recommend what to inspect. The verdict stays unchanged."
				}
			/>
			<span aria-live="polite">
				{request.isFetching ? null : request.isError ? (
					ja ? (
						"取得できませんでした。もう一度お試しください。"
					) : (
						"Review unavailable. Try again."
					)
				) : data && history ? (
					<span className="flex flex-wrap gap-x-3 gap-y-1">
						<span>
							{ja ? "過去の判断" : "Previous decisions"}
							{history.partial ? (ja ? "（直近20件）" : " (latest 20)") : ""}　
							{ja ? "演出" : "Intentional"} {history.intentional} /{" "}
							{ja ? "誤検出" : "False positives"} {history.mistaken} /{" "}
							{ja ? "その他" : "Other"} {history.other}
						</span>
						<span className="text-sky-200">
							{advice ? (
								<>
									{ja ? "AIの見解" : "AI review"}　
									{advice.opinion === "RISK"
										? ja
											? "信号が途切れた可能性"
											: "Possible dropout"
										: advice.opinion === "TRANSITION"
											? ja
												? "演出の可能性"
												: "Possible transition"
											: ja
												? "判別できません"
												: "Inconclusive"}{" "}
									·{" "}
									{advice.focus === "PICTURE"
										? ja
											? "映像を確認"
											: "Check picture"
										: advice.focus === "SOUND"
											? ja
												? "音声を確認"
												: "Check audio"
											: ja
												? "映像と音声を確認"
												: "Check picture and audio"}
								</>
							) : ja ? (
								"ローカルAIから回答を取得できませんでした"
							) : (
								"Local AI unavailable"
							)}
						</span>
					</span>
				) : null}
			</span>
		</section>
	) : null;
}
