"use client";

import type { CredentialSummaryWire } from "@bitovp/core";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input, SelectNative, Textarea } from "@/components/ui/input";
import { NewCredentialLink } from "@/components/ui/new-credential-link";
import { apiFetch } from "@/lib/api";
import { RoleAccess } from "@/lib/auth/use-role-access";
import { useT } from "@/lib/i18n/context";
import type { WizardDrmRow } from "./build-plan";
import { CodesInput, Collapsible, RowRemoveButton } from "./wizard-fields";

/**
 * Editor for ONE DRM row, embedded under the packaging output (muxing) it
 * encrypts — so it carries no muxing selector; the muxing key is its context.
 * The 16-byte content key is VAULT material (DRM_CENC credential) and never a
 * form field — only public manifest metadata (kid, PSSH, license URLs,
 * FairPlay iv/uri) lives in the plan. ivSize is auto-paired per C9.
 */
export function blankDrmRow(
	kind: WizardDrmRow["kind"],
	muxingKey: string,
	aesMethod: Extract<WizardDrmRow, { kind: "AES" }>["method"] = "AES_128",
): WizardDrmRow {
	if (kind === "SPEKE")
		return {
			kind,
			muxingKey,
			credentialId: "",
			systemIds: ["edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"],
		};
	const common = { muxingKey, credentialId: "" };
	switch (kind) {
		case "AES":
			return { ...common, kind, method: aesMethod, keyFileUri: "" };
		case "CLEARKEY":
			return { ...common, kind, kid: "" };
		case "WIDEVINE":
			return { ...common, kind, kid: "", pssh: "" };
		case "PLAYREADY":
			return { ...common, kind, kid: "", method: "MPEG_CENC" };
		case "CENC":
			return { ...common, kind, kid: "" };
		case "FAIRPLAY":
			return { ...common, kind, iv: "", uri: "" };
	}
}

/** A DRM row paired with its index back into state.drm[]. */
export type DrmEntry = { row: WizardDrmRow; index: number };

/** Encryption rows targeting one packaging output (muxing), index-tagged. */
export function drmEntriesFor(
	rows: WizardDrmRow[],
	muxingKey: string,
): DrmEntry[] {
	return rows.flatMap((row, index) =>
		row.muxingKey === muxingKey ? [{ row, index }] : [],
	);
}

/**
 * Rows whose muxingKey matches no current output — orphaned when a rendition
 * was renamed/removed after the row was added. Surfaced for re-pointing rather
 * than hidden (a hidden row still fails the preview as an unresolved ref).
 */
export function orphanDrmEntries(
	rows: WizardDrmRow[],
	validKeys: Set<string>,
): DrmEntry[] {
	return rows.flatMap((row, index) =>
		validKeys.has(row.muxingKey) ? [] : [{ row, index }],
	);
}

export type DrmAclPolicy = "supported" | "role" | "unsupported";

function DrmAdvancedFields({
	idBase,
	row,
	onChange,
	canInheritAcl,
	aclPolicy,
	children,
}: {
	idBase: string;
	row: WizardDrmRow;
	onChange: (row: WizardDrmRow) => void;
	canInheritAcl: boolean;
	aclPolicy: DrmAclPolicy;
	children?: ReactNode;
}) {
	const { t } = useT();
	return (
		<Collapsible summary={t("wizard.advanced")}>
			{children}
			<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
				<Field label={t("wizard.drmResourceName")} htmlFor={`${idBase}-name`}>
					<Input
						id={`${idBase}-name`}
						value={row.name ?? ""}
						onChange={(event) =>
							onChange({ ...row, name: event.target.value || undefined })
						}
					/>
				</Field>
				{aclPolicy !== "unsupported" ? (
					<Field
						label={t("wizard.drmDestinationAcl")}
						hint={
							row.acl === "PUBLIC_READ" ? t("wizardVod.publicRead") : undefined
						}
						htmlFor={`${idBase}-acl`}
					>
						<SelectNative
							id={`${idBase}-acl`}
							value={
								row.acl ??
								(canInheritAcl && row.acl === null
									? aclPolicy === "role"
										? "PRIVATE"
										: "storage-default"
									: "")
							}
							onChange={(event) => {
								const value = event.target.value;
								const acl =
									value === "PRIVATE" || value === "PUBLIC_READ"
										? value
										: value === "storage-default"
											? null
											: undefined;
								onChange({ ...row, acl });
							}}
						>
							<option value="">
								{t(
									canInheritAcl
										? "wizard.drmInheritAcl"
										: "wizard.drmStorageDefaultAcl",
								)}
							</option>
							{canInheritAcl && aclPolicy !== "role" ? (
								<option value="storage-default">
									{t("wizard.drmStorageDefaultAcl")}
								</option>
							) : null}
							<option value="PRIVATE">{t("wizard.drmPrivateAcl")}</option>
							<option value="PUBLIC_READ">
								{t("wizard.drmPublicReadAcl")}
							</option>
						</SelectNative>
					</Field>
				) : null}
			</div>
			<Field
				label={t("wizard.drmResourceDescription")}
				htmlFor={`${idBase}-description`}
			>
				<Textarea
					id={`${idBase}-description`}
					value={row.description ?? ""}
					onChange={(event) =>
						onChange({ ...row, description: event.target.value || undefined })
					}
				/>
			</Field>
		</Collapsible>
	);
}

