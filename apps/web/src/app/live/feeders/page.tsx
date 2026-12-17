import { isLocalGpuEnabled } from "@bitovp/core";
import { notFound } from "next/navigation";
import { localizedTitle } from "@/lib/i18n/metadata";
import { FeedersClient } from "./feeders-client";

export const generateMetadata = localizedTitle("pageTitles.pseudoLiveFeeds");

export default function FeedersPage() {
	if (!isLocalGpuEnabled()) notFound();
	return <FeedersClient />;
}
