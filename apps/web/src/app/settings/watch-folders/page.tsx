import { localizedTitle } from "@/lib/i18n/metadata";
import { WatchFoldersClient } from "./watch-folders-client";

export const generateMetadata = localizedTitle("pageTitles.watchFolders");

export default async function WatchFoldersPage({
	searchParams,
}: {
	searchParams: Promise<{ credentialId?: string; ruleId?: string }>;
}) {
	const { credentialId, ruleId } = await searchParams;
	return (
		<WatchFoldersClient
			initialCredentialId={credentialId}
			initialRuleId={ruleId}
		/>
	);
}
