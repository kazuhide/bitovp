"use client";

import { MAX_WORK_ORDER_BYTES } from "@bitovp/core/work-order";
import { useQuery } from "@tanstack/react-query";
import { FileUp } from "lucide-react";
import Link from "next/link";
import { type FormEvent, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input, SelectNative, Textarea } from "@/components/ui/input";
import { ApiError, apiFetch } from "@/lib/api";
import { useCreationSubmission } from "@/lib/creation-submission-hook";
import { useT } from "@/lib/i18n/context";
import {
	WORK_ORDER_ENDPOINT,
	type WorkOrderPreview,
	type WorkOrderPreviewRequest,
	type WorkOrderPreviewRow,
} from "./contract";
import { type IntakeCopy, intakeCopy } from "./copy";
import { IntakeResults } from "./estimate-view";

const sendWorkOrder = (_path: string, init: RequestInit) =>
	apiFetch(WORK_ORDER_ENDPOINT, init);

function formatError(error: unknown, copy: IntakeCopy) {
	if (!(error instanceof ApiError)) return copy.error;
	const details = error.details as {
		code?: string;
		row?: number;
		field?: string;
	} | null;
	if (details?.code === "WORK_ORDER_PREVIEW_CHANGED")
		return copy.previewChanged;
	const cause =
		details?.code && Object.hasOwn(copy.security, details.code)
			? copy.security[details.code]
			: error.message;
	const subject = [details?.row, details?.field].filter(Boolean).join(" / ");
	return subject ? `${cause} (${subject})` : cause;
}

type Reviewed = { request: WorkOrderPreviewRequest; result: WorkOrderPreview };

