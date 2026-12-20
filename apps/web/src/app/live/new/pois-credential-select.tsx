"use client";

import type { CredentialSummaryWire } from "@bitovp/core";
import type { UseQueryResult } from "@tanstack/react-query";
import { Field } from "@/components/ui/field";
import { SelectNative } from "@/components/ui/input";
import { NewCredentialLink } from "@/components/ui/new-credential-link";
import { useT } from "@/lib/i18n/context";

export type PoisCredentialList = Pick<
	UseQueryResult<CredentialSummaryWire[]>,
	"data" | "status" | "error"
>;

function usable(row: CredentialSummaryWire) {
	return row.provider === "POIS_ENDPOINT" && row.hasSecret;
}

export function missingPoisCredential(
	id: string | undefined,
	credentials: readonly CredentialSummaryWire[] | undefined,
) {
	return Boolean(
		id && !credentials?.some((row) => row.id === id && usable(row)),
	);
}

export function PoisCredentialSelect({
	id,
	list,
	onChange,
}: {
	id?: string;
	list?: PoisCredentialList;
	onChange: (id: string | undefined) => void;
}) {
	const { t } = useT();
	const available = list?.status === "success" ? list.data : undefined;
	const options = available?.filter(usable) ?? [];
	const missing = missingPoisCredential(id, available);
	const denied =
		list?.error &&
		"status" in list.error &&
		(list.error.status === 403 || list.error.status === 401);
	const problem =
		list?.status === "error"
			? t(denied ? "wizardPois.denied" : "wizardPois.failed")
			: missing && available
				? t("wizardPois.unavailable")
				: undefined;
	const loading = !list || list.status === "pending";
	return (
		<Field
			label={t("ui.poisCredentialId")}
			htmlFor="lw-esam-cred"
			help={t("ui.poisEndpointVaultCredentialUsernamePasswordI")}
			error={problem}
			hint={
				loading
					? t("wizardPois.loading")
					: available && !options.length
						? t("wizardPois.empty")
						: undefined
			}
		>
			<SelectNative
				id="lw-esam-cred"
				value={missing ? "unavailable" : (id ?? "")}
				aria-invalid={problem ? true : undefined}
				disabled={loading || (!available && !id)}
				onChange={(event) => {
					const next = event.currentTarget.value;
					if (!next || options.some((row) => row.id === next))
						onChange(next || undefined);
				}}
			>
				{missing ? (
					<option value="unavailable" disabled>
						{t("wizardPois.saved")}
					</option>
				) : null}
				<option value="">{t("wizardPois.none")}</option>
				{options.map((row) => (
					<option key={row.id} value={row.id}>
						{row.label}
					</option>
				))}
			</SelectNative>
			{available ? <NewCredentialLink /> : null}
		</Field>
	);
}