type ProgressiveTsAesOptions = {
	sampleAes: boolean;
	emptyPath?: "";
};

export function drmKindLabel(kind: WizardDrmRow["kind"]): string {
	return {
		AES: "AES",
		CENC: "CENC",
		FAIRPLAY: "FairPlay",
		CLEARKEY: "ClearKey",
		WIDEVINE: "Widevine",
		PLAYREADY: "PlayReady",
		SPEKE: "SPEKE",
	}[kind];
}

export function DrmRowEditor({
	idBase,
	row,
	drmCredentials,
	onChange,
	onRemove,
	showDestination = true,
	showResourceKey = true,
	aclPolicy = "supported",
	savedKeyOnly = false,
	showPlayReadyWrm = true,
	progressiveTsAes,
}: {
	idBase: string;
	row: WizardDrmRow;
	drmCredentials: CredentialSummaryWire[];
	onChange: (next: WizardDrmRow) => void;
	onRemove: () => void;
	showDestination?: boolean;
	showResourceKey?: boolean;
	aclPolicy?: DrmAclPolicy;
	savedKeyOnly?: boolean;
	showPlayReadyWrm?: boolean;
	progressiveTsAes?: ProgressiveTsAesOptions;
}) {
	const { locale, t } = useT();
	const [inlineOpen, setInlineOpen] = useState(false);
	const allowInlineKey = !savedKeyOnly && row.kind !== "CLEARKEY";
	const standalonePlayReady = row.kind === "PLAYREADY";
	if (row.kind === "SPEKE")
		return (
			<SpekeRowEditor
				idBase={idBase}
				row={row}
				credentials={drmCredentials}
				showDestination={showDestination}
				aclPolicy={aclPolicy}
				onChange={onChange}
				onRemove={onRemove}
			/>
		);
	return (
		<div className="space-y-3 rounded-md border border-zinc-800 bg-zinc-900/40 p-3">
			<div className="flex items-center gap-2">
				<span className="rounded bg-zinc-800 px-2 py-1 font-mono text-xs text-zinc-300">
					{row.kind === "AES"
						? row.method.replace("_", "-")
						: drmKindLabel(row.kind)}
				</span>
				{showResourceKey ? (
					<span className="text-xs text-zinc-500">
						{t("wizardX.keyColon")}{" "}
						{row.key ?? `${row.muxingKey || "—"}-${row.kind.toLowerCase()}`}
					</span>
				) : null}
				<div className="ml-auto">
					<RowRemoveButton
						label={t("wizard.removeEncryption")}
						onClick={onRemove}
					/>
				</div>
			</div>
			{row.kind === "CLEARKEY" ? (
				<p className="text-xs text-zinc-400">
					{t("wizard.clearKeyRequiresNoManifests")}
				</p>
			) : null}
			<Field
				label={t(
					standalonePlayReady
						? "wizard.contentKeyOrSeedVault"
						: "wizard.contentKeyVault",
				)}
				htmlFor={`${idBase}-cred`}
				help={t(
					standalonePlayReady
						? "wizard.playReadyCredentialHelp"
						: "wizard.drmCencCredentialTheKeyItselfNever",
				)}
			>
				<div className="flex flex-wrap items-center gap-2">
					<SelectNative
						id={`${idBase}-cred`}
						className="basis-full"
						value={row.credentialId}
						onChange={(event) => {
							const credentialId = event.target.value;
							if (row.kind === "PLAYREADY") {
								const provider = drmCredentials.find(
									({ id }) => id === credentialId,
								)?.provider;
								onChange({
									...row,
									credentialId,
									keySource:
										provider === "DRM_PLAYREADY_KEY_SEED"
											? "KEY_SEED"
											: undefined,
								});
							} else onChange({ ...row, credentialId });
						}}
					>
						<option value="">{t("wizard.selectCredential")}</option>
						{drmCredentials
							.filter(
								({ provider }) =>
									provider === "DRM_CENC" ||
									(standalonePlayReady &&
										provider === "DRM_PLAYREADY_KEY_SEED"),
							)
							.map((credential) => (
								<option key={credential.id} value={credential.id}>
									{credential.label}
								</option>
							))}
					</SelectNative>
					{allowInlineKey ? (
						<RoleAccess control="vod.new.drm-credentials">
							<span className="contents">
								<NewCredentialLink />
								<Button
									type="button"
									variant="secondary"
									size="sm"
									className="h-auto min-h-8 max-w-full whitespace-normal py-1"
									aria-expanded={inlineOpen}
									onClick={() => setInlineOpen((v) => !v)}
								>
									{t("wizard.enterKeyDirectly")}
								</Button>
							</span>
						</RoleAccess>
					) : null}
				</div>
			</Field>
			{allowInlineKey && inlineOpen ? (
				<RoleAccess control="vod.new.drm-credentials">
					<InlineKeyEntry
						idBase={idBase}
						onCreated={(id) => {
							onChange(
								row.kind === "PLAYREADY"
									? { ...row, credentialId: id, keySource: undefined }
									: { ...row, credentialId: id },
							);
							setInlineOpen(false);
						}}
					/>
				</RoleAccess>
			) : null}
			{row.kind === "CENC" ? (
				<>
					<Field
						label={t("wizard.kid32HexChars")}
						htmlFor={`${idBase}-kid`}
						help={t("wizard.kidIsPublicNeverPasteTheContent")}
					>
						<Input
							id={`${idBase}-kid`}
							className="font-mono"
							value={row.kid}
							onChange={(e) => onChange({ ...row, kid: e.target.value })}
						/>
					</Field>
					<DrmAdvancedFields
						idBase={idBase}
						row={row}
						onChange={onChange}
						canInheritAcl={showDestination}
						aclPolicy={aclPolicy}
					>
						<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
							<Field
								label={t("wizard.encryptionMode")}
								htmlFor={`${idBase}-mode`}
								help={t("wizardX.c9PairsIvSize", {
									pairing:
										row.encryptionMode === "CBC"
											? t("ui.cbcIv16Bytes")
											: t("ui.ctrIv8Bytes"),
								})}
							>
								<SelectNative
									id={`${idBase}-mode`}
									value={row.encryptionMode ?? ""}
									onChange={(e) =>
										onChange({
											...row,
											encryptionMode:
												e.target.value === ""
													? undefined
													: (e.target.value as "CTR" | "CBC"),
										})
									}
								>
									<option value="">{t("wizard.apiDefaultCtr")}</option>
									<option value="CTR">CTR</option>
									<option value="CBC">CBC</option>
								</SelectNative>
							</Field>
							<Field
								label={t("wizard.widevinePssh")}
								htmlFor={`${idBase}-wv`}
								help={t("wizard.base64PublicManifestMetadata")}
							>
								<Input
									id={`${idBase}-wv`}
									className="font-mono"
									value={row.widevinePssh ?? ""}
									onChange={(e) =>
										onChange({
											...row,
											widevinePssh: e.target.value || undefined,
										})
									}
								/>
							</Field>
							<Field
								label={t("wizard.playreadyLaUrl")}
								htmlFor={`${idBase}-la`}
							>
								<Input
									id={`${idBase}-la`}
									value={row.playReadyLaUrl ?? ""}
									onChange={(e) =>
										onChange({
											...row,
											playReadyLaUrl: e.target.value || undefined,
										})
									}
								/>
							</Field>
							<Field
								label={t("wizard.playreadyPssh")}
								htmlFor={`${idBase}-prp`}
							>
								<Input
									id={`${idBase}-prp`}
									className="font-mono"
									value={row.playReadyPssh ?? ""}
									onChange={(e) =>
										onChange({
											...row,
											playReadyPssh: e.target.value || undefined,
										})
									}
								/>
							</Field>
							<Field
								label={t("wizard.fairplayIv32Hex")}
								htmlFor={`${idBase}-fpiv`}
							>
								<Input
									id={`${idBase}-fpiv`}
									className="font-mono"
									value={row.fairPlayIv ?? ""}
									onChange={(e) =>
										onChange({
											...row,
											fairPlayIv: e.target.value || undefined,
										})
									}
								/>
							</Field>
							<Field
								label={t("wizard.fairplayUri")}
								htmlFor={`${idBase}-fpuri`}
								help={t("wizard.skdLicenseTokenUri")}
							>
								<Input
									id={`${idBase}-fpuri`}
									value={row.fairPlayUri ?? ""}
									onChange={(e) =>
										onChange({
											...row,
											fairPlayUri: e.target.value || undefined,
										})
									}
								/>
							</Field>
						</div>
						{showPlayReadyWrm || row.playReadyWrmHeaderCustomAttributes ? (
							<PlayReadyHeaderXml
								id={`${idBase}-wrm`}
								value={row.playReadyWrmHeaderCustomAttributes}
								onChange={(playReadyWrmHeaderCustomAttributes) =>
									onChange({ ...row, playReadyWrmHeaderCustomAttributes })
								}
							/>
						) : null}
					</DrmAdvancedFields>
				</>
			) : row.kind === "FAIRPLAY" ? (
				<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
					<Field
						label={t("wizard.iv32HexChars")}
						htmlFor={`${idBase}-iv`}
						help={t("wizard.publicInitializationVectorTheKeyStaysIn")}
					>
						<Input
							id={`${idBase}-iv`}
							className="font-mono"
							value={row.iv}
							onChange={(e) => onChange({ ...row, iv: e.target.value })}
						/>
					</Field>
					<Field
						label={t("wizard.licenseUri")}
						htmlFor={`${idBase}-uri`}
						help={t("wizard.skdLicenseTokenUri")}
					>
						<Input
							id={`${idBase}-uri`}
							value={row.uri}
							onChange={(e) => onChange({ ...row, uri: e.target.value })}
						/>
					</Field>
				</div>
			) : (
				<TypedDrmFields
					idBase={idBase}
					row={row}
					canInheritAcl={showDestination}
					aclPolicy={aclPolicy}
					progressiveTsAes={progressiveTsAes}
					onChange={onChange}
				/>
			)}
			{row.kind === "FAIRPLAY" ? (
				<DrmAdvancedFields
					idBase={idBase}
					row={row}
					onChange={onChange}
					canInheritAcl={showDestination}
					aclPolicy={aclPolicy}
				/>
			) : null}
			{showDestination ? (
				<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
					<Field
						label={t("wizard.destinationPath")}
						htmlFor={`${idBase}-path`}
						help={
							progressiveTsAes?.emptyPath === ""
								? locale === "ja"
									? "出力フォルダーからの相対パス。空欄の場合は出力フォルダーに保存します。"
									: "Relative to the output folder. Leave blank to write there."
								: t("wizard.relativeToBaseEmptyTheMuxingS")
						}
					>
						<Input
							id={`${idBase}-path`}
							value={row.path ?? ""}
							onChange={(e) =>
								onChange({
									...row,
									path:
										e.target.value === ""
											? progressiveTsAes?.emptyPath
											: e.target.value,
									autoPath: undefined,
								})
							}
						/>
					</Field>
				</div>
			) : null}
		</div>
	);
}

