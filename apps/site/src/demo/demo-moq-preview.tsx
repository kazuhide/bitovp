import { useState } from "react";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n/context";
import Link from "../shims/link";
import { IllustratedScene } from "./illustrated-scene";

// Pages never obtains a player licence, a relay address or a subscription.
// Both the embedded preview and the run page use these local drawings.
export function MoqPlayerPreview({
	channelId,
	runId,
	active,
	standalone = false,
}: {
	channelId: string;
	runId: string;
	active: boolean;
	standalone?: boolean;
}) {
	const { locale } = useT();
	const ja = locale === "ja";
	const [shot, show] = useState(0);
	return (
		<figure className="max-w-2xl space-y-2">
			<div className="aspect-video overflow-hidden rounded-md bg-zinc-900">
				<IllustratedScene sample="harbor" shot={shot} />
			</div>
			<figcaption className="flex flex-wrap items-center gap-3 text-sm text-zinc-300">
				<span>
					{ja
						? "表示例です。映像の受信は行いません。"
						: "Illustration only. The demo does not receive video."}
				</span>
				<Button
					size="sm"
					variant="secondary"
					onClick={() => show((s) => (s + 1) % 6)}
				>
					{ja ? "次の場面" : "Next scene"}
				</Button>
				{!standalone && active ? (
					<Link
						className="text-emerald-400 underline"
						href={`/live/${channelId}/runs/${runId}/moq`}
					>
						{ja ? "プレビューを開く" : "Open preview"}
					</Link>
				) : null}
			</figcaption>
		</figure>
	);
}
