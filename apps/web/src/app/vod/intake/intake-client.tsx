"use client";

import {
	MAX_WORK_ORDER_BYTES,
	workOrderMappingSchema,
	workOrderRowCount,
} from "@bitovp/core/work-order";
import { useQuery } from "@tanstack/react-query";
import { FileUp } from "lucide-react";
import Link from "next/link";
import {
	useCallback,
	useDeferredValue,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { Button } from "@/components/ui/button";
import { Input, SelectNative, Textarea } from "@/components/ui/input";
import { ApiError, apiFetch } from "@/lib/api";
import { creationErrorCode } from "@/lib/creation-submission-contract";
import { useVerifiedCreationScope } from "@/lib/creation-submission-scope";
import { useT } from "@/lib/i18n/context";
import {
	observeWorkOrderSettlements,
	openWorkOrderBatch,
	reportWorkOrderRevocation,
	suspendWorkOrderMemory,
	type WorkOrderMemory,
	workOrderRowKey,
} from "./batch-receipts";
import {
	WORK_ORDER_ENDPOINT,
	WORK_ORDER_PREVIEW_CHANGED,
	WORK_ORDER_RECEIPT_PENDING,
	WORK_ORDER_RECEIPT_STORAGE,
	type WorkOrderPreview,
	type WorkOrderPreviewRequest,
	type WorkOrderPreviewRow,
	type WorkOrderReceipt,
	type WorkOrderReviewedBatch,
	workOrderCanQueue,
	workOrderQueueMode,
} from "./contract";
import type { IntakeCopy } from "./copy";
import { IntakeResults } from "./estimate-view";

type ActiveReview = WorkOrderReviewedBatch & {
	batch: Awaited<ReturnType<typeof openWorkOrderBatch>>;
};

const submissionScope = ["vod", "work-order"] as const;

function formatError(error: unknown, copy: IntakeCopy, mapped = false) {
	if (!(error instanceof ApiError)) return copy.error;
	const details = error.details as {
		code?: string;
		row?: number;
		field?: string;
		errors?: unknown;
		duplicate?: { id: string; firstRow: number };
		orderCount?: number;
	} | null;
	if (details?.code === WORK_ORDER_PREVIEW_CHANGED)
		return Array.isArray(details.errors) &&
			details.errors.includes("AZURE_OUTPUT_ACCOUNT_CHANGED")
			? copy.security.AZURE_OUTPUT_ACCOUNT_CHANGED
			: copy.previewChanged;
	if (details?.code === WORK_ORDER_RECEIPT_PENDING) return copy.receiptPending;
	if (details?.code === WORK_ORDER_RECEIPT_STORAGE) return copy.receiptStorage;
	if (details?.code === "DUPLICATE_ORDER" && details.duplicate)
		return (
			copy.duplicate +
			" · " +
			details.duplicate.id +
			" (" +
			details.duplicate.firstRow +
			", " +
			details.row +
			")"
		);
	if (details?.code === "INVALID_FIELD" && details.field === "templateId")
		return `#${details.row} · ${copy.templateIssue}`;
	if (mapped && details?.code === "ORDER_COUNT" && details.orderCount === 0)
		return copy.checkMapping;
	const cause =
		details?.code && Object.hasOwn(copy.security, details.code)
			? copy.security[details.code]
			: error.message;
	const subject = [details?.row, details?.field].filter(Boolean).join(" / ");
	return subject ? `${cause} (${subject})` : cause;
}

export function IntakeClient({ copy }: { copy: IntakeCopy }) {
	const { locale, t } = useT();
	const templates = useQuery({
		queryKey: ["presets", "FULL_PLAN", "work-order-picker"],
		queryFn: () => apiFetch<{ id: string; name: string }[]>("/api/presets"),
	});
	const { scopeKey, authorize, session } = useVerifiedCreationScope(
		...submissionScope,
	);
	const [format, setFormat] =
		useState<WorkOrderPreviewRequest["format"]>("XML");
	const [text, setText] = useState("");
	const [selectedTemplate, setSelectedTemplate] = useState("");
	const [filename, setFilename] = useState("");
	const [profiles, setProfiles] = useState({ XML: "", JSON: "" });
	const [savedProfiles, setSavedProfiles] = useState({ XML: "", JSON: "" });
	const mapping = profiles[format];
	const otherFormat = format === "XML" ? "JSON" : "XML";
	function setMapping(value: string) {
		clearPreview();
		setProfiles((prev) => ({ ...prev, [format]: value }));
		if (!value.trim() && mapping.trim())
			setSavedProfiles((prev) => ({ ...prev, [format]: mapping }));
	}
	const deferredDocument = useDeferredValue(text);
	const summary = useMemo(() => {
		if (!deferredDocument.trim()) return null;
		try {
			const profile = mapping.trim()
				? workOrderMappingSchema.parse(JSON.parse(mapping))
				: undefined;
			return workOrderRowCount({
				format,
				document: deferredDocument,
				mapping: profile,
			});
		} catch {
			return null;
		}
	}, [deferredDocument, format, mapping]);
	const [invalid, setInvalid] = useState<string>();
	const [mappingOpen, setMappingOpen] = useState(false);
	function focusIssue(field: string) {
		if (field === "intake-mapping") setMappingOpen(true);
		if (field === "intake-rate")
			document.getElementById("intake-pricing")?.setAttribute("open", "");
		setInvalid(field);
	}

	function description(id: string) {
		return invalid === id
			? { "aria-invalid": true, "aria-describedby": "intake-problem" }
			: {};
	}
	const [selection, setSelection] =
		useState<WorkOrderPreviewRequest["aisaSelection"]>("FLAGGED");
	const [pricing, setPricing] = useState<WorkOrderPreviewRequest["pricing"]>({
		monthlyRepeats: 1,
		aisaBilling: "CONTRACT",
		paygAisaAllowanceMinutes: 0,
	});
	const [testBatch, setTestBatch] = useState(false);
	const [rate, setRate] = useState("");
	const [reviewed, setReviewed] = useState<ActiveReview>();
	const [working, setWorking] = useState<string>();
	const [readingFile, setReadingFile] = useState(false);
	const [receipts, setReceipts] = useState<
		ReadonlyMap<string, WorkOrderReceipt>
	>(() => new Map());
	const [recoveredJobs, setRecoveredJobs] = useState<string[]>([]);
	const [error, setError] = useState<string>();
	const currentReview = useRef<ActiveReview | undefined>(undefined);
	const currentReceipts = useRef(receipts);
	const memory = useRef<WorkOrderMemory>(new Map());
	const reviewScope = useRef<string | null>(null);
	const refreshInspection = useRef<(() => void) | undefined>(undefined);
	const revision = useRef(0);
	const fileRead = useRef<number | undefined>(undefined);
	const inFlight = useRef(false);
	const disabled = working !== undefined;
	useEffect(() => {
		if (invalid && error && !working) document.getElementById(invalid)?.focus();
	}, [invalid, error, working]);

	const revokeInspection = useCallback((error?: ApiError) => {
		revision.current++;
		currentReview.current = undefined;
		refreshInspection.current = undefined;
		reviewScope.current = null;
		suspendWorkOrderMemory(memory.current);
		inFlight.current = false;
		setWorking(undefined);
		setReviewed(undefined);
		currentReceipts.current = new Map();
		setReceipts(currentReceipts.current);
		setRecoveredJobs([]);
		setError(error?.message);
	}, []);

	useEffect(() => {
		const batches = memory.current;
		const unsubscribe = observeWorkOrderSettlements(batches, {
			refresh: () => refreshInspection.current?.(),
			revoke(scope, error) {
				if (scope === reviewScope.current) revokeInspection(error);
			},
		});
		function leavePage() {
			// BFCache can suspend a page without unmounting React. A request
			// already sent may finish, but its response cannot authorize another.
			revokeInspection();
			fileRead.current = undefined;
			setReadingFile(false);
		}
		window.addEventListener("pagehide", leavePage);
		return () => {
			window.removeEventListener("pagehide", leavePage);
			currentReview.current = undefined;
			refreshInspection.current = undefined;
			fileRead.current = undefined;
			revision.current++;
			unsubscribe();
			batches.clear();
		};
	}, [revokeInspection]);

	function showReceipts(entries: ReadonlyMap<string, WorkOrderReceipt>) {
		currentReceipts.current = entries;
		setReceipts(entries);
	}

	function showReceipt(rowKey: string, entry: WorkOrderReceipt) {
		const next = new Map(currentReceipts.current);
		next.set(rowKey, entry);
		showReceipts(currentReview.current?.batch.reconcile(next) ?? next);
	}

	function cancelFileRead() {
		fileRead.current = undefined;
		setReadingFile(false);
	}

	function clearPreview() {
		refreshInspection.current = undefined;
		revision.current++;
		currentReview.current = undefined;
		setReviewed(undefined);
		setRecoveredJobs([]);
		setInvalid(undefined);
		setError(undefined);
	}

	async function upload(file: File | undefined) {
		if (!file || inFlight.current) return;
		cancelFileRead();
		clearPreview();
		setText("");
		setFilename("");
		if (file.size > MAX_WORK_ORDER_BYTES) {
			setError(copy.security.DOCUMENT_TOO_LARGE);
			return;
		}
		const generation = revision.current;
		fileRead.current = generation;
		setReadingFile(true);
		try {
			const content = new TextDecoder("utf-8", { fatal: true }).decode(
				await file.arrayBuffer(),
			);
			if (fileRead.current !== generation) return;
			setText(content);
			setFilename(file.name);
			setFormat(content.trimStart().startsWith("<") ? "XML" : "JSON");
		} catch {
			if (fileRead.current === generation) setError(copy.error);
		} finally {
			if (fileRead.current === generation) {
				fileRead.current = undefined;
				setReadingFile(false);
			}
		}
	}

	async function preview(activeMapping: string) {
		if (
			inFlight.current ||
			fileRead.current !== undefined ||
			!scopeKey ||
			!text.trim()
		)
			return;
		const enteredRate = rate.trim() === "" ? undefined : Number(rate);
		if (
			enteredRate !== undefined &&
			(!Number.isFinite(enteredRate) || enteredRate < 0 || enteredRate > 100)
		) {
			focusIssue("intake-rate");
			setError(copy.contractRateInvalid);
			return;
		}
		let profile: WorkOrderPreviewRequest["mapping"];
		try {
			profile = activeMapping.trim()
				? workOrderMappingSchema.parse(JSON.parse(activeMapping))
				: undefined;
		} catch {
			focusIssue("intake-mapping");
			setError(copy.mappingError);
			return;
		}
		inFlight.current = true;
		setWorking("preview");
		clearPreview();
		reviewScope.current = scopeKey;
		const generation = revision.current;
		const input = {
			format,
			document: text,
			mapping: profile,
			defaultTemplateId: selectedTemplate || undefined,
			aisaSelection: selection,
			...(testBatch ? { testBatch: true as const } : {}),
		};
		try {
			const { identity, headers, beforeSend: verifySession } = authorize();
			const beforeSend = () => {
				if (generation !== revision.current) throw new Error("Review closed");
				try {
					verifySession();
				} catch (error) {
					revokeInspection(error instanceof ApiError ? error : undefined);
					throw error;
				}
			};
			const batch = await openWorkOrderBatch(input, {
				scope: [...identity, ...submissionScope],
				headers,
				memory: memory.current,
				onKnownJobs: setRecoveredJobs,
				onInspect: (refresh) => {
					refreshInspection.current = refresh;
				},
				beforeSend,
			});
			if (generation !== revision.current) return;
			const recovered = await batch.recover();
			if (generation !== revision.current) return;
			const refresh = () => {
				try {
					beforeSend();
				} catch {
					return false;
				}
				const latest = batch.reconcile(currentReceipts.current);
				showReceipts(latest);
				setRecoveredJobs(
					Array.from(latest.values()).flatMap((entry) =>
						"resourceId" in entry && entry.resourceId ? [entry.resourceId] : [],
					),
				);
				return true;
			};
			currentReceipts.current = recovered;
			refreshInspection.current = refresh;
			if (!refresh()) return;
			const request = {
				...input,
				seed: batch.seed,
				pricing: { ...pricing, contractUsdPerBillableMinute: enteredRate },
			};
			const result = await apiFetch<WorkOrderPreview>(WORK_ORDER_ENDPOINT, {
				method: "POST",
				headers,
				body: JSON.stringify(request),
			});
			const rowDigests = new Map(
				await Promise.all(
					result.rows.map(
						async ({ id }) =>
							[id, await workOrderRowKey(batch.seed, id)] as const,
					),
				),
			);
			if (!refresh()) return;
			const next = { batch, request, result, rowDigests };
			currentReview.current = next;
			setReviewed(next);
		} catch (error) {
			if (reportWorkOrderRevocation(scopeKey, error)) return;
			if (generation !== revision.current) return;
			if (error instanceof ApiError) {
				const details = error.details as {
					field?: string;
					orderCount?: number;
					code?: string;
				} | null;
				if (details?.field === "templateId") focusIssue("intake-template");
				else if (
					details?.code === "ORDER_COUNT" &&
					details.orderCount === 0 &&
					activeMapping.trim()
				)
					focusIssue("intake-mapping");
				else if (
					details?.field ||
					details?.code === "ORDER_COUNT" ||
					details?.code === "INVALID_JSON" ||
					details?.code === "INVALID_XML"
				)
					focusIssue("intake-text");
			}
			setError(formatError(error, copy, !!activeMapping.trim()));
		} finally {
			if (generation === revision.current) {
				inFlight.current = false;
				setWorking(undefined);
			}
		}
	}

	async function queue(rows: WorkOrderPreviewRow[]) {
		if (
			!scopeKey ||
			!reviewed ||
			reviewed !== currentReview.current ||
			inFlight.current ||
			fileRead.current !== undefined
		)
			return;
		const { batch, request } = reviewed;
		const generation = revision.current;
		inFlight.current = true;
		setError(undefined);
		try {
			// Only one paid launch at a time. Stop on a changed review, identity or
			// uncertain response so the operator can inspect partial acceptance.
			for (const row of rows) {
				const digest = row.launchDigest;
				const key = reviewed.rowDigests.get(row.id);
				if (
					!digest ||
					!key ||
					row.errors.length ||
					currentReview.current !== reviewed ||
					!workOrderCanQueue(
						digest,
						currentReceipts.current.get(key),
						workOrderQueueMode(currentReceipts.current),
					)
				)
					return;
				setWorking(row.id);
				try {
					const receipt = await batch.submit(request, row.id, digest);
					if (generation !== revision.current) return;
					showReceipt(key, receipt);
					if (receipt.status === "failed")
						setError(`${row.id} · ${copy.queueFailed} (${receipt.jobStatus})`);
					if (receipt.status !== "accepted") return;
				} catch (error) {
					if (reportWorkOrderRevocation(scopeKey, error)) return;
					if (generation !== revision.current) return;
					const code = creationErrorCode(error);
					if (
						code === WORK_ORDER_PREVIEW_CHANGED &&
						error instanceof ApiError &&
						error.status === 409
					) {
						// A rejected retry does not settle the original attempt.
						showReceipt(key, {
							status: currentReceipts.current.has(key)
								? "quarantined"
								: "stale",
						});
					} else if (
						code === "CREATE_REQUEST_CONFLICT" ||
						code === WORK_ORDER_RECEIPT_PENDING ||
						code === WORK_ORDER_RECEIPT_STORAGE
					)
						// A storage failure cannot establish whether the launch
						// reached the server. A fresh preview must reconcile it.
						showReceipt(key, { status: "quarantined" });
					else if (
						code === "CREATE_REQUEST_GONE" &&
						error instanceof ApiError &&
						error.status === 410
					)
						showReceipt(key, { status: "gone" });
					else showReceipt(key, { status: "pending", requestSha256: digest });
					setError(
						rows.length > 1
							? `${row.id} · ${formatError(error, copy)}`
							: formatError(error, copy),
					);
					return;
				}
			}
		} finally {
			if (generation === revision.current) {
				inFlight.current = false;
				setWorking(undefined);
			}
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
				<h1 className="font-semibold text-2xl text-zinc-50">
					{t("jobs.importWorkOrders")}
				</h1>
			</header>
			<form
				onSubmit={(event) => {
					event.preventDefault();
					void preview(mapping);
				}}
			>
				<fieldset disabled={disabled} className="space-y-5">
					<section className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
						<div className="space-y-3 rounded-lg border border-zinc-700 bg-zinc-900/65 p-4">
							{/* biome-ignore lint/a11y/noStaticElementInteractions: The native file input below gives the same operation by keyboard. */}
							<div
								className="relative rounded-md border border-zinc-600 border-dashed p-3 focus-within:border-emerald-400"
								onDragOver={(event) => event.preventDefault()}
								onDrop={(event) => {
									event.preventDefault();
									void upload(event.dataTransfer.files[0]);
								}}
							>
								<label
									htmlFor="intake-file"
									className="mb-2 flex cursor-pointer items-center gap-2 font-medium text-sm"
								>
									<FileUp aria-hidden="true" className="h-4 w-4" />
									{copy.file}
								</label>
								<Input
									id="intake-file"
									className={
										filename ? "sr-only h-px w-px border-0 p-0" : undefined
									}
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
								<p
									aria-live="polite"
									className="mt-1 break-all text-sm text-emerald-300"
								>
									{filename && (
										<>
											{copy.loaded} · {filename} ·{" "}
										</>
									)}
									{text.trim() && format}
									{summary !== null && text === deferredDocument && (
										<>
											{" "}
											· {summary} {copy.rows}
										</>
									)}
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
								{...description("intake-text")}
								rows={9}
								value={text}
								className="w-full resize-y font-mono text-xs"
								maxLength={MAX_WORK_ORDER_BYTES}
								onChange={(event) => {
									cancelFileRead();
									clearPreview();
									const value = event.target.value;
									setText(value);
									setFilename("");
									const first = value.trimStart()[0];
									if (first === "<") setFormat("XML");
									else if (first === "{" || first === "[") setFormat("JSON");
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
									{...description("intake-template")}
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
							<div className="flex flex-wrap items-center gap-2 text-sm">
								<span
									className={
										mapping.trim() ? "text-amber-300" : "text-zinc-300"
									}
								>
									{mapping.trim() ? copy.profileActive : copy.noProfile} ·{" "}
									{format}
								</span>
								{mapping.trim() ? (
									<button
										type="button"
										className="underline"
										onClick={() => {
											setMapping("");
											if (invalid === "intake-mapping") void preview("");
										}}
									>
										{invalid === "intake-mapping"
											? copy.retryStandard
											: copy.resetMapping}
									</button>
								) : (
									<>
										{savedProfiles[format] && (
											<button
												type="button"
												className="underline"
												onClick={() => setMapping(savedProfiles[format])}
											>
												{copy.restoreMapping}
											</button>
										)}
										{profiles[otherFormat].trim() && (
											<button
												type="button"
												className="underline"
												onClick={() => setMapping(profiles[otherFormat])}
											>
												{copy.usePrevious} · {otherFormat}
											</button>
										)}
									</>
								)}
							</div>
							<details
								open={mappingOpen}
								onToggle={(event) => setMappingOpen(event.currentTarget.open)}
								className="rounded-lg border border-zinc-700 p-3"
							>
								<summary className="cursor-pointer font-medium text-sm">
									{copy.mapping}
								</summary>
								<div className="mt-2 space-y-2">
									<label
										htmlFor="intake-mapping"
										className="block text-xs text-zinc-400"
									>
										{copy.mappingHint}
									</label>
									<Textarea
										id="intake-mapping"
										{...description("intake-mapping")}
										aria-label={copy.mapping}
										className="w-full resize-y font-mono text-xs"
										rows={6}
										maxLength={48 * 1024}
										value={mapping}
										onChange={(event) => {
											setMapping(event.target.value);
										}}
									/>
								</div>
							</details>
						</div>
					</section>
					<details
						id="intake-pricing"
						className="rounded-lg border border-zinc-700 px-4 py-3"
					>
						<summary className="cursor-pointer font-medium text-sm">
							{copy.pricing} · {pricing.monthlyRepeats} × ·{" "}
							{pricing.aisaBilling === "PAYG" ? copy.payg : copy.contract}{" "}
							{rate && ` · $${rate}`}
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
									{...description("intake-rate")}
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
					<label className="flex items-start gap-2 text-sm">
						<input
							type="checkbox"
							className="mt-1"
							checked={testBatch}
							onChange={(e) => {
								clearPreview();
								setTestBatch(e.target.checked);
							}}
						/>
						<span>
							{copy.testBatch}
							{testBatch && (
								<span className="block text-xs text-amber-300">
									{copy.testNote}
								</span>
							)}
						</span>
					</label>
					<Button
						type="submit"
						disabled={readingFile || !scopeKey || !text.trim()}
					>
						{working === "preview" ? copy.previewing : copy.preview}
					</Button>
				</fieldset>
			</form>
			{error && (
				<p
					role="alert"
					className="rounded-md border border-red-800 bg-red-950/50 px-3 py-2 text-sm text-red-200"
				>
					<span id="intake-problem">{error}</span>
					{invalid && (
						<button
							type="button"
							className="ml-3 underline"
							onClick={() => {
								focusIssue(invalid);
								const el = document.getElementById(invalid);
								if (el?.closest("details"))
									el.closest("details")?.setAttribute("open", "");
								el?.focus();
							}}
						>
							{copy.locate}
						</button>
					)}
				</p>
			)}
			{scopeKey && !reviewed && recoveredJobs.length > 0 && (
				<ul className="space-y-1 text-sm" aria-label={copy.recovered}>
					{recoveredJobs.map((id) => (
						<li key={id}>
							<Link
								className="text-emerald-300 underline underline-offset-4"
								href={`/vod/jobs/${id}`}
							>
								{copy.recovered}
							</Link>
						</li>
					))}
				</ul>
			)}

			{reviewed && (scopeKey || session.isFetching) && (
				<IntakeResults
					copy={copy}
					locale={locale}
					reviewed={reviewed}
					receipts={receipts}
					working={working}
					canSubmit={scopeKey !== null}
					queue={queue}
				/>
			)}
		</section>
	);
}