function PlayReadyHeaderXml({
	id,
	value,
	onChange,
}: {
	id: string;
	value?: string;
	onChange: (value: string | undefined) => void;
}) {
	const { t } = useT();
	return (
		<Field
			label={t("wizard.playReadyWrmHeaderXml")}
			htmlFor={id}
			help={t("wizard.playReadyWrmHeaderXmlHelp")}
		>
			<Textarea
				id={id}
				className="font-mono"
				rows={3}
				value={value ?? ""}
				onChange={(event) => onChange(event.target.value || undefined)}
			/>
		</Field>
	);
}

function TypedDrmFields({
	idBase,
	row,
	canInheritAcl,
	aclPolicy,
	progressiveTsAes,
	onChange,
}: {
	idBase: string;
	row: Extract<
		WizardDrmRow,
		{ kind: "AES" | "CLEARKEY" | "WIDEVINE" | "PLAYREADY" }
	>;
	canInheritAcl: boolean;
	aclPolicy: DrmAclPolicy;
	progressiveTsAes?: ProgressiveTsAesOptions;
	onChange: (row: WizardDrmRow) => void;
}) {
	const { locale, t } = useT();
	return (
		<>
			{row.kind === "AES" && progressiveTsAes ? (
				<Field
					label={locale === "ja" ? "AES 方式" : "AES method"}
					htmlFor={`${idBase}-method`}
				>
					<SelectNative
						id={`${idBase}-method`}
						value={row.method}
						onChange={(event) => {
							const value = event.target.value;
							if (
								value === "AES_128" ||
								(value === "SAMPLE_AES" && progressiveTsAes.sampleAes)
							)
								onChange({ ...row, method: value });
						}}
					>
						<option value="SAMPLE_AES" disabled={!progressiveTsAes.sampleAes}>
							SAMPLE-AES
						</option>
						<option value="AES_128">AES-128</option>
					</SelectNative>
				</Field>
			) : null}
			{row.kind === "AES" ? (
				<Field
					label={t("wizard.aesKeyFileUri")}
					htmlFor={`${idBase}-key-uri`}
					tooltip={
						progressiveTsAes
							? locale === "ja"
								? "暗号化したファイルからの相対ファイル名です。選択したコンテンツキーを使用する既存のキーファイルを指定します。"
								: "Use an existing key file with the selected content key, relative to the encrypted file."
							: t("wizard.aesKeyFileUriHelp")
					}
				>
					<Input
						id={`${idBase}-key-uri`}
						value={row.keyFileUri}
						onChange={(event) =>
							onChange({ ...row, keyFileUri: event.target.value })
						}
					/>
				</Field>
			) : (
				<Field
					label={t("wizard.kid32HexChars")}
					htmlFor={`${idBase}-kid`}
					tooltip={t("wizard.kidIsPublicNeverPasteTheContent")}
				>
					<Input
						id={`${idBase}-kid`}
						className="font-mono"
						value={row.kid}
						onChange={(event) => onChange({ ...row, kid: event.target.value })}
					/>
				</Field>
			)}
			{row.kind === "WIDEVINE" ? (
				<Field
					label={t("wizard.widevinePssh")}
					htmlFor={`${idBase}-wv`}
					tooltip={t("wizard.base64PublicManifestMetadata")}
				>
					<Input
						id={`${idBase}-wv`}
						className="font-mono"
						value={row.pssh}
						onChange={(event) => onChange({ ...row, pssh: event.target.value })}
					/>
				</Field>
			) : null}
			<DrmAdvancedFields
				idBase={idBase}
				row={row}
				canInheritAcl={canInheritAcl}
				aclPolicy={aclPolicy}
				onChange={onChange}
			>
				{row.kind === "AES" && progressiveTsAes && row.iv ? (
					<Button
						type="button"
						variant="secondary"
						size="sm"
						onClick={() => onChange({ ...row, iv: undefined })}
					>
						{locale === "ja" ? "指定された IV を削除" : "Remove explicit IV"}
					</Button>
				) : row.kind === "AES" && !progressiveTsAes ? (
					<Field
						label={t("wizard.iv32HexChars")}
						htmlFor={`${idBase}-iv`}
						tooltip={t("wizard.publicInitializationVectorTheKeyStaysIn")}
					>
						<Input
							id={`${idBase}-iv`}
							className="font-mono"
							value={row.iv ?? ""}
							onChange={(event) =>
								onChange({ ...row, iv: event.target.value || undefined })
							}
						/>
					</Field>
				) : null}
				{row.kind === "PLAYREADY" ? (
					<>
						<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
							<Field
								label={t("wizard.playreadyLaUrl")}
								htmlFor={`${idBase}-la`}
							>
								<Input
									id={`${idBase}-la`}
									type="url"
									value={row.laUrl ?? ""}
									onChange={(event) =>
										onChange({ ...row, laUrl: event.target.value || undefined })
									}
								/>
							</Field>
							<Field
								label={t("wizard.playreadyPssh")}
								htmlFor={`${idBase}-prp`}
							>
								<Input
									id={`${idBase}-prp`}
									className="font-mono"
									value={row.pssh ?? ""}
									onChange={(event) =>
										onChange({ ...row, pssh: event.target.value || undefined })
									}
								/>
							</Field>
						</div>
						<PlayReadyHeaderXml
							id={`${idBase}-wrm`}
							value={row.wrmHeaderCustomAttributes}
							onChange={(wrmHeaderCustomAttributes) =>
								onChange({ ...row, wrmHeaderCustomAttributes })
							}
						/>
					</>
				) : null}
			</DrmAdvancedFields>
		</>
	);
}

