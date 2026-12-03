import { vodClipEnabled } from "@bitovp/core";
import { localizedTitle } from "@/lib/i18n/metadata";
import { getServerContext } from "@/lib/server/context";
import { isClipEditingAvailable } from "@/lib/server/library-editing-feature";
import { readClipMethod } from "@/lib/server/vod-clipping";
import { VodClipWorkspace } from "../../vod-clip-workspace";
import { EditingLibraryClient } from "./editing-library";

export const generateMetadata = localizedTitle("editing.projects");
export default async function EditingLibraryPage({
	params,
}: {
	params: Promise<{ id: string }>;
}) {
	const { id } = await params;
	const providerEnabled = vodClipEnabled(process.env);
	if (
		providerEnabled &&
		(await readClipMethod((await getServerContext()).prisma)).method ===
			"BITMOVIN"
	)
		return <VodClipWorkspace contentId={id} />;
	return (
		<EditingLibraryClient
			contentId={id}
			showMethod={providerEnabled}
			clipEditingAvailable={await isClipEditingAvailable()}
		/>
	);
}
