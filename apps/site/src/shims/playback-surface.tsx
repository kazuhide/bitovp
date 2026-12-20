import { useT } from "@/lib/i18n/context";
import { BunnyCredit } from "../demo/still-credit";
import { SITE_BASE } from "../site-config";

function still(time: number, height: number) {
	const scene = time < 3 ? 1 : time < 6 ? 3 : 5;
	return `${SITE_BASE}demo-stills/bunny-${scene}-${height}.jpg`;
}

// Ignore all recording and catalog URLs. Even off-screen thumbnails in Pages
// resolve to bundled stills without starting a player or decoding any media.
export async function requestThumbnail(
	{ time }: { time: number },
	signal: AbortSignal,
) {
	return signal.aborted ? null : still(time, 360);
}
export const requestAisaThumbnail = requestThumbnail;

export function AisaMomentPreview({
	moment,
}: {
	moment: { anchorInSeconds: number };
}) {
	return <SampleStill time={moment.anchorInSeconds} />;
}

export function PlaybackSurface() {
	return <SampleStill time={3} />;
}

function SampleStill({ time }: { time: number }) {
	const { locale } = useT();
	return (
		<figure className="space-y-2 text-xs text-zinc-400">
			<img
				src={still(time, 1080)}
				alt="Big Buck Bunny"
				width={960}
				height={540}
				className="aspect-video max-h-80 w-full object-contain"
			/>
			<figcaption>
				<p>
					{locale === "ja" ? "デモ用の参考静止画" : "Sample still for the demo"}
				</p>
				<BunnyCredit />
			</figcaption>
		</figure>
	);
}
