import { notFound } from "next/navigation";
import { localizedTitle } from "@/lib/i18n/metadata";
import { aisaLiveAccessAllowed } from "@/lib/server/aisa-live-access";
import { getServerContext } from "@/lib/server/context";
import { isStorageLivePreset } from "./evaluation-presets";
import { parseLivePreset } from "./live-presets";
import { LiveWizard } from "./live-wizard";

export const generateMetadata = localizedTitle("pageTitles.newLiveChannel");

/** ?from=<channelId> duplicates an existing channel's plan into the form. */
export default async function NewLiveChannelPage({
	searchParams,
}: {
	searchParams: Promise<{
		from?: string | string[];
		mode?: string | string[];
		preset?: string | string[];
	}>;
}) {
	const { from, mode, preset } = await searchParams;
	const selectedPreset =
		from === undefined && mode !== "aisa-preview"
			? parseLivePreset(preset)
			: undefined;
	const ctx = await getServerContext();
	const preview = aisaLiveAccessAllowed(ctx.tenant);
	if (mode === "aisa-preview") {
		if (!preview) notFound();
	}
	return (
		<LiveWizard
			key={JSON.stringify([
				from,
				selectedPreset,
				mode,
				ctx.tenant?.organizationId,
				ctx.tenant?.effectiveUserId,
			])}
			draftsPaused={process.env.BITOVP_LIVE_DRAFTS === "paused"}
			initialPreset={selectedPreset}
			initialOutputPrefix={
				isStorageLivePreset(selectedPreset)
					? `live/${crypto.randomUUID()}`
					: undefined
			}
			initialRelayPrefix={
				selectedPreset === "mediapackage-v1"
					? `live/${crypto.randomUUID()}`
					: undefined
			}
			duplicateFrom={Array.isArray(from) ? "" : from}
			aisaPreviewEnabled={preview}
			aisaFeatureOrganizationId={
				preview ? ctx.tenant?.organizationId : undefined
			}
			aisaFeatureUserId={
				preview ? (ctx.tenant?.effectiveUserId ?? undefined) : undefined
			}
			initialAisaEnabled={preview && mode === "aisa-preview"}
		/>
	);
}
