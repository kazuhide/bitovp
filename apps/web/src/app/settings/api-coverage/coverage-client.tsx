"use client";

import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { apiFetch } from "@/lib/api";
import {
	type CoverageEndpoint,
	filterCoverageOperations,
	formatOperationEntrypoint,
	type OperationEvidence,
	type OperationLedger,
	operationEvidence,
	operationScopes,
} from "@/lib/api-coverage/operation-ledger";
import type {
	ProviderEvidence,
	ProviderObservation,
} from "@/lib/api-coverage/provider-evidence";
import { useT } from "@/lib/i18n/context";
import { type RequestFieldInventory, RequestFields } from "./request-fields";

type ParamFamilyRow = {
	family: string;
	fields: number;
	wizard: number;
	advanced: number;
	rawJson: number;
	autoDerived: number;
	hardcoded: number;
	notSettable: number;
};
type CoveragePayload = {
	sdk: { installed: string; surveyed: string; stale: boolean };
	current: {
		schemaVersion: 1;
		provenance: {
			generatedAt: string;
			sourceCommit: string;
			sourceFingerprint: string;
			sdkVersion: string;
			sdkFingerprint: string;
			method: "typescript-resolved-sdk-signatures-v1";
			scope: "encoding";
		};
		summary: {
			totalOperations: number;
			sourceConfirmed: number;
			unconfirmed: number;
			createTotal: number;
			createSourceConfirmed: number;
		};
		families: {
			family: string;
			total: number;
			sourceConfirmed: number;
			unconfirmed: number;
		}[];
		endpoints: CoverageEndpoint[];
		requestFields?: RequestFieldInventory;
	};
	operationLedger?: OperationLedger;
	providerEvidence?: ProviderEvidence;
	parameterSnapshot: {
		surveyedSdk: string;
		surveyedAt: string;
		paramTotals: Record<string, number>;
		paramFamilies: ParamFamilyRow[];
		fields: number;
		operatorReachable: number;
	};
};
const PAGE_SIZE = 50;
const coveragePath = "/api/settings/api-coverage";
const cell = "py-2 pr-4 align-top";
const selectClass =
	"rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-200";
const buttonClass =
	"rounded border border-zinc-700 px-3 py-1 text-xs disabled:opacity-40";
const percent = (count: number, total: number) =>
	total > 0 ? `${((count / total) * 100).toFixed(1)}%` : "—";

