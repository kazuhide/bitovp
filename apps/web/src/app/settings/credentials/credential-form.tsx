"use client";

import {
	CREDENTIAL_GROUPS,
	CREDENTIAL_PROVIDER_GROUP,
	CREDENTIAL_PROVIDER_LABELS,
	CREDENTIAL_PROVIDERS,
	type CredentialProviderId,
	createCredentialSchema,
	formatPublicBaseUrls,
	ociCompatHost,
	parsePublicBaseUrls,
	readPublicBaseUrls,
	updateCredentialSchema,
} from "@bitovp/core";
import { useForm } from "react-hook-form";
import type { z } from "zod";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input, SelectNative, Textarea } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";
import { zodIssueMessage } from "@/lib/i18n/zod-issue-message";
import { GROUP_HEADING } from "./groups";
import { MslEdgeCandidate } from "./msl-edge-candidate";
import {
	AZURE_AUTH_METHODS,
	AZURE_SECRET_FIELDS,
	type FieldDef,
	PROVIDER_FIELDS,
} from "./provider-fields";
import type { CredentialDto } from "./types";

type FormValues = {
	provider: CredentialProviderId;
	label: string;
	config: Record<string, unknown>;
	secret: Record<string, string>;
	replaceSecret: boolean;
	azureAuthMethod: (typeof AZURE_AUTH_METHODS)[number];
};

type CredentialFormProps = {
	credential?: CredentialDto;
	submitting: boolean;
	onSubmit: (payload: unknown) => void;
};

function defaultsFor(provider: CredentialProviderId, label = ""): FormValues {
	return {
		provider,
		label,
		config:
			provider === "GENERIC_S3"
				? { ssl: true, signatureVersion: "S3_V4" }
				: provider === "AWS_S3_ROLE_BASED"
					? { externalIdMode: "GLOBAL" }
					: {},
		secret: {},
		replaceSecret: false,
		azureAuthMethod: "ACCOUNT_KEY",
	};
}

/**
 * A `urlmap` field is edited as text and stored as an object, so the form's
 * value for it is the text — `readPublicBaseUrls` first, because a row edited
 * straight in Postgres can hold anything.
 */
function toFormConfig(
	fields: FieldDef[],
	config: Record<string, unknown>,
): Record<string, unknown> {
	const out = { ...config };
	for (const def of fields) {
		if (def.type === "urlmap") {
			out[def.name] = formatPublicBaseUrls(readPublicBaseUrls(config));
		}
	}
	return out;
}

/**
 * Optional fields are dropped when blank so zod's `.optional` applies;
 * required fields keep "" so the friendly min(1) messages fire instead of
 * "expected string, received undefined".
 */
function normalize(
	fields: FieldDef[],
	raw: Record<string, unknown>,
): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const def of fields) {
		if (def.type === "urlmap") {
			// Parsed in `submit`, which can report a parse error on the field.
			continue;
		}
		const value = raw[def.name];
		if (value === undefined || value === null) {
			continue;
		}
		if (value === "" && def.optional) {
			continue;
		}
		if (def.type === "number") {
			const num = Number(value);
			if (value !== "" && !Number.isNaN(num)) {
				out[def.name] = num;
			}
			continue;
		}
		out[def.name] = value;
	}
	return out;
}