export function IntakeClient() {
	const { locale } = useT();
	const copy = intakeCopy(locale);
	const templates = useQuery({
		queryKey: ["presets", "FULL_PLAN", "work-order-picker"],
		queryFn: () => apiFetch<{ id: string; name: string }[]>("/api/presets"),
	});
	const creation = useCreationSubmission("vod", "work-order", true, {
		send: sendWorkOrder,
		retainBatchSeed: true,
	});
	const [format, setFormat] =
		useState<WorkOrderPreviewRequest["format"]>("XML");
	const [text, setText] = useState("");
	const [selectedTemplate, setSelectedTemplate] = useState("");
	const [mapping, setMapping] = useState("");
	const [selection, setSelection] =
		useState<WorkOrderPreviewRequest["aisaSelection"]>("FLAGGED");
	const [pricing, setPricing] = useState<WorkOrderPreviewRequest["pricing"]>({
		monthlyRepeats: 1,
		aisaBilling: "CONTRACT",
		paygAisaAllowanceMinutes: 0,
	});
	const [rate, setRate] = useState("");
	const [reviewed, setReviewed] = useState<Reviewed>();
	const [working, setWorking] = useState<string>();
	const [queued, setQueued] = useState<Record<string, string>>({});
	const [error, setError] = useState<string>();
	const fileRead = useRef(0);
	const inFlight = useRef(false);
	const disabled = working !== undefined;

	function clearPreview() {
		fileRead.current++;
		setReviewed(undefined);
		setError(undefined);
	}

	async function upload(file: File | undefined) {
		if (!file || inFlight.current) return;
		clearPreview();
		const generation = fileRead.current;
		if (file.size > MAX_WORK_ORDER_BYTES) {
			setError(copy.security.DOCUMENT_TOO_LARGE);
			return;
		}
		try {
			const content = new TextDecoder("utf-8", { fatal: true }).decode(
				await file.arrayBuffer(),
			);
			if (fileRead.current !== generation || inFlight.current) return;
			setText(content);
			setFormat(content.trimStart().startsWith("<") ? "XML" : "JSON");
		} catch {
			if (fileRead.current === generation) setError(copy.error);
		}
	}

	async function preview(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (inFlight.current || !creation.seed || !text.trim()) return;
		const enteredRate = rate.trim() === "" ? undefined : Number(rate);
		if (
			enteredRate !== undefined &&
			(!Number.isFinite(enteredRate) || enteredRate < 0 || enteredRate > 100)
		) {
			setError(copy.contractRateInvalid);
			return;
		}
		let profile: WorkOrderPreviewRequest["mapping"];
		try {
			profile = mapping.trim() ? JSON.parse(mapping) : undefined;
		} catch {
			setError(copy.mappingError);
			return;
		}
		inFlight.current = true;
		setWorking("preview");
		setError(undefined);
		setReviewed(undefined);
		const request: WorkOrderPreviewRequest = {
			format,
			document: text,
			mapping: profile,
			defaultTemplateId: selectedTemplate || undefined,
			seed: creation.seed.nonce,
			aisaSelection: selection,
			pricing: { ...pricing, contractUsdPerBillableMinute: enteredRate },
		};
		try {
			const result = await apiFetch<WorkOrderPreview>(WORK_ORDER_ENDPOINT, {
				method: "POST",
				body: JSON.stringify(request),
			});
			setReviewed({ request, result });
		} catch (error) {
			setError(formatError(error, copy));
		} finally {
			inFlight.current = false;
			setWorking(undefined);
		}
	}

	async function queue(row: WorkOrderPreviewRow) {
		const digest = row.launchDigest;
		if (
			!reviewed ||
			!digest ||
			inFlight.current ||
			Object.hasOwn(queued, row.id)
		)
			return;
		inFlight.current = true;
		setWorking(row.id);
		setError(undefined);
		try {
			const result = await creation.submit<{ id: string }>(
				{ id: row.id, seed: reviewed.request.seed },
				() => ({ ...reviewed.request, submit: { id: row.id, digest } }),
			);
			setQueued((items) => ({ ...items, [row.id]: result.id }));
		} catch (error) {
			setError(formatError(error, copy));
			if (error instanceof ApiError && error.status === 409)
				setReviewed(undefined);
		} finally {
			inFlight.current = false;
			setWorking(undefined);
		}
	}

	return (
		<section className="mx-auto max-w-7xl space-y-6">
			<header className="space-y-1">
				<Link
					href="/vod/jobs"
					className="text-sm text-zinc-300 underline underline-offset-4"
				>
					{copy.back}
				</Link>
				<h1 className="font-semibold text-2xl text-zinc-50">{copy.title}</h1>
			</header>
			<form onSubmit={preview}>
				<fieldset disabled={disabled} className="space-y-5">
					<section className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
						<div className="space-y-3 rounded-lg border border-zinc-700 bg-zinc-900/65 p-4">
							{/* biome-ignore lint/a11y/noStaticElementInteractions: The native file input below gives the same operation by keyboard. */}
							<div
								className="rounded-md border border-zinc-600 border-dashed p-3 focus-within:border-emerald-400"
								onDragOver={(event) => event.preventDefault()}
								onDrop={(event) => {
									event.preventDefault();
									void upload(event.dataTransfer.files[0]);
								}}
							>
								<label
									htmlFor="intake-file"
									className="mb-2 flex items-center gap-2 font-medium text-sm"
								>
									<FileUp aria-hidden="true" className="h-4 w-4" />
									{copy.file}
								</label>
								<Input
									id="intake-file"
									type="file"
									accept=".xml,.json,text/xml,application/xml,application/json"
									aria-describedby="intake-file-limit"
									onChange={(event) => {
										void upload(event.currentTarget.files?.[0]);
										event.currentTarget.value = "";
									}}
								/>
								<p
									id="intake-file-limit"
									className="mt-1 text-xs text-zinc-400"
								>
									{copy.fileLimit}
								</p>
							</div>
							<label
								htmlFor="intake-text"
								className="block font-medium text-sm"
							>
								{copy.sourceDocument}
							</label>
							<Textarea
								id="intake-text"
								rows={9}
								value={text}
								className="w-full resize-y font-mono text-xs"
								maxLength={MAX_WORK_ORDER_BYTES}
								onChange={(event) => {
									clearPreview();
									setText(event.target.value);
								}}
							/>
						</div>
						<div className="space-y-4 py-2">
							<label
								htmlFor="intake-format"
								className="block space-y-1 font-medium text-sm"
							>
								<span>{copy.format}</span>
								<SelectNative
									id="intake-format"
									value={format}
									className="w-full"
									onChange={(event) => {
										clearPreview();
										setFormat(event.target.value === "XML" ? "XML" : "JSON");
									}}
								>
									<option value="XML">XML</option>
									<option value="JSON">JSON</option>
								</SelectNative>
							</label>
							<label
								htmlFor="intake-template"
								className="block space-y-1 font-medium text-sm"
							>
								<span>{copy.template}</span>
								<SelectNative
									id="intake-template"
									value={selectedTemplate}
									className="w-full"
									onChange={(event) => {
										clearPreview();
										setSelectedTemplate(event.target.value);
									}}
								>
									<option value="">{copy.documentTemplate}</option>
									{templates.data?.map(({ id, name }) => (
										<option key={id} value={id}>
											{name}
										</option>
									))}
								</SelectNative>
							</label>
							{templates.isError && (
								<p role="status" className="text-sm text-amber-300">
									{copy.templateFailed}
								</p>
							)}
							<label
								htmlFor="intake-selection"
								className="block space-y-1 font-medium text-sm"
							>
								<span>{copy.selection}</span>
								<SelectNative
									id="intake-selection"
									value={selection}
									className="w-full"
									onChange={(event) => {
										clearPreview();
										const value = event.target.value;
										if (
											value === "OFF" ||
											value === "FLAGGED" ||
											value === "ALL"
										)
											setSelection(value);
									}}
								>
									<option value="FLAGGED">{copy.flagged}</option>
									<option value="ALL">{copy.all}</option>
									<option value="OFF">{copy.off}</option>
								</SelectNative>
							</label>
							<details className="space-y-2 rounded-lg border border-zinc-700 p-3">
								<summary className="cursor-pointer font-medium text-sm">
									{copy.mapping}
								</summary>
								<label
									htmlFor="intake-mapping"
									className="block text-xs text-zinc-400"
								>
									{copy.mappingHint}
								</label>
								<Textarea
									id="intake-mapping"
									aria-label={copy.mapping}
									className="w-full resize-y font-mono text-xs"
									rows={6}
									maxLength={48 * 1024}
									value={mapping}
									onChange={(event) => {
										clearPreview();
										setMapping(event.target.value);
									}}
								/>
							</details>
						</div>
					</section>
					<details className="rounded-lg border border-zinc-700 px-4 py-3">
						<summary className="cursor-pointer font-medium text-sm">
							{copy.pricing}
						</summary>
						<div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
							<label htmlFor="intake-repeats" className="space-y-1 text-sm">
								<span>{copy.repeats}</span>
								<Input
									id="intake-repeats"
									className="w-full"
									type="number"
									min={1}
									max={1_000_000}
									required
									value={pricing.monthlyRepeats || ""}
									onChange={(event) => {
										clearPreview();
										setPricing((previous) => ({
											...previous,
											monthlyRepeats: Number(event.target.value),
										}));
									}}
								/>
							</label>
							<label htmlFor="intake-rate" className="space-y-1 text-sm">
								<span>{copy.contractRate}</span>
								<Input
									id="intake-rate"
									className="w-full"
									inputMode="decimal"
									placeholder={copy.rateOptional}
									value={rate}
									onChange={(event) => {
										clearPreview();
										setRate(event.target.value);
									}}
								/>
							</label>
							<label htmlFor="intake-billing" className="space-y-1 text-sm">
								<span>{copy.billing}</span>
								<SelectNative
									id="intake-billing"
									className="w-full"
									value={pricing.aisaBilling}
									onChange={(event) => {
										clearPreview();
										const aisaBilling =
											event.target.value === "PAYG" ? "PAYG" : "CONTRACT";
										setPricing((previous) => ({ ...previous, aisaBilling }));
									}}
								>
									<option value="CONTRACT">{copy.contract}</option>
									<option value="PAYG">{copy.payg}</option>
								</SelectNative>
							</label>
							{pricing.aisaBilling === "PAYG" && (
								<label htmlFor="intake-allowance" className="space-y-1 text-sm">
									<span>{copy.allowance}</span>
									<Input
										id="intake-allowance"
										className="w-full"
										type="number"
										min={0}
										max={600}
										step="any"
										value={pricing.paygAisaAllowanceMinutes}
										onChange={(event) => {
											clearPreview();
											setPricing((previous) => ({
												...previous,
												paygAisaAllowanceMinutes: Number(event.target.value),
											}));
										}}
									/>
								</label>
							)}
						</div>
					</details>
					<Button type="submit" disabled={!creation.seed || !text.trim()}>
						{working === "preview" ? copy.previewing : copy.preview}
					</Button>
				</fieldset>
			</form>
			{(error || creation.seedError) && (
				<p
					role="alert"
					className="rounded-md border border-red-800 bg-red-950/50 px-3 py-2 text-sm text-red-200"
				>
					{error ?? creation.seedError?.message}
				</p>
			)}
			{reviewed && (
				<IntakeResults
					copy={copy}
					locale={locale}
					reviewed={reviewed}
					queued={queued}
					working={working}
					queue={queue}
				/>
			)}
		</section>
	);
}
