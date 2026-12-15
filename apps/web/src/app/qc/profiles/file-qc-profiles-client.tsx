"use client";

import {
	type FileQcDirection,
	type QcProfileRules,
	qcProfileRulesSchema,
	type StandardFileQcProfile,
} from "@bitovp/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useId, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { Input, SelectNative, Textarea } from "@/components/ui/input";
import { ApiError, apiFetch } from "@/lib/api";
import { useMutationAccess } from "@/lib/auth/use-role-access";
import { useT } from "@/lib/i18n/context";
import type {
	FileQcProfileItem,
	FileQcProfileList,
} from "../files/file-qc-shared";

const profilesKey = ["file-qc-profiles"] as const;
const defaultProfile: StandardFileQcProfile = "STANDARD_FULL_GUARD";

type ProfileDraft = {
	name: string;
	slug: string;
	description: string;
	direction: FileQcDirection;
	standardProfile: StandardFileQcProfile;
	headSec: string;
	tailSec: string;
	explicitRanges: string;
	ruleOverrides: string;
};

const ruleFields = [
	"standardProfile",
	"headSec",
	"tailSec",
	"explicitRanges",
	"ruleOverrides",
] as const;
const editableFields = ["name", "description", ...ruleFields] as const;

function profileDraft(
	profile: FileQcProfileItem | null,
	base: StandardFileQcProfile,
): ProfileDraft {
	const rules = profile ? qcProfileRulesSchema.parse(profile.rules) : undefined;
	return {
		name: profile?.name ?? "",
		slug: profile?.slug ?? "",
		description: profile?.description ?? "",
		direction: profile?.direction ?? "INTAKE",
		standardProfile: rules?.standardProfile ?? base,
		headSec: String(rules?.ignoreRegions.headSec ?? 0),
		tailSec: String(rules?.ignoreRegions.tailSec ?? 0),
		explicitRanges: JSON.stringify(
			rules?.ignoreRegions.explicitRanges ?? [],
			null,
			2,
		),
		ruleOverrides: JSON.stringify(rules?.rules ?? [], null, 2),
	};
}

function draftRules(draft: ProfileDraft) {
	try {
		return qcProfileRulesSchema.safeParse({
			formatVersion: 1,
			standardProfile: draft.standardProfile,
			ignoreRegions: {
				headSec: Number(draft.headSec),
				tailSec: Number(draft.tailSec),
				explicitRanges: JSON.parse(draft.explicitRanges),
			},
			rules: JSON.parse(draft.ruleOverrides),
		});
	} catch {
		return undefined;
	}
}

function profileEditable(profile: FileQcProfileItem) {
	return (
		!profile.isBuiltIn && qcProfileRulesSchema.safeParse(profile.rules).success
	);
}

