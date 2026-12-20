import { useT } from "@/lib/i18n/context";
import { BunnyCredit } from "../demo/still-credit";
import { SITE_BASE } from "../site-config";

// Even when a future fixture includes a preview URL, Pages never opens media.
function SampleStill() {
	const { locale } = useT();
	return (
		<figure>
			<img
				className="aspect-video max-h-80 w-full object-contain"
				width={960}
				height={540}
				src={`${SITE_BASE}demo-stills/bunny-1-1080.jpg`}
				alt={locale === "ja" ? "参考静止画" : "Sample still"}
			/>
			<figcaption className="text-xs text-zinc-400">
				<BunnyCredit />
			</figcaption>
		</figure>
	);
}

export {
	SampleStill as BandingIntervalPlayer,
	SampleStill as PairedVideo,
	SampleStill as ReviewVideoComparison,
};
