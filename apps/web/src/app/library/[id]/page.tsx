import { vodClipEnabled } from "@bitovp/core";
import { localizedTitle } from "@/lib/i18n/metadata";
import { readLibrarySceneSelection } from "@/lib/library-scenes";
import { getServerContext } from "@/lib/server/context";
import { isClipEditingAvailable } from "@/lib/server/library-editing-feature";
import { readPlayerClientConfig } from "@/lib/server/player-config";
import { readClipMethod } from "@/lib/server/vod-clipping";
import { ContentDetailClient } from "./content-detail";
export const generateMetadata = localizedTitle("library.title");
export default async function ContentDetailPage({
	params,
	searchParams,
}: {
	params: Promise<{ id: string }>;
	searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
	const { id } = await params;
	const providerEnabled = vodClipEnabled(process.env);
	const usesVodClipping =
		providerEnabled &&
		(await readClipMethod((await getServerContext()).prisma)).method ===
			"BITMOVIN";
	return (
		<ContentDetailClient
			id={id}
			vodClippingEnabled={providerEnabled}
			usesVodClipping={usesVodClipping}
			player={await readPlayerClientConfig()}
			initialScene={readLibrarySceneSelection(await searchParams)}
			clipEditingAvailable={await isClipEditingAvailable()}
		/>
	);
}
