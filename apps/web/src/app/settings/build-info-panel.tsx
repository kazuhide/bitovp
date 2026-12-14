"use client";

import { InfoHint } from "@/components/ui/info-hint";
import { useT } from "@/lib/i18n/context";
import type { WebBuildInfo } from "@/lib/server/build-info";
import { BuildChecks } from "./build-checks";

export function BuildInfoPanel({
	version,
	commit,
	previousCommit,
	deployedAt,
}: WebBuildInfo) {
	const { t, locale } = useT();
	const ja = locale === "ja";
	return (
		<section className="mb-5 border-zinc-700 border-b pb-4 text-sm">
			<div className="flex items-center gap-2">
				<h2 className="font-semibold text-zinc-100">
					{t("settingsBuild.title")}
				</h2>
				<InfoHint
					labelFor={t("settingsBuild.title")}
					text={t("settingsBuild.scope")}
				/>
			</div>
			<dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
				<dt className="text-zinc-500">{t("settingsBuild.version")}</dt>
				<dd className="text-zinc-300">{version}</dd>
				{commit ? (
					<>
						<dt className="text-zinc-500">{t("settingsBuild.commit")}</dt>
						<dd className="min-w-0 break-all font-mono text-zinc-300">
							{commit}
						</dd>
					</>
				) : null}
				{commit && (
					<>
						<dt className="text-zinc-500">
							{ja ? "配備開始" : "Deployment started"}
						</dt>
						<dd>
							{deployedAt ? (
								<time dateTime={deployedAt}>
									{deployedAt.replace("T", " ").replace(".000Z", " UTC")}
								</time>
							) : ja ? (
								"記録なし"
							) : (
								"Not recorded"
							)}
						</dd>
						<dt className="text-zinc-500">{ja ? "変更内容" : "Changes"}</dt>
						<dd>
							<a
								className="underline underline-offset-2"
								href={
									previousCommit
										? `https://github.com/kazuhide/bitovp/compare/${previousCommit}...${commit}`
										: `https://github.com/kazuhide/bitovp/commit/${commit}`
								}
								target="_blank"
								rel="noreferrer"
							>
								{previousCommit
									? ja
										? "前回配備からの差分"
										: "Compare to previous deployment"
									: ja
										? "このコミットの変更"
										: "View commit changes"}
							</a>
						</dd>
					</>
				)}
			</dl>
			{commit && <BuildChecks key={commit} commit={commit} />}
		</section>
	);
}
