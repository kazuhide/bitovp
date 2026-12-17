"use client";

import type { StoragePresetWire } from "@bitovp/core";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { type ReactNode, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { apiFetch } from "@/lib/api";
import { useT } from "@/lib/i18n/context";

const selectClass =
	"h-9 w-full rounded-md border border-zinc-800 bg-zinc-950 px-2 text-sm text-zinc-200";
export type RuleEdit = {
	presetId: string;
	extensions: string[];
	outputPrefixTemplate: string;
	outputLocationPresetId?: string | null;
};
type Rule = RuleEdit & {
	id: string;
	name: string;
	outputBucket?: string | null;
	outputBasePrefix?: string | null;
};
export function OutputDestination({
	value,
	onChange,
	saved,
}: {
	value: string;
	onChange(value: string): void;
	saved?: string;
}) {
	const { t } = useT();
	const id = useId();
	const locations = useQuery({
		queryKey: ["storage-presets"],
		queryFn: () => apiFetch<StoragePresetWire[]>("/api/storage-presets"),
	});
	const outputs = (locations.data ?? []).filter((row) => row.role === "OUTPUT");
	return (
		<Field
			label={t("watch.awsOutput")}
			htmlFor={id}
			help={t("watch.awsOutputHelp")}
		>
			<select
				id={id}
				value={value}
				onChange={(event) => onChange(event.target.value)}
				className={selectClass}
			>
				{saved ? (
					<option value="saved">
						{t("watch.awsSnapshot")} · {saved}
					</option>
				) : null}
				<option value="">{t("watch.awsTemplateOutput")}</option>
				{outputs.map((output) => (
					<option key={output.id} value={output.id}>
						{output.label} · {output.bucket}/{output.prefix}
					</option>
				))}
			</select>
			{locations.isError ? (
				<p role="alert" className="text-red-400 text-xs">
					{t("common.requestFailed")}{" "}
					<button
						type="button"
						onClick={() => locations.refetch()}
						className="underline"
					>
						{t("settingsForms.retry")}
					</button>
				</p>
			) : null}
			{!outputs.length && !locations.isLoading ? (
				<Link className="text-emerald-400 text-xs underline" href="/storage">
					{t("watch.awsNoOutput")}
				</Link>
			) : null}
		</Field>
	);
}

export function RuleEditDialog({
	rule,
	presets,
	onSave,
	onClose,
	pending,
	error,
}: {
	rule: Rule;
	presets: { id: string; name: string }[];
	onSave(changes: RuleEdit): void;
	onClose(): void;
	pending: boolean;
	error: ReactNode;
}) {
	const { t } = useT();
	const presetId = useId(),
		extId = useId(),
		templateId = useId();
	const [preset, setPreset] = useState(rule.presetId);
	const [extensions, setExtensions] = useState(rule.extensions.join(", "));
	const [template, setTemplate] = useState(rule.outputPrefixTemplate);
	const [output, setOutput] = useState(rule.outputBucket ? "saved" : "");
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !pending) onClose();
			}}
			title={t("watch.awsEdit")}
			description={rule.name}
		>
			<form
				className="space-y-3"
				onSubmit={(e) => {
					e.preventDefault();
					onSave({
						presetId: preset,
						extensions: extensions
							.split(",")
							.map((entry) => entry.trim().toLowerCase())
							.filter(Boolean),
						outputPrefixTemplate: template,
						...(output !== "saved" && {
							outputLocationPresetId: output || null,
						}),
					});
				}}
			>
				<Field label={t("watch.preset")} htmlFor={presetId}>
					<select
						id={presetId}
						className={selectClass}
						value={preset}
						onChange={(e) => setPreset(e.target.value)}
						required
					>
						{presets.map((p) => (
							<option key={p.id} value={p.id}>
								{p.name}
							</option>
						))}
					</select>
				</Field>
				<Field
					label={t("watch.extensions")}
					htmlFor={extId}
					help={t("watch.extensionsHint")}
				>
					<Input
						id={extId}
						value={extensions}
						onChange={(e) => setExtensions(e.target.value)}
					/>
				</Field>
				<OutputDestination
					value={output}
					onChange={setOutput}
					saved={
						rule.outputBucket
							? rule.outputBucket + "/" + (rule.outputBasePrefix ?? "")
							: undefined
					}
				/>
				<Field
					label={t("watch.outputTemplate")}
					htmlFor={templateId}
					help={t("watch.outputTemplateHint")}
				>
					<Input
						required
						id={templateId}
						value={template}
						onChange={(e) => setTemplate(e.target.value)}
					/>
				</Field>
				{error ? (
					<div role="alert" className="text-red-400 text-sm">
						{error}
					</div>
				) : null}
				<div className="flex justify-end gap-2">
					<Button
						type="button"
						variant="secondary"
						disabled={pending}
						onClick={onClose}
					>
						{t("common.cancel")}
					</Button>
					<Button type="submit" disabled={pending || !presets.length}>
						{t("watch.awsSave")}
					</Button>
				</div>
			</form>
		</Dialog>
	);
}