function ProfileEditor({
	profile,
	base,
	latest,
	standards,
	onSaved,
	onClose,
}: {
	profile: FileQcProfileItem | null;
	base: StandardFileQcProfile;
	latest: FileQcProfileItem | undefined;
	standards: StandardFileQcProfile[];
	onSaved: () => void;
	onClose: () => void;
}) {
	const { t } = useT();
	const queryClient = useQueryClient();
	const id = useId();
	const [expected, setExpected] = useState(profile);
	const [draft, setDraft] = useState(() => profileDraft(profile, base));
	const [invalidRules, setInvalidRules] = useState(false);
	const original = useMemo(
		() => profileDraft(expected, base),
		[expected, base],
	);
	const save = useMutation({
		mutationFn: (rules: QcProfileRules) => {
			if (expected) {
				return apiFetch<FileQcProfileItem>(
					`/api/file-qc/profiles/${expected.id}`,
					{
						method: "PATCH",
						body: JSON.stringify({
							expectedRevision: expected.revision,
							...(draft.name !== original.name
								? { name: draft.name.trim() }
								: {}),
							...(draft.description !== original.description
								? { description: draft.description.trim() }
								: {}),
							...(ruleFields.some((field) => draft[field] !== original[field])
								? { rules }
								: {}),
						}),
					},
				);
			}
			return apiFetch<FileQcProfileItem>("/api/file-qc/profiles", {
				method: "POST",
				body: JSON.stringify({
					name: draft.name.trim(),
					slug: draft.slug,
					description: draft.description.trim(),
					direction: draft.direction,
					rules,
				}),
			});
		},
		onSuccess: async () => {
			await queryClient.invalidateQueries({ queryKey: profilesKey });
			onSaved();
		},
		onError: (error) => {
			if (expected && error instanceof ApiError && error.status === 409)
				void queryClient.invalidateQueries({ queryKey: profilesKey });
		},
	});

	const conflictingResponse =
		save.error instanceof ApiError && save.error.status === 409;
	const newer =
		expected && latest && latest.revision > expected.revision
			? latest
			: undefined;
	const conflict = Boolean(newer || (expected && conflictingResponse));
	const changed =
		!expected ||
		editableFields.some((field) => draft[field] !== original[field]);

	function update<K extends keyof ProfileDraft>(
		field: K,
		value: ProfileDraft[K],
	) {
		setDraft((current) => ({ ...current, [field]: value }));
		setInvalidRules(false);
		if (!conflict && save.isError) save.reset();
	}

	function applyLatest() {
		if (!newer || !profileEditable(newer)) return;
		const updated = profileDraft(newer, base);
		// A concurrent edit to an untouched field survives when rebasing the draft.
		setDraft((current) => {
			const merged = { ...updated };
			for (const field of editableFields) {
				if (current[field] !== original[field])
					Object.assign(merged, { [field]: current[field] });
			}
			return merged;
		});
		setExpected(newer);
		save.reset();
	}

	return (
		<form
			className="mt-4 space-y-4"
			onSubmit={(event) => {
				event.preventDefault();
				if (save.isPending || conflict || !changed || !draft.name.trim())
					return;
				const parsed = draftRules(draft);
				if (!parsed?.success) {
					setInvalidRules(true);
					return;
				}
				save.mutate(parsed.data);
			}}
		>
			<fieldset disabled={save.isPending} className="space-y-3">
				<div className="grid gap-3 sm:grid-cols-2">
					<Field htmlFor={`${id}-name`} label={t("common.name")}>
						<Input
							id={`${id}-name`}
							value={draft.name}
							maxLength={120}
							required
							onChange={(event) => update("name", event.target.value)}
						/>
					</Field>
					<Field htmlFor={`${id}-slug`} label={t("fileQc.profiles.slug")}>
						<Input
							id={`${id}-slug`}
							value={draft.slug}
							maxLength={80}
							required
							pattern="[a-z0-9]+(?:-[a-z0-9]+)*"
							title={t("fileQc.profiles.slugHint")}
							readOnly={Boolean(expected)}
							onChange={(event) => update("slug", event.target.value)}
						/>
					</Field>
					<Field
						htmlFor={`${id}-description`}
						label={t("fileQc.profiles.description")}
					>
						<Input
							id={`${id}-description`}
							value={draft.description}
							maxLength={2000}
							onChange={(event) => update("description", event.target.value)}
						/>
					</Field>
					<Field htmlFor={`${id}-direction`} label={t("fileQc.directionLabel")}>
						<SelectNative
							id={`${id}-direction`}
							value={draft.direction}
							disabled={Boolean(expected)}
							onChange={(event) =>
								update(
									"direction",
									event.target.value === "OUTPUT" ? "OUTPUT" : "INTAKE",
								)
							}
						>
							<option value="INTAKE">{t("fileQc.direction.INTAKE")}</option>
							<option value="OUTPUT">{t("fileQc.direction.OUTPUT")}</option>
						</SelectNative>
					</Field>
				</div>
				<Field
					htmlFor={`${id}-standard`}
					label={t("fileQc.profiles.base")}
					tooltip={t("fileQc.profileHelp")}
				>
					<SelectNative
						id={`${id}-standard`}
						value={draft.standardProfile}
						onChange={(event) =>
							update(
								"standardProfile",
								event.target.value as StandardFileQcProfile,
							)
						}
					>
						{standards.map((standard) => (
							<option value={standard} key={standard}>
								{t(`fileQc.standards.${standard}`)}
							</option>
						))}
					</SelectNative>
				</Field>
				<fieldset className="space-y-2 rounded-md border border-zinc-800 p-3">
					<legend className="px-1 font-medium text-sm text-zinc-200">
						{t("fileQc.profiles.ignore")}
					</legend>
					<div className="grid gap-3 sm:grid-cols-2">
						{(["headSec", "tailSec"] as const).map((field) => (
							<Field
								key={field}
								htmlFor={`${id}-${field}`}
								label={t(`fileQc.profiles.${field}`)}
							>
								<Input
									id={`${id}-${field}`}
									type="number"
									min={0}
									max={600}
									step="any"
									required
									value={draft[field]}
									onChange={(event) => update(field, event.target.value)}
								/>
							</Field>
						))}
					</div>
					<Field
						htmlFor={`${id}-ranges`}
						label={t("fileQc.profiles.ranges")}
						hint={'[{"startSec":5,"endSec":10,"reason":"Slate"}]'}
					>
						<Textarea
							id={`${id}-ranges`}
							rows={3}
							value={draft.explicitRanges}
							onChange={(event) => update("explicitRanges", event.target.value)}
							spellCheck={false}
						/>
					</Field>
				</fieldset>
				<Field
					htmlFor={`${id}-rules`}
					label={t("fileQc.profiles.rules")}
					hint={
						'[{"id":"VIDEO_BLACK","severity":"WARN","thresholds":{"minimumMs":500}}]'
					}
				>
					<Textarea
						id={`${id}-rules`}
						rows={4}
						value={draft.ruleOverrides}
						onChange={(event) => update("ruleOverrides", event.target.value)}
						spellCheck={false}
					/>
				</Field>
			</fieldset>
			{invalidRules || (save.isError && !conflict) ? (
				<p role="alert" className="text-red-300 text-sm">
					{t(
						invalidRules
							? "fileQc.profiles.invalidRules"
							: conflictingResponse
								? "fileQc.profiles.duplicate"
								: "fileQc.profiles.saveFailed",
					)}
				</p>
			) : null}
			{conflict ? (
				<div className="space-y-2 rounded-md border border-amber-900 p-3 text-amber-200 text-sm">
					<p role="alert">{t("fileQc.profiles.conflict")}</p>
					{newer && profileEditable(newer) ? (
						<>
							<details>
								<summary className="cursor-pointer">
									{t("fileQc.profiles.revision", { revision: newer.revision })}
								</summary>
								<pre className="wrap-anywhere mt-2 max-h-48 overflow-auto whitespace-pre-wrap text-xs">
									{JSON.stringify(
										{
											name: newer.name,
											description: newer.description,
											rules: newer.rules,
										},
										null,
										2,
									)}
								</pre>
							</details>
							<Button size="sm" variant="secondary" onClick={applyLatest}>
								{t("fileQc.profiles.rebase", { revision: newer.revision })}
							</Button>
						</>
					) : (
						<Button
							size="sm"
							variant="secondary"
							onClick={() =>
								queryClient.invalidateQueries({ queryKey: profilesKey })
							}
						>
							{t("fileQc.refresh")}
						</Button>
					)}
				</div>
			) : null}
			<div className="flex flex-wrap justify-end gap-2">
				<Button variant="secondary" onClick={onClose} disabled={save.isPending}>
					{t("common.cancel")}
				</Button>
				<Button
					type="submit"
					disabled={
						save.isPending || conflict || !changed || !draft.name.trim()
					}
				>
					{t(save.isPending ? "common.saving" : "common.save")}
				</Button>
			</div>
		</form>
	);
}