/**
 * : direct key entry — the operator types the 16-byte key; we
 * AUTO-CREATE a DRM_CENC credential (AES-256-GCM at rest, write-only
 * display) and assign it, so the plan keeps carrying a REFERENCE and the
 * schema's secrets-never-ride-a-plan rule survives untouched. The key
 * never enters wizard state, plan JSON, preview or snapshots.
 */
function InlineKeyEntry({
	idBase,
	onCreated,
}: {
	idBase: string;
	onCreated: (credentialId: string) => void;
}) {
	const { t } = useT();
	const queryClient = useQueryClient();
	const [key, setKey] = useState("");
	const [label, setLabel] = useState("");
	const valid = /^[0-9a-fA-F]{32}$/.test(key);
	const create = useMutation({
		mutationFn: async () => {
			return apiFetch<{ id: string }>("/api/credentials", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					label: label.trim() || t("wizard.inlineKeyDefaultLabel"),
					provider: "DRM_CENC",
					config: {},
					secret: { key },
				}),
			});
		},
		onSuccess: async (created) => {
			setKey("");
			await queryClient.invalidateQueries({ queryKey: ["credentials"] });
			onCreated(created.id);
		},
	});
	return (
		<RoleAccess control="vod.new.drm-credentials">
			<div className="space-y-2 rounded-md border border-zinc-800 bg-zinc-900/40 p-3">
				<Field
					label={t("wizard.contentKey32Hex")}
					htmlFor={`${idBase}-inline-key`}
					help={t("wizard.inlineKeyStoredEncrypted")}
				>
					<Input
						id={`${idBase}-inline-key`}
						type="password"
						autoComplete="one-time-code"
						spellCheck={false}
						value={key}
						onChange={(e) => setKey(e.target.value.trim())}
					/>
				</Field>
				<Field label={t("common.name")} htmlFor={`${idBase}-inline-label`}>
					<Input
						id={`${idBase}-inline-label`}
						placeholder={t("wizard.inlineKeyDefaultLabel")}
						value={label}
						onChange={(e) => setLabel(e.target.value)}
					/>
				</Field>
				<div className="flex items-center gap-2">
					<Button
						type="button"
						size="sm"
						disabled={!valid || create.isPending}
						onClick={() => create.mutate()}
					>
						{create.isPending ? t("common.saving") : t("wizard.saveKeyAndUse")}
					</Button>
					{key !== "" && !valid ? (
						<p className="text-red-400 text-xs">
							{t("wizard.contentKeyMustBe32Hex")}
						</p>
					) : null}
					{create.isError ? (
						<p role="alert" className="text-red-400 text-xs">
							{String((create.error as Error).message)}
						</p>
					) : null}
				</div>
			</div>
		</RoleAccess>
	);
}

