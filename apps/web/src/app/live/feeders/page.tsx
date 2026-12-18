import { isLocalGpuEnabled } from "@bitovp/core";
import { localGpuAllows } from "@bitovp/core/local-gpu";
import { notFound } from "next/navigation";
import { localizedTitle } from "@/lib/i18n/metadata";
import { FeedersClient } from "./feeders-client";

export const generateMetadata = localizedTitle("pageTitles.pseudoLiveFeeds");

export default function FeedersPage() {
	if (!localGpuAllows("FEEDER_START", isLocalGpuEnabled())) notFound();
	return <FeedersClient />;
}
