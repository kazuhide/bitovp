import { localizedTitle } from "@/lib/i18n/metadata";
import { nativeOperationSelection } from "../native-operation-groups";
import { NativeOperationClient } from "./native-operation-client";

export const generateMetadata = localizedTitle("encodingNative.operations");

export default async function NativeOperationsPage({
	searchParams,
}: {
	searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
	const selection = nativeOperationSelection(await searchParams);
	return <NativeOperationClient selection={selection} />;
}