function SpekeRowEditor({
	showDestination = true,
	aclPolicy,
	idBase,
	row,
	credentials,
	onChange,
	onRemove,
}: {
	idBase: string;
	row: Extract<WizardDrmRow, { kind: "SPEKE" }>;
	credentials: CredentialSummaryWire[];
	showDestination?: boolean;
	aclPolicy: DrmAclPolicy;
	onChange: (row: WizardDrmRow) => void;
	onRemove: () => void;
}) {
	const { t } = useT();
	const known = [
		"edef8ba9-79d6-4ace-a3c8-27dcd51d21ed",
		"9a04f079-9840-4286-ab92-e65be0885f95",
		"94ce86fb-07ff-4f43-adb8-93d2fa968ca2",
	];
	return (
		<div className="space-y-3 rounded-md border border-zinc-800 bg-zinc-900/40 p-3">
			<div className="flex items-center justify-between">
				<span className="font-mono text-xs">SPEKE</span>
				<RowRemoveButton
					label={t("wizard.removeEncryption")}
					onClick={onRemove}
				/>
			</div>
			<Field
				label={t("wizard.spekeProvider")}
				htmlFor={`${idBase}-cred`}
				tooltip={t("fields.spekeVaultHelp")}
			>
				<div className="flex flex-wrap items-center gap-2">
					<SelectNative
						id={`${idBase}-cred`}
						className="basis-full"
						value={row.credentialId}
						onChange={(e) => onChange({ ...row, credentialId: e.target.value })}
					>
						<option value="">{t("wizard.selectCredential")}</option>
						{credentials
							.filter((credential) => credential.provider === "DRM_SPEKE")
							.map((credential) => (
								<option key={credential.id} value={credential.id}>
									{credential.label}
								</option>
							))}
					</SelectNative>
					<RoleAccess control="vod.new.drm-credentials">
						<NewCredentialLink />
					</RoleAccess>
				</div>
			</Field>
			<Field
				label={t("wizard.spekeSystems")}
				htmlFor={`${idBase}-systems`}
				tooltip={t("wizard.spekeSystemsHelp")}
			>
				<div id={`${idBase}-systems`} className="flex flex-wrap gap-3">
					{(
						[
							["Widevine", "edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"],
							["PlayReady", "9a04f079-9840-4286-ab92-e65be0885f95"],
							["FairPlay", "94ce86fb-07ff-4f43-adb8-93d2fa968ca2"],
						] as const
					).map(([name, id]) => (
						<label key={id} className="flex items-center gap-2 text-xs">
							<input
								type="checkbox"
								checked={row.systemIds.some(
									(selected) => selected.toLowerCase() === id,
								)}
								onChange={(e) =>
									onChange({
										...row,
										systemIds: e.target.checked
											? [...row.systemIds, id]
											: row.systemIds.filter(
													(selected) => selected.toLowerCase() !== id,
												),
									})
								}
							/>
							{name}
						</label>
					))}
				</div>
			</Field>
			<Field
				label={t("wizard.spekeOtherSystems")}
				htmlFor={`${idBase}-other-systems`}
			>
				<CodesInput
					id={`${idBase}-other-systems`}
					value={row.systemIds.filter(
						(id) => !known.includes(id.toLowerCase()),
					)}
					onChange={(ids) =>
						onChange({
							...row,
							systemIds: [
								...row.systemIds.filter((id) =>
									known.includes(id.toLowerCase()),
								),
								...(ids ?? []),
							],
						})
					}
					placeholder="UUID, UUID"
				/>
			</Field>
			<DrmAdvancedFields
				idBase={idBase}
				row={row}
				onChange={onChange}
				canInheritAcl={showDestination}
				aclPolicy={aclPolicy}
			>
				<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
					<Field
						label="Content ID"
						htmlFor={`${idBase}-content`}
						tooltip={t("wizard.spekeContentHelp")}
					>
						<Input
							id={`${idBase}-content`}
							value={row.contentId ?? ""}
							onChange={(e) =>
								onChange({ ...row, contentId: e.target.value || undefined })
							}
						/>
					</Field>
					<Field label={t("wizard.kid32HexChars")} htmlFor={`${idBase}-kid`}>
						<Input
							id={`${idBase}-kid`}
							value={row.kid ?? ""}
							onChange={(e) =>
								onChange({ ...row, kid: e.target.value || undefined })
							}
						/>
					</Field>
					<Field
						label={t("wizard.iv32HexChars")}
						htmlFor={`${idBase}-iv`}
						tooltip={t("wizard.spekeIvHelp")}
					>
						<Input
							id={`${idBase}-iv`}
							value={row.iv ?? ""}
							onChange={(e) =>
								onChange({ ...row, iv: e.target.value || undefined })
							}
						/>
					</Field>
					{showDestination ? (
						<Field
							label={t("wizard.destinationPath")}
							htmlFor={`${idBase}-path`}
						>
							<Input
								id={`${idBase}-path`}
								value={row.path ?? ""}
								onChange={(e) =>
									onChange({
										...row,
										path: e.target.value || undefined,
										autoPath: undefined,
									})
								}
							/>
						</Field>
					) : null}
				</div>
			</DrmAdvancedFields>
		</div>
	);
}
