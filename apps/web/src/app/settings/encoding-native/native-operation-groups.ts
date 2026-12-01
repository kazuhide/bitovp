import {
	type NativeOperationAction,
	type NativeOperationReceipt,
	nativeOperationUuid,
} from "@/lib/native-account-operations";

export const nativeOperationGroups = {
	inputs: [
		"create-http-input",
		"create-direct-upload",
		"create-aspera-input",
		"create-ftp-input",
		"create-local-input",
		"create-sftp-input",
		"delete-http-input",
		"delete-direct-upload",
		"delete-aspera-input",
		"delete-ftp-input",
		"delete-local-input",
		"delete-sftp-input",
	],
	outputs: [
		"create-ftp-output",
		"create-local-output",
		"delete-ftp-output",
		"delete-local-output",
	],
	filters: ["create-azure-captions", "delete-azure-captions"],
	templates: ["create-template", "delete-template"],
	"watch-folders": [
		"create-watch-folder",
		"start-watch-folder",
		"stop-watch-folder",
		"delete-watch-folder",
	],
	manifests: [
		"create-cmaf-content-protection",
		"delete-cmaf-content-protection",
	],
	diagnostics: ["check-s3-output"],
	encoding: ["start-template"],
} as const satisfies Record<string, readonly NativeOperationAction[]>;

export type NativeOperationGroup = keyof typeof nativeOperationGroups;
export const nativeOperationGroupKeys = Object.keys(
	nativeOperationGroups,
) as NativeOperationGroup[];

export function nativeOperationGroup(
	value: unknown,
): NativeOperationGroup | undefined {
	return typeof value === "string" &&
		Object.hasOwn(nativeOperationGroups, value)
		? (value as NativeOperationGroup)
		: undefined;
}

export function findGroupAction(
	group: NativeOperationGroup,
	value: unknown,
): NativeOperationAction | undefined {
	return nativeOperationGroups[group].find((action) => action === value);
}

export type NativeOperationSelection = {
	group: NativeOperationGroup;
	account?: string;
	action?: NativeOperationAction;
	resourceId?: string;
};

export function nativeOperationSelection(
	search: Record<string, string | string[] | undefined>,
): NativeOperationSelection {
	const group = nativeOperationGroup(search.group) ?? "inputs";
	const account = nativeOperationUuid.safeParse(search.account);
	const action = findGroupAction(group, search.action);
	const resource = nativeOperationUuid.safeParse(search.resource);
	return {
		group,
		account: account.data,
		action,
		resourceId: account.success && action ? resource.data : undefined,
	};
}

export function nativeOperationHref(selection: NativeOperationSelection) {
	const params = new URLSearchParams({ group: selection.group });
	if (selection.account) params.set("account", selection.account);
	if (selection.action) params.set("action", selection.action);
	if (selection.resourceId) params.set("resource", selection.resourceId);
	return `/settings/encoding-native/operations?${params}`;
}

export function nativeResourceDeletion(
	receipt: NativeOperationReceipt,
	rows: readonly NativeOperationReceipt[],
):
	| Pick<Required<NativeOperationSelection>, "group" | "action" | "resourceId">
	| undefined {
	if (
		receipt.state !== "ACCEPTED" ||
		!receipt.providerId ||
		!receipt.action.startsWith("create-") ||
		receipt.action === "create-cmaf-content-protection"
	)
		return undefined;
	const name = `delete-${receipt.action.slice("create-".length)}`;
	const group = nativeOperationGroupKeys.find((item) =>
		findGroupAction(item, name),
	);
	const action = group && findGroupAction(group, name);
	if (
		!group ||
		!action ||
		rows.some(
			(row) =>
				row.action === action &&
				row.targetId === receipt.providerId &&
				row.state === "ACCEPTED",
		)
	)
		return undefined;
	return { group, action, resourceId: receipt.providerId };
}