export function CredentialForm({
	credential,
	submitting,
	onSubmit,
}: CredentialFormProps) {
	const { t } = useT();
	const isEdit = credential !== undefined;
	const form = useForm<FormValues>({
		defaultValues: isEdit
			? {
					provider: credential.provider,
					label: credential.label,
					config: toFormConfig(PROVIDER_FIELDS[credential.provider].config, {
						...(credential.provider === "AWS_S3_ROLE_BASED"
							? { externalIdMode: "GLOBAL" }
							: {}),
						...credential.config,
					}),
					secret: {},
					replaceSecret: false,
					azureAuthMethod: "ACCOUNT_KEY",
				}
			: defaultsFor("AWS_S3"),
	});
	const {
		register,
		handleSubmit,
		watch,
		reset,
		setError,
		setValue,
		formState,
		getValues,
	} = form;
	const provider = watch("provider");
	const replaceSecret = watch("replaceSecret");
	const azureAuthMethod = watch("azureAuthMethod");
	const customS3ExternalId = watch("config.externalIdMode") === "CUSTOM";
	const baseFields = PROVIDER_FIELDS[provider];
	const fields = {
		config:
			provider === "AWS_S3_ROLE_BASED" && !customS3ExternalId
				? baseFields.config.filter((def) => def.name !== "externalId")
				: baseFields.config,
		secret:
			provider === "AZURE_BLOB"
				? AZURE_SECRET_FIELDS[azureAuthMethod]
				: baseFields.secret,
	};
	const advancedConfig = fields.config.filter((def) => def.advanced);
	const showSecret = !isEdit || replaceSecret;
	const ociPreview =
		provider === "OCI_OBJECT_STORAGE"
			? ociCompatHost(
					String(watch("config.namespace") || "<namespace>"),
					String(watch("config.region") || "<region>"),
				)
			: null;

	const submit = handleSubmit((values) => {
		const config = normalize(fields.config, values.config);
		for (const def of fields.config) {
			if (def.type !== "urlmap") {
				continue;
			}
			const parsed = parsePublicBaseUrls(String(values.config[def.name] ?? ""));
			if (!parsed.ok) {
				setError(`config.${def.name}` as keyof FormValues, {
					message: parsed.error,
				});
				return;
			}
			if (parsed.value) {
				config[def.name] = parsed.value;
			}
		}
		const secret = normalize(fields.secret, values.secret) as Record<
			string,
			string
		>;
		let parsed: z.ZodSafeParseResult<unknown>;
		if (isEdit) {
			if (credential.provider === "AWS_S3_ROLE_BASED" && !customS3ExternalId) {
				// The form displays GLOBAL for older rows with an implicit mode.
				if (credential.config.externalIdMode === undefined)
					delete config.externalIdMode;
				const externalId = credential.config.externalId;
				if (typeof externalId === "string" && externalId.length > 0) {
					config.externalId = externalId;
				}
			}
			parsed = updateCredentialSchema(provider).safeParse({
				label: values.label,
				config,
				...(values.replaceSecret ? { secret } : {}),
			});
		} else {
			parsed = createCredentialSchema.safeParse({
				provider,
				label: values.label,
				config,
				secret,
			});
		}
		if (!parsed.success) {
			const issues = parsed.error.issues.flatMap((issue) =>
				provider === "AZURE_BLOB" &&
				issue.code === "invalid_union" &&
				issue.path.join(".") === "secret"
					? (
							issue.errors[AZURE_AUTH_METHODS.indexOf(azureAuthMethod)] ?? []
						).map((detail) => ({
							...detail,
							path: [...issue.path, ...detail.path],
						}))
					: [issue],
			);
			for (const issue of issues) {
				const path = issue.path.join(".");
				if (path) {
					setError(path as keyof FormValues, {
						message: zodIssueMessage(issue, t),
					});
				} else {
					setError("root", { message: zodIssueMessage(issue, t) });
				}
			}
			return;
		}
		onSubmit(parsed.data);
	});

	function renderField(scope: "config" | "secret", def: FieldDef) {
		const id = `${scope}-${def.name}`;
		const helpKey = def.tooltipKey ?? def.hintKey;
		const name = `${scope}.${def.name}` as const;
		const error = (
			formState.errors[scope] as
				| Record<string, { message?: string }>
				| undefined
		)?.[def.name]?.message;
		if (def.type === "checkbox") {
			return (
				<label
					key={def.name}
					htmlFor={id}
					className="flex items-center gap-2 text-sm text-zinc-300"
				>
					<input
						id={id}
						type="checkbox"
						className="h-4 w-4 accent-emerald-600"
						{...register(name)}
					/>
					{t(def.labelKey)}
				</label>
			);
		}
		return (
			<Field
				key={def.name}
				label={t(def.labelKey)}
				htmlFor={id}
				error={error}
				{...(helpKey ? { tooltip: t(helpKey) } : {})}
			>
				{def.type === "textarea" || def.type === "urlmap" ? (
					<Textarea
						id={id}
						placeholder={def.placeholder}
						autoComplete="off"
						aria-invalid={error ? true : undefined}
						{...register(name)}
					/>
				) : def.type === "select" ? (
					<SelectNative id={id} {...register(name)}>
						{def.optional ? (
							<option value="">{t("wizard.unset")}</option>
						) : null}
						{(def.options ?? []).map((option) => {
							const key = def.optionLabelKeys?.[option];
							return (
								<option key={option} value={option}>
									{key ? t(key) : option}
								</option>
							);
						})}
					</SelectNative>
				) : (
					<Input
						id={id}
						type={def.type === "password" ? "password" : (def.type ?? "text")}
						placeholder={def.placeholder}
						autoComplete={def.type === "password" ? "one-time-code" : "off"}
						aria-invalid={error ? true : undefined}
						{...register(name)}
					/>
				)}
			</Field>
		);
	}

	return (
		<form onSubmit={submit} autoComplete="off" noValidate>
			<fieldset disabled={submitting} className="space-y-4">
				{formState.errors.root?.message ? (
					<p role="alert" className="text-red-400 text-xs">
						{formState.errors.root.message}
					</p>
				) : null}

				{!isEdit && (
					<Field label={t("settingsForms.provider")} htmlFor="provider">
						<SelectNative
							id="provider"
							{...register("provider", {
								onChange: (e) =>
									reset(
										defaultsFor(
											e.target.value as CredentialProviderId,
											getValues("label"),
										),
									),
							})}
						>
							{/*
							 * Grouped by the SAME classification the list uses
							 * . The list was grouped and this dropdown
							 * was left flat — eighteen providers in one run, with a
							 * DRM content key sitting between object stores. The
							 * owner asked whether that was by design. It was not:
							 * it was the half of the screen I did not look at.
							 *
							 * `<optgroup>` rather than a second component, because a
							 * native select already knows how to render this and the
							 * keyboard behaviour comes free.
							 */}
							{CREDENTIAL_GROUPS.map((group) => (
								<optgroup key={group} label={t(GROUP_HEADING[group])}>
									{CREDENTIAL_PROVIDERS.filter(
										(p) =>
											p !== "SFTP" && CREDENTIAL_PROVIDER_GROUP[p] === group,
									).map((p) => (
										<option key={p} value={p}>
											{CREDENTIAL_PROVIDER_LABELS[p]}
										</option>
									))}
								</optgroup>
							))}
						</SelectNative>
					</Field>
				)}

				<Field
					label={t("settingsForms.label")}
					htmlFor="label"
					error={formState.errors.label?.message}
				>
					<Input id="label" placeholder="prod-origin" {...register("label")} />
				</Field>

				{fields.config
					.filter((def) => !def.advanced)
					.map((def) => renderField("config", def))}
				{advancedConfig.length > 0 ? (
					<details className="rounded-md border border-zinc-800 px-3 py-2">
						<summary className="cursor-pointer text-sm">
							{t(
								provider === "SFTP"
									? "fields.sftpTransferDetails"
									: "fields.s3ConnectionDetails",
							)}
						</summary>
						<div className="mt-3 grid gap-3 sm:grid-cols-2">
							{advancedConfig.map((def) => renderField("config", def))}
						</div>
					</details>
				) : null}
				{ociPreview ? (
					<p className="break-all text-xs text-zinc-500">
						{t("settings.s3CompatEndpoint")} <code>{ociPreview}</code>
					</p>
				) : null}
				{provider === "AKAMAI_MSL" ? (
					<MslEdgeCandidate
						streamId={watch("config.streamId")}
						eventName={watch("config.eventName")}
						onFill={(url) =>
							// Into the registered input, so the operator sees it, can
							// edit it, and the same submit path validates it.
							setValue("config.edgeBaseUrl", url, { shouldDirty: true })
						}
					/>
				) : null}

				{isEdit && fields.secret.length > 0 ? (
					<label
						htmlFor="replaceSecret"
						className="flex items-center gap-2 text-sm text-zinc-300"
					>
						<input
							id="replaceSecret"
							type="checkbox"
							className="h-4 w-4 accent-emerald-600"
							{...register("replaceSecret")}
						/>
						{t("settings.replaceSecretMaterial")}
					</label>
				) : null}

				{showSecret && fields.secret.length > 0 ? (
					<fieldset className="space-y-4 rounded-md border border-zinc-800 p-3">
						<legend className="px-1 text-xs text-zinc-500">
							{t("settings.secretMaterialWriteOnlyAes256")}
						</legend>
						{provider === "AZURE_BLOB" ? (
							<Field
								label={t("fields.azureAuthMethod")}
								htmlFor="azureAuthMethod"
							>
								<SelectNative
									id="azureAuthMethod"
									{...register("azureAuthMethod")}
								>
									<option value="ACCOUNT_KEY">{t("fields.accountKey")}</option>
									<option value="CLIENT_SECRET">
										{t("fields.azureEntraClientSecret")}
									</option>
									<option value="CLIENT_CERTIFICATE">
										{t("fields.azureEntraCertificate")}
									</option>
								</SelectNative>
							</Field>
						) : null}
						{fields.secret.map((def) => renderField("secret", def))}
					</fieldset>
				) : null}

				<div className="flex justify-end gap-2 pt-2">
					<Button type="submit" disabled={submitting}>
						{submitting
							? t("settings.saving")
							: isEdit
								? t("settings.saveChanges")
								: t("settings.createCredential")}
					</Button>
				</div>
			</fieldset>
		</form>
	);
}
