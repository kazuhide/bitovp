"use client";
import { useQuery } from "@tanstack/react-query";
import type { OutputAccessResult } from "@/app/api/encoding-jobs/[id]/output-access/route";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/lib/api";
import { useT } from "@/lib/i18n/context";

export function OutputAccess({ id }: { id: string }) {
	const { locale } = useT();
	const ja = locale === "ja";
	const checks = useQuery({
		queryKey: ["job-output-access", id],
		queryFn: ({ signal }) =>
			apiFetch<OutputAccessResult>(`/api/encoding-jobs/${id}/output-access`, {
				signal,
			}),
		retry: false,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
		gcTime: 0,
	});
	return (
		<section className="mt-4 space-y-1 rounded-md border border-zinc-700 px-3 py-2 text-sm">
			<div className="flex flex-wrap items-baseline justify-between gap-2">
				<h2 className="font-medium">
					{ja ? "保存先のファイル ACL" : "Stored file ACLs"}
				</h2>
				<Button
					type="button"
					variant="secondary"
					disabled={checks.isFetching}
					onClick={() => void checks.refetch()}
				>
					{ja ? "再確認" : "Check again"}
				</Button>
			</div>
			<div role="status">
				{checks.isFetching ? (
					ja ? (
						"確認中…"
					) : (
						"Checking…"
					)
				) : checks.isError || !checks.data ? (
					ja ? (
						"ACL を読み取れませんでした。接続先と読み取り権限を確認してください。"
					) : (
						"Unverified. Check the connection and permission to read object ACLs."
					)
				) : (
					<>
						{checks.data.outputs.map((row) => (
							<div
								key={row.key}
								className="flex flex-wrap gap-x-3 tabular-nums"
							>
								<strong className="break-all">
									{row.kind} / {row.key}
								</strong>
								{row.publicRead > 0 && (
									<span className="font-semibold text-red-300">
										{ja ? "全ユーザーの読取許可" : "Public read grant"}{" "}
										{row.publicRead}
									</span>
								)}
								{row.other > 0 && (
									<span className="text-amber-300">
										{ja ? "その他の許可" : "Other grants"} {row.other}
									</span>
								)}
								{row.ownerOnly > 0 && (
									<span>
										{ja ? "所有者のみ" : "Owner only"} {row.ownerOnly}
									</span>
								)}
								{row.unknown > 0 && (
									<span className="text-amber-300">
										{ja ? "判定できず" : "Unverified"} {row.unknown}
									</span>
								)}
								{!row.files && (
									<span>
										{ja
											? "対象ファイルなし"
											: "No fixed file names · unverified"}
									</span>
								)}
							</div>
						))}
						<p className="mt-1 text-xs text-zinc-400">
							{new Date(checks.data.checkedAt).toLocaleString(locale)} ·{" "}
							{ja
								? "固定名の映像・音声・マニフェスト等の現行 ACL（最大24件）。動的セグメント、バケットポリシー、外部からの閲覧可否は対象外です。"
								: "Current ACLs on up to 24 fixed media or manifest files. Excludes dynamic segments, bucket policies and external reachability."}
						</p>
					</>
				)}
			</div>
		</section>
	);
}
