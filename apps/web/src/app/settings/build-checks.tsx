"use client";
import { useState } from "react";
import { z } from "zod";
import { useT } from "@/lib/i18n/context";

const workflows = [
	{ file: "ci.yml", name: "CI" },
	{ file: "installed-gui.yml", name: "Installed GUI" },
	{ file: "ffmpeg-source-build.yml", name: "FFmpeg from source" },
] as const;
const run = z.object({
	id: z.number().int().positive(),
	head_sha: z.string().regex(/^[0-9a-f]{40}$/),
	head_branch: z.literal("main"),
	status: z.string(),
	conclusion: z.string().nullable(),
	updated_at: z.iso.datetime(),
});
const repository = "kazuhide/bitovp";
type Run = z.infer<typeof run>;
type CheckResult = Run | "empty" | null;

async function readRun(file: string, commit: string): Promise<CheckResult> {
	try {
		const params = new URLSearchParams({ branch: "main", per_page: "1" });
		if (file !== "ffmpeg-source-build.yml") params.set("head_sha", commit);
		const response = await fetch(
			`https://api.github.com/repos/${repository}/actions/workflows/${file}/runs?${params}`,
			{
				credentials: "omit",
				redirect: "error",
				cache: "no-store",
				referrerPolicy: "no-referrer",
				signal: AbortSignal.timeout(8000),
			},
		);
		if (!response.ok) return null;
		const runs: unknown = (await response.json()).workflow_runs;
		if (!Array.isArray(runs)) return null;
		if (runs.length === 0) return "empty";
		const result = run.safeParse(runs[0]);
		if (
			!result.success ||
			(file !== "ffmpeg-source-build.yml" && result.data.head_sha !== commit)
		)
			return null;
		return result.data;
	} catch {
		return null;
	}
}

/** Public upstream runs are fetched only on request. A weekly rebuild can
 * refer to a different commit and is never a health signal for this server. */
export function BuildChecks({ commit }: { commit: string }) {
	const { locale } = useT();
	const ja = locale === "ja";
	const [checks, setChecks] = useState<CheckResult[]>();
	const [loading, setLoading] = useState(false);
	async function check() {
		setLoading(true);
		setChecks(undefined);
		setChecks(await Promise.all(workflows.map((w) => readRun(w.file, commit))));
		setLoading(false);
	}
	return (
		<div className="mt-2 space-y-1">
			<button
				type="button"
				className="text-emerald-400 underline underline-offset-2"
				disabled={loading}
				onClick={() => void check()}
			>
				{ja
					? "公開 GitHub で稼働コミットの CI と直近の FFmpeg ビルドを確認"
					: "Check this commit’s CI and latest FFmpeg build on public GitHub"}
			</button>
			<div aria-live="polite">
				{loading && (ja ? "確認中…" : "Checking…")}
				{checks && (
					<ul>
						{workflows.map((w, i) => {
							const result = checks[i];
							const record = result === "empty" ? null : result;
							const label =
								result === "empty"
									? ja
										? "履歴なし"
										: "No runs"
									: record?.status === "completed"
										? record.conclusion
										: record?.status;
							return (
								<li className="flex flex-wrap gap-x-2" key={w.file}>
									<span>{w.name}</span>
									<a
										className="underline"
										rel="noreferrer"
										target="_blank"
										href={`https://github.com/${repository}/actions/${record ? `runs/${record.id}` : `workflows/${w.file}`}`}
									>
										{label === "success"
											? ja
												? "成功"
												: "Passed"
											: label === "failure"
												? ja
													? "失敗"
													: "Failed"
												: (label ?? (ja ? "取得不可" : "Unverified"))}
									</a>
									{record && (
										<span className="text-zinc-400">
											{record.head_sha.slice(0, 9)} ·{" "}
											{record.updated_at.replace("T", " ").replace("Z", " UTC")}
											{record.head_sha !== commit &&
												(ja ? "（別コミット）" : " (different commit)")}
										</span>
									)}
								</li>
							);
						})}
					</ul>
				)}
			</div>
		</div>
	);
}
