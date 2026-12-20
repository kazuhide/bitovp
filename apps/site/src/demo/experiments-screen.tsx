import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { ExperimentsClient } from "@/app/encoding-experiments/experiments-client";
import { useLocalGpuEnabled } from "@/lib/feature-flags/context";
import { useT } from "@/lib/i18n/context";
import { demoCapabilities } from "./experiment-fixtures";

export default function ExperimentsScreen() {
	const { locale } = useT();
	const enabled = useLocalGpuEnabled();
	const client = useQueryClient();
	// Preserve the trial draft when changing modes instead of waiting for
	// the application's normal 15-second worker heartbeat.
	useEffect(() => {
		client.setQueryData(
			["encoding-experiments", "capabilities"],
			demoCapabilities(enabled),
		);
	}, [enabled, client]);
	return (
		<div className="mx-auto max-w-screen-xl space-y-4">
			<p className="text-sm text-zinc-300">
				{locale === "ja"
					? "数値と選択結果はデモ用です。同じ素材と区間でコーデックや目標ビットレートを変えて比較できます。"
					: "Scores and selections are simulated. Compare codecs or target bitrates over the same source and time window."}
			</p>
			<ExperimentsClient />
		</div>
	);
}