export function FileQcProfilesClient() {
	const { t } = useT();
	const canManage = useMutationAccess("qc.profiles.manage");
	const profiles = useQuery({
		queryKey: profilesKey,
		queryFn: () => apiFetch<FileQcProfileList>("/api/file-qc/profiles"),
	});
	const [editor, setEditor] = useState<{
		profile: FileQcProfileItem | null;
		base: StandardFileQcProfile;
	} | null>(null);
	const trigger = useRef<HTMLButtonElement>(null);
	function openEditor(
		next: NonNullable<typeof editor>,
		button: HTMLButtonElement,
	) {
		trigger.current = button;
		setEditor(next);
	}
	const close = () => setEditor(null);
	return (
		<section className="space-y-4">
			<header className="flex flex-wrap items-center justify-between gap-3">
				<div>
					<Link
						href="/qc/files"
						className="text-sm text-emerald-400 hover:underline"
					>
						{t("fileQc.title")}
					</Link>
					<h1 className="mt-1 font-semibold text-xl text-zinc-50">
						{t("fileQc.profiles.title")}
					</h1>
				</div>
				{canManage && profiles.isSuccess ? (
					<Button
						size="sm"
						onClick={(event) =>
							openEditor(
								{ profile: null, base: defaultProfile },
								event.currentTarget,
							)
						}
					>
						{t("fileQc.profiles.create")}
					</Button>
				) : null}
			</header>
			{profiles.isPending ? (
				<p role="status" className="text-sm text-zinc-400">
					{t("common.loading")}
				</p>
			) : null}
			{profiles.isError ? (
				<div className="flex flex-wrap items-center gap-2">
					<p role="alert" className="text-red-300 text-sm">
						{t("fileQc.loadFailed")}
					</p>
					<Button
						variant="secondary"
						size="sm"
						onClick={() => profiles.refetch()}
					>
						{t("common.retry")}
					</Button>
				</div>
			) : null}
			{profiles.data ? (
				<div className="grid items-start gap-4 lg:grid-cols-2">
					<section className="space-y-2">
						<h2 className="font-medium text-sm text-zinc-100">
							{t("fileQc.profiles.standard")}
						</h2>
						<ul className="divide-y divide-zinc-800 rounded-md border border-zinc-800">
							{profiles.data.standards.map((standard) => {
								const name = t(`fileQc.standards.${standard}`);
								return (
									<li
										key={standard}
										className="flex flex-wrap items-center gap-2 p-3 text-sm text-zinc-200"
									>
										<span>{name}</span>
										<Badge>{t("fileQc.profiles.readOnly")}</Badge>
										{canManage ? (
											<Button
												variant="ghost"
												size="sm"
												className="ml-auto"
												aria-label={t("fileQc.profiles.copyNamed", { name })}
												onClick={(event) =>
													openEditor(
														{ profile: null, base: standard },
														event.currentTarget,
													)
												}
											>
												{t("common.copy")}
											</Button>
										) : null}
									</li>
								);
							})}
						</ul>
					</section>
					<section className="space-y-2">
						<h2 className="font-medium text-sm text-zinc-100">
							{t("fileQc.profiles.organization")}
						</h2>
						{profiles.data.items.length ? (
							<ul className="divide-y divide-zinc-800 rounded-md border border-zinc-800">
								{profiles.data.items.map((profile) => (
									<li key={profile.id} className="space-y-2 p-3 text-zinc-200">
										<div className="flex flex-wrap items-center gap-2">
											<strong className="wrap-anywhere min-w-0 font-medium text-sm">
												{profile.name}
											</strong>
											<Badge>
												{t(`fileQc.direction.${profile.direction}`)}
											</Badge>
											<Badge>
												{t("fileQc.profiles.revision", {
													revision: profile.revision,
												})}
											</Badge>
											{profile.isBuiltIn ? (
												<Badge>{t("fileQc.profiles.readOnly")}</Badge>
											) : null}
											{canManage && profileEditable(profile) ? (
												<Button
													variant="ghost"
													size="sm"
													className="ml-auto"
													aria-label={t("fileQc.profiles.editNamed", {
														name: profile.name,
													})}
													onClick={(event) =>
														openEditor(
															{ profile, base: defaultProfile },
															event.currentTarget,
														)
													}
												>
													{t("common.edit")}
												</Button>
											) : null}
										</div>
										{profile.description ? (
											<p className="wrap-anywhere text-xs text-zinc-400">
												{profile.description}
											</p>
										) : null}
										<details>
											<summary className="cursor-pointer text-xs text-zinc-400">
												{t("fileQc.profiles.savedRules")}
											</summary>
											<pre className="wrap-anywhere mt-2 max-h-48 overflow-auto whitespace-pre-wrap text-xs text-zinc-400">
												{JSON.stringify(profile.rules, null, 2)}
											</pre>
										</details>
									</li>
								))}
							</ul>
						) : (
							<p className="text-sm text-zinc-400">
								{t("fileQc.profiles.empty")}
							</p>
						)}
					</section>
				</div>
			) : null}
			<Dialog
				open={canManage && editor !== null}
				onOpenChange={(open) => {
					if (!open) close();
				}}
				wide
				onCloseAutoFocus={(event) => {
					if (!trigger.current?.isConnected) return;
					event.preventDefault();
					trigger.current.focus();
				}}
				title={
					editor?.profile
						? t("fileQc.profiles.editNamed", { name: editor.profile.name })
						: t("fileQc.profiles.create")
				}
			>
				{canManage && editor && profiles.data ? (
					<ProfileEditor
						key={editor.profile?.id ?? editor.base}
						profile={editor.profile}
						base={editor.base}
						latest={profiles.data.items.find(
							(profile) => profile.id === editor.profile?.id,
						)}
						standards={profiles.data.standards}
						onSaved={close}
						onClose={close}
					/>
				) : null}
			</Dialog>
		</section>
	);
}
