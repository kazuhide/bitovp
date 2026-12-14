import { z } from "zod";
import { localizedTitle } from "@/lib/i18n/metadata";
import { StorageClient } from "./storage-client";

export const generateMetadata = localizedTitle("pageTitles.storage");

export default async function StoragePage({
	searchParams,
}: {
	searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
	const { qcInput, qcFolder } = await searchParams;
	const id = z.uuid().safeParse(qcInput ?? qcFolder).data;
	return (
		<StorageClient
			continuation={id ? { id, output: qcInput !== undefined } : undefined}
		/>
	);
}
