import { localizedTitle } from "@/lib/i18n/metadata";
import { ErrorDefinitionsClient } from "./error-definitions-client";

export const generateMetadata = localizedTitle("pageTitles.errorDefinitions");

export default async function ErrorDefinitionsPage({
	searchParams,
}: {
	searchParams: Promise<{
		bitmovinAccountId?: string | string[];
		code?: string | string[];
	}>;
}) {
	const { bitmovinAccountId, code } = await searchParams;
	const account = Array.isArray(bitmovinAccountId) ? "" : bitmovinAccountId;
	const initialCode =
		typeof code === "string" &&
		/^(?:-1|0|[1-9]\d*)$/.test(code) &&
		Number.isSafeInteger(Number(code))
			? code
			: undefined;
	return (
		<ErrorDefinitionsClient
			key={JSON.stringify([account, initialCode])}
			initialAccountId={account}
			initialCode={initialCode}
		/>
	);
}