export function ApiCoverageClient() {
	const { t } = useT();
	const coverage = useQuery({
		queryKey: ["api-coverage"],
		queryFn: () => apiFetch<CoveragePayload>(coveragePath),
		staleTime: Infinity,
	});
	const [family, setFamily] = useState("");
	const [status, setStatus] = useState("");
	const [reachability, setReachability] = useState("");
	const [scope, setScope] = useState("");
	const [providerFilter, setProviderFilter] = useState("");
	const [search, setSearch] = useState("");
	const [page, setPage] = useState(0);
	const [downloadState, setDownloadState] = useState<
		"idle" | "pending" | "error"
	>("idle");
	const providerEvidence = coverage.data?.providerEvidence;
	const provider = providerEvidence ? providerFilter : "";
	const filtered = useMemo(
		() =>
			filterCoverageOperations(
				coverage.data?.current.endpoints ?? [],
				coverage.data?.operationLedger,
				{
					family,
					source: status,
					reachability,
					scope,
					q: search,
					provider: provider || undefined,
				},
				providerEvidence,
			),
		[
			coverage.data,
			family,
			status,
			reachability,
			scope,
			search,
			provider,
			providerEvidence,
		],
	);

	const heading = (
		<h1 className="font-semibold text-xl text-zinc-50">
			{t("pageTitles.apiCoverage")}
		</h1>
	);
	if (coverage.isPending || coverage.isError)
		return (
			<div className="space-y-8">
				{heading}
				<p
					className={
						coverage.isError ? "text-red-400 text-sm" : "text-sm text-zinc-400"
					}
				>
					{t(
						coverage.isError ? "apiCoverage.loadFailed" : "apiCoverage.loading",
					)}
				</p>
			</div>
		);

	const {
		sdk,
		current,
		operationLedger,
		parameterSnapshot: historical,
	} = coverage.data;
	const { summary, provenance } = current;
	const audited = operationLedger?.summary;
	const recordedOperations = providerEvidence
		? current.endpoints.filter(
				({ sdkMethod }) => providerEvidence.operations[sdkMethod]?.length,
			).length
		: undefined;
	const evidenceNotice = [
		audited && t("apiCoverage.operationLedger.notice"),
		Boolean(recordedOperations) && t("apiCoverage.providerEvidence.notice"),
	]
		.filter(Boolean)
		.join(" ");
	const download = new URLSearchParams({
		format: "csv",
		family,
		source: status,
		reachability,
		scope,
		q: search,
	});
	if (provider) download.set("provider", provider);
	async function downloadCsv() {
		setDownloadState("pending");
		try {
			const response = await fetch(`${coveragePath}?${download}`, {
				headers: { Accept: "text/csv" },
			});
			if (
				!response.ok ||
				response.headers.get("Content-Type")?.split(";")[0] !== "text/csv"
			) {
				throw new Error("CSV response unavailable");
			}
			const objectUrl = window.URL;
			const url = objectUrl.createObjectURL(await response.blob());
			const link = document.createElement("a");
			link.href = url;
			link.download = "encoding-api-coverage.csv";
			document.body.append(link);
			try {
				link.click();
			} finally {
				link.remove();
				window.setTimeout(() => objectUrl.revokeObjectURL(url), 1_000);
			}
			setDownloadState("idle");
		} catch {
			setDownloadState("error");
		}
	}
	const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
	const safePage = Math.min(page, pageCount - 1);
	const rows = filtered.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);
	return (
		<div className="space-y-8">
			{heading}
			<section className="space-y-3">
				<p data-testid="current-notice" className="text-sm text-zinc-300">
					{t("apiCoverage.currentNotice")}
				</p>
				<p
					data-testid="sdk-notice"
					className={
						sdk.stale ? "text-amber-300 text-xs" : "text-xs text-zinc-400"
					}
				>
					{sdk.stale
						? t("apiCoverage.staleWarning", {
								installed: sdk.installed,
								surveyed: sdk.surveyed,
							})
						: t("apiCoverage.sdkMatches")}
				</p>
				<div className="grid gap-3 sm:grid-cols-3">
					<StatCard
						label={t("apiCoverage.sdkVersion")}
						value={sdk.installed}
						sub={t("apiCoverage.surveyedAgainst", { version: sdk.surveyed })}
					/>
					<StatCard
						label={t("apiCoverage.confirmedOperations")}
						value={`${summary.sourceConfirmed} / ${summary.totalOperations}`}
						sub={percent(summary.sourceConfirmed, summary.totalOperations)}
					/>
					<StatCard
						label={t("apiCoverage.confirmedCreates")}
						value={`${summary.createSourceConfirmed} / ${summary.createTotal}`}
						sub={percent(summary.createSourceConfirmed, summary.createTotal)}
					/>
				</div>
				<p
					data-testid="current-provenance"
					className="break-all text-xs text-zinc-500"
				>
					{t("apiCoverage.currentProvenance", {
						date: provenance.generatedAt,
						repo: provenance.sourceCommit,
						source: provenance.sourceFingerprint,
						sdk: provenance.sdkVersion,
						sdkFingerprint: provenance.sdkFingerprint,
					})}
				</p>
			</section>
			{(audited || recordedOperations !== undefined) && (
				<section
					className="space-y-2"
					aria-labelledby="operation-evidence-heading"
				>
					<h2
						id="operation-evidence-heading"
						className="font-medium text-sm text-zinc-100"
					>
						{t("apiCoverage.operationLedger.title")}
					</h2>
					<dl className="flex flex-wrap gap-x-6 gap-y-2 text-sm text-zinc-200">
						{audited &&
							(
								[
									["appConfirmed", audited.appConfirmed],
									["contractConfirmed", audited.transportConfirmed],
									["unreviewed", audited.unreviewed],
								] as const
							).map(([label, count]) => (
								<div key={label} className="flex gap-2">
									<dt>{t(`apiCoverage.operationLedger.${label}`)}</dt>
									<dd className="tabular-nums text-zinc-400">
										{count} / {audited.total}
									</dd>
								</div>
							))}
						{recordedOperations !== undefined && (
							<div className="flex gap-2">
								<dt>{t("apiCoverage.operationLedger.providerRecorded")}</dt>
								<dd className="tabular-nums text-zinc-400">
									{recordedOperations} / {summary.totalOperations}
								</dd>
							</div>
						)}
					</dl>
					{evidenceNotice && (
						<p className="text-xs text-zinc-400">{evidenceNotice}</p>
					)}
				</section>
			)}
			<section>
				<h2 className="font-medium text-sm text-zinc-100">
					{t("apiCoverage.byFamily")}
				</h2>
				<div className="mt-2 overflow-x-auto">
					<table className="w-full text-left text-xs">
						<thead>
							<tr className="border-zinc-800 border-b text-zinc-400">
								<th scope="col" className={cell}>
									{t("apiCoverage.family")}
								</th>
								<th scope="col" className={cell}>
									{t("apiCoverage.total")}
								</th>
								<th scope="col" className={cell}>
									{t("apiCoverage.sourceConfirmed")}
								</th>
								<th scope="col" className={cell}>
									{t("apiCoverage.unconfirmed")}
								</th>
							</tr>
						</thead>
						<tbody>
							{current.families.map((row) => (
								<tr key={row.family} className="border-zinc-900 border-b">
									<th scope="row" className={cell}>
										{row.family}
									</th>
									<td className={cell}>{row.total}</td>
									<td className={cell}>{row.sourceConfirmed}</td>
									<td className={cell}>{row.unconfirmed}</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			</section>
			<section>
				<h2 className="font-medium text-sm text-zinc-100">
					{t("apiCoverage.endpoints")}
				</h2>
				<div className="mt-2 flex flex-wrap items-center gap-2">
					<Input
						aria-label={t("apiCoverage.searchLabel")}
						placeholder={t("apiCoverage.searchPlaceholder")}
						value={search}
						onChange={(e) => {
							setSearch(e.target.value);
							setPage(0);
						}}
						className="w-64"
					/>
					<select
						aria-label={t("apiCoverage.family")}
						value={family}
						onChange={(e) => {
							setFamily(e.target.value);
							setPage(0);
						}}
						className={selectClass}
					>
						<option value="">{t("apiCoverage.allFamilies")}</option>
						{current.families.map((row) => (
							<option key={row.family} value={row.family}>
								{row.family}
							</option>
						))}
					</select>
					<select
						aria-label={t("apiCoverage.state")}
						value={status}
						onChange={(e) => {
							setStatus(e.target.value);
							setPage(0);
						}}
						className={selectClass}
					>
						<option value="">{t("apiCoverage.allStates")}</option>
						<option value="source-confirmed">
							{t("apiCoverage.sourceConfirmed")}
						</option>
						<option value="unconfirmed">{t("apiCoverage.unconfirmed")}</option>
					</select>
					<select
						aria-label={t("apiCoverage.operationLedger.reachability")}
						value={reachability}
						onChange={(e) => {
							setReachability(e.target.value);
							setPage(0);
						}}
						className={selectClass}
					>
						<option value="">
							{t("apiCoverage.operationLedger.allReachability")}
						</option>
						<option value="app-confirmed">
							{t("apiCoverage.operationLedger.appConfirmed")}
						</option>
						<option value="unreviewed">
							{t("apiCoverage.operationLedger.unreviewed")}
						</option>
					</select>
					<select
						aria-label={t("apiCoverage.operationLedger.scope")}
						value={scope}
						onChange={(e) => {
							setScope(e.target.value);
							setPage(0);
						}}
						className={selectClass}
					>
						<option value="">
							{t("apiCoverage.operationLedger.allScopes")}
						</option>
						{operationScopes.map((name) => (
							<option key={name} value={name}>
								{t(`apiCoverage.operationLedger.scopes.${name}`)}
							</option>
						))}
					</select>
					{providerEvidence && (
						<select
							aria-label={t("apiCoverage.providerEvidence.filter")}
							value={provider}
							onChange={(e) => {
								setProviderFilter(e.target.value);
								setPage(0);
							}}
							className={selectClass}
						>
							<option value="">{t("apiCoverage.providerEvidence.all")}</option>
							<option value="recorded">
								{t("apiCoverage.providerEvidence.recorded")}
							</option>
						</select>
					)}
					{operationLedger && (
						<button
							type="button"
							disabled={downloadState === "pending"}
							onClick={downloadCsv}
							className={buttonClass}
						>
							{t("apiCoverage.operationLedger.download")}
						</button>
					)}
					{downloadState === "error" && (
						<span role="alert" className="text-red-400 text-xs">
							{t("apiCoverage.operationLedger.downloadFailed")}
						</span>
					)}
					<span aria-live="polite" className="text-xs text-zinc-500">
						{t("apiCoverage.matchCount", { n: filtered.length })}
					</span>
				</div>
				<div className="mt-2 overflow-x-auto">
					<table
						data-testid="current-endpoints"
						className="w-full text-left text-xs"
					>
						<thead>
							<tr className="border-zinc-800 border-b text-zinc-400">
								<th scope="col" className={cell}>
									{t("apiCoverage.endpoint")}
								</th>
								<th scope="col" className={cell}>
									{t("apiCoverage.operation")}
								</th>
								<th scope="col" className={cell}>
									{t("apiCoverage.sdkMethod")}
								</th>
								<th scope="col" className={cell}>
									{t("apiCoverage.state")}
								</th>
								<th scope="col" className={cell}>
									{t("apiCoverage.sourceEvidence")}
								</th>
								<th scope="col" className={cell}>
									{t("apiCoverage.operationLedger.title")}
								</th>
							</tr>
						</thead>
						<tbody>
							{rows.map((row) => (
								<tr
									key={`${row.sdkMethod}:${row.operation}:${row.httpVerb}:${row.path}`}
									className="border-zinc-900 border-b"
								>
									<td className={`${cell} break-all font-mono`}>{row.path}</td>
									<td className={cell}>
										{row.httpVerb} {row.operation}
									</td>
									<td className={`${cell} break-all font-mono`}>
										{row.sdkMethod}
									</td>
									<td className={cell}>
										<Badge
											tone={
												row.status === "source-confirmed" ? "ok" : "neutral"
											}
										>
											{t(
												row.status === "source-confirmed"
													? "apiCoverage.sourceConfirmed"
													: "apiCoverage.unconfirmed",
											)}
										</Badge>
									</td>
									<td className={`${cell} break-all font-mono`}>
										{row.evidence.length
											? row.evidence.map((e) => (
													<div key={`${e.file}:${e.line}`}>
														{e.file}:{e.line}
													</div>
												))
											: "—"}
									</td>
									<td className={cell}>
										<WorkflowEvidence
											evidence={operationEvidence(
												operationLedger,
												row.sdkMethod,
											)}
											observations={providerEvidence?.operations[row.sdkMethod]}
										/>
									</td>
								</tr>
							))}
						</tbody>
					</table>
					{rows.length === 0 && (
						<p
							data-testid="no-matches"
							role="status"
							className="py-4 text-sm text-zinc-400"
						>
							{t("apiCoverage.noMatches")}
						</p>
					)}
				</div>
				<div className="mt-3 flex items-center gap-3">
					<button
						type="button"
						className={buttonClass}
						disabled={safePage === 0}
						onClick={() => setPage(safePage - 1)}
					>
						{t("apiCoverage.prev")}
					</button>
					<span className="text-xs text-zinc-400">
						{safePage + 1} / {pageCount}
					</span>
					<button
						type="button"
						className={buttonClass}
						disabled={safePage + 1 >= pageCount}
						onClick={() => setPage(safePage + 1)}
					>
						{t("apiCoverage.next")}
					</button>
				</div>
			</section>
			{current.requestFields && (
				<RequestFields inventory={current.requestFields} />
			)}
			<details
				data-testid="parameter-snapshot"
				className="rounded-lg border border-zinc-800 p-4 text-xs text-zinc-400"
			>
				<summary className="cursor-pointer font-medium text-zinc-200">
					{t("apiCoverage.parameterSnapshotTitle")}
				</summary>
				<p className="mt-3">{t("apiCoverage.parameterSnapshotNotice")}</p>
				<p className="mt-2">{t("apiCoverage.historicalNotice")}</p>
				<p className="mt-2">
					{t("apiCoverage.parameterProvenance", {
						date: historical.surveyedAt,
						sdk: historical.surveyedSdk,
					})}
				</p>
				<dl className="mt-3 flex flex-wrap gap-x-3">
					<dt>{t("apiCoverage.paramsReachable")}</dt>
					<dd>
						{historical.operatorReachable} / {historical.fields}
					</dd>
					<dd>{percent(historical.operatorReachable, historical.fields)}</dd>
				</dl>
				<h2 className="mt-4 font-medium text-zinc-200">
					{t("apiCoverage.paramsByFamily")}
				</h2>
				<p className="mt-1">{t("apiCoverage.paramsLegend")}</p>
				<div className="mt-2 overflow-x-auto">
					<table className="w-full text-left text-xs">
						<thead>
							<tr className="border-zinc-800 border-b">
								<th scope="col" className={cell}>
									{t("apiCoverage.family")}
								</th>
								<th scope="col" className={cell}>
									{t("apiCoverage.fields")}
								</th>
								<th scope="col" className={cell}>
									wizard
								</th>
								<th scope="col" className={cell}>
									advanced
								</th>
								<th scope="col" className={cell}>
									raw-JSON
								</th>
								<th scope="col" className={cell}>
									{t("apiCoverage.autoDerived")}
								</th>
								<th scope="col" className={cell}>
									{t("apiCoverage.notSettable")}
								</th>
							</tr>
						</thead>
						<tbody>
							{historical.paramFamilies.map((row) => (
								<tr key={row.family} className="border-zinc-900 border-b">
									<th scope="row" className={cell}>
										{row.family}
									</th>
									<td className={cell}>{row.fields}</td>
									<td className={cell}>{row.wizard}</td>
									<td className={cell}>{row.advanced}</td>
									<td className={cell}>{row.rawJson}</td>
									<td className={cell}>{row.autoDerived + row.hardcoded}</td>
									<td className={cell}>{row.notSettable}</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			</details>
		</div>
	);
}

function WorkflowEvidence({
	evidence,
	observations,
}: {
	evidence: OperationEvidence;
	observations?: ProviderObservation[];
}) {
	const { t } = useT();
	const { proof } = evidence;
	return (
		<div className="min-w-36 space-y-1 text-zinc-300">
			{proof ? (
				<details className="max-w-72">
					<summary className="cursor-pointer text-zinc-100">
						{t("apiCoverage.operationLedger.appConfirmed")} ·{" "}
						{t(`apiCoverage.operationLedger.scopes.${proof.scope}`)}
					</summary>
					<p className="my-1">{proof.scenario}</p>
					<ul className="break-all font-mono text-zinc-400">
						<li>{formatOperationEntrypoint(proof.entrypoint)}</li>
						<li>{proof.transport.file}</li>
						<li>{proof.contractTest.file}</li>
					</ul>
				</details>
			) : (
				<p>{t("apiCoverage.operationLedger.unreviewed")}</p>
			)}
			<p>
				{t(
					evidence.contract === "transport-confirmed"
						? "apiCoverage.operationLedger.contractConfirmed"
						: "apiCoverage.operationLedger.contractUnverified",
				)}
			</p>
			{observations && observations.length > 0 && (
				<ProviderRunHistory observations={observations} />
			)}
		</div>
	);
}

function ProviderRunHistory({
	observations,
}: {
	observations: ProviderObservation[];
}) {
	const { t, locale } = useT();
	return (
		<details className="max-w-72">
			<summary className="cursor-pointer text-zinc-100 focus-visible:outline-2 focus-visible:outline-emerald-500">
				{t("apiCoverage.providerEvidence.details", { n: observations.length })}
			</summary>
			<ul className="mt-2 space-y-3">
				{observations.map(({ run, result }) => (
					<li key={run.id} className="space-y-1 border-zinc-800 border-l pl-2">
						<p className="flex flex-wrap gap-x-2 font-medium text-zinc-200">
							<time dateTime={run.recordedOn} className="tabular-nums">
								{run.recordedOn}
							</time>
							<span>{run.title[locale]}</span>
						</p>
						<p>{result[locale]}</p>
						<dl className="space-y-1 text-zinc-400">
							<div className="flex flex-wrap gap-x-2">
								<dt>{t("apiCoverage.providerEvidence.revision")}</dt>
								<dd className="min-w-0 break-all font-mono">
									{run.bitovpRevision}
								</dd>
							</div>
							<div className="flex flex-wrap gap-x-2">
								<dt>SDK</dt>
								<dd className="break-all tabular-nums">{run.sdkVersion}</dd>
							</div>
							{run.encoder?.requested && (
								<div className="flex flex-wrap gap-x-2">
									<dt>{t("apiCoverage.providerEvidence.encoderRequested")}</dt>
									<dd className="min-w-0 break-all tabular-nums">
										{run.encoder.requested}
									</dd>
								</div>
							)}
							{run.encoder?.observed && (
								<div className="flex flex-wrap gap-x-2">
									<dt>{t("apiCoverage.providerEvidence.encoderObserved")}</dt>
									<dd className="min-w-0 break-all tabular-nums">
										{run.encoder.observed}
									</dd>
								</div>
							)}
							<div className="flex flex-wrap gap-x-2">
								<dt>{t("apiCoverage.providerEvidence.runId")}</dt>
								<dd className="min-w-0 break-all font-mono">{run.id}</dd>
							</div>
						</dl>
					</li>
				))}
			</ul>
		</details>
	);
}

function StatCard({
	label,
	value,
	sub,
}: {
	label: string;
	value: string;
	sub: string;
}) {
	return (
		<div className="rounded-lg border border-zinc-800 bg-zinc-900/40 p-4">
			<p className="text-xs text-zinc-400">{label}</p>
			<p className="mt-1 font-semibold text-2xl text-zinc-50 tabular-nums">
				{value}
			</p>
			<p className="mt-1 text-xs text-zinc-500">{sub}</p>
		</div>
	);
}