export type Review = {
	ruleId: string;
	objectId: string;
	objectKey: string;
	from: number;
	to: number;
};
type Revision = {
	revision: number;
	presetName: string;
	presetRevision: number;
	presetId: string;
	extensions: string[];
	outputCredentialId: string | null;
	outputBucket: string | null;
	outputBasePrefix: string | null;
	outputPrefixTemplate: string;
};
export function RevisionDialog({
	review,
	onClose,
	onApprove,
	error,
	pending,
}: {
	review: Review;
	onClose(): void;
	onApprove(): void;
	error: ReactNode;
	pending: boolean;
}) {
	const { t } = useT();
	const { ruleId, from, to } = review;
	const diff = useQuery({
		queryKey: ["watch-revisions", ruleId, from, to],
		queryFn: () =>
			apiFetch<{ from: Revision; to: Revision; enabled: boolean }>(
				`/api/watch-rules/${ruleId}/revisions?from=${from}&to=${to}`,
			),
	});
	return (
		<Dialog
			open
			wide
			onOpenChange={(open) => {
				if (!open && !pending) onClose();
			}}
			title={t("watch.awsApproval")}
			description={review.objectKey}
		>
			{diff.isLoading ? (
				<p role="status">{t("common.loading")}</p>
			) : diff.isError ? (
				<p role="alert">{t("common.requestFailed")}</p>
			) : diff.data ? (
				<div className="grid gap-4 sm:grid-cols-2">
					{[diff.data.from, diff.data.to].map((r, index) => (
						<section
							key={r.revision}
							className="wrap-anywhere min-w-0 space-y-2 rounded-md border border-zinc-800 p-3 text-sm"
						>
							<h3 className="font-semibold">
								{t(index ? "watch.awsAfter" : "watch.awsBefore")} ·{" "}
								{t("watch.awsRevision", { version: r.revision })}
							</h3>
							<p>
								{t("watch.preset")} · {r.presetName} v{r.presetRevision}
							</p>
							<p className="font-mono text-xs text-zinc-400">{r.presetId}</p>
							<p>
								{t("watch.extensions")} ·{" "}
								{r.extensions.join(", ") || t("watch.awsAll")}
							</p>
							<p>
								{t("watch.awsOutput")} ·{" "}
								{r.outputBucket
									? r.outputBucket + "/" + (r.outputBasePrefix ?? "")
									: t("watch.awsTemplateOutput")}
							</p>
							<p className="font-mono text-xs text-zinc-400">
								{r.outputCredentialId}
							</p>
							<p className="font-mono">{r.outputPrefixTemplate}</p>
						</section>
					))}
				</div>
			) : null}
			<p className="my-3 text-amber-300 text-sm">{t("watch.awsCharge")}</p>
			{error ? (
				<p role="alert" className="text-red-400 text-sm">
					{error}
				</p>
			) : null}
			<div className="flex flex-wrap justify-end gap-2">
				<Button
					type="button"
					variant="secondary"
					disabled={pending}
					onClick={onClose}
				>
					{t("common.cancel")}
				</Button>
				<Button
					type="button"
					disabled={
						pending ||
						!diff.data?.enabled ||
						diff.data?.to.revision !== to ||
						diff.data?.from.revision !== from
					}
					onClick={onApprove}
				>
					{t("watch.awsApprove", { version: to })}
				</Button>
			</div>
		</Dialog>
	);
}
