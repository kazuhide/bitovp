import { BITMOVIN_METHODOLOGY, BITMOVIN_PAYG } from "@bitovp/core/work-order";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import {
	type WorkOrderPreview,
	type WorkOrderPreviewRequest,
	type WorkOrderPreviewRow,
	type WorkOrderReceipt,
	type WorkOrderReviewedBatch,
	workOrderCanQueue,
	workOrderQueueMode,
} from "./contract";
import type { IntakeCopy } from "./copy";

function receiptMessage(
	receipt: WorkOrderReceipt | undefined,
	copy: IntakeCopy,
) {
	switch (receipt?.status) {
		case "failed":
			return receipt.jobStatus === "CANCELED"
				? copy.receiptCanceled
				: copy.receiptFailed;
		case "gone":
			return copy.receiptGone;
		case "unconfirmed":
			return copy.queueUnconfirmed;
		case "stale":
			return copy.previewChanged;
		case "quarantined":
			return copy.receiptQuarantined;
		case "pending":
			return copy.receiptPending;
	}
}

export function valueFormat(locale: string, copy: IntakeCopy) {
	const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
	const money = new Intl.NumberFormat(locale, {
		style: "currency",
		currency: "USD",
	});
	return {
		numeric: (value: number | null | undefined) =>
			value === null || value === undefined
				? copy.unknown
				: number.format(value),
		currency: (value: number | null | undefined) =>
			value === null || value === undefined
				? copy.unknown
				: money.format(value),
	};
}

export function MonthlyEstimate({
	copy,
	locale,
	preview,
	pricing,
}: {
	copy: IntakeCopy;
	locale: string;
	preview: WorkOrderPreview;
	pricing: WorkOrderPreviewRequest["pricing"];
}) {
	const { numeric, currency } = valueFormat(locale, copy);
	const { all, flagged } = preview.monthlyAisa;
	const contract = pricing.aisaBilling === "CONTRACT";
	return (
		<section aria-labelledby="intake-monthly-heading" className="space-y-2">
			<h3 id="intake-monthly-heading" className="font-semibold">
				{copy.monthly}
			</h3>
			<div className="overflow-x-auto rounded-lg border border-zinc-700">
				<table className="w-full text-left text-sm">
					<thead className="border-zinc-700 border-b bg-zinc-900/70 text-zinc-300">
						<tr>
							<th scope="col" className="px-3 py-2">
								{copy.scenario}
							</th>
							<th scope="col" className="px-3 py-2">
								{copy.inputMinutes}
							</th>
							{contract && (
								<th scope="col" className="px-3 py-2">
									{copy.addend}
								</th>
							)}
							<th scope="col" className="px-3 py-2">
								{copy.estimatedUsd}
							</th>
						</tr>
					</thead>
					<tbody className="divide-y divide-zinc-800 tabular-nums">
						{(
							[
								[copy.all, all],
								[copy.flagged, flagged],
							] as const
						).map(([label, row]) => (
							<tr key={label}>
								<th scope="row" className="px-3 py-2 font-medium">
									{label}
								</th>
								<td className="px-3 py-2">{numeric(row.inputMinutes)}</td>
								{contract && (
									<td className="px-3 py-2">{numeric(row.contractAddend)}</td>
								)}
								<td className="px-3 py-2">{currency(row.costUsd)}</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>
			<p className="text-xs text-zinc-400">
				{copy.scenarioNote}{" "}
				<a
					className="underline underline-offset-2"
					href={contract ? BITMOVIN_METHODOLOGY : BITMOVIN_PAYG}
				>
					{contract ? copy.contract : copy.payg}
				</a>
			</p>
		</section>
	);
}

export function IntakeResults({
	copy,
	locale,
	reviewed,
	receipts,
	working,
	canSubmit,
	queue,
}: {
	copy: IntakeCopy;
	locale: string;
	reviewed: WorkOrderReviewedBatch;
	receipts: ReadonlyMap<string, WorkOrderReceipt>;
	working?: string;
	canSubmit: boolean;
	queue: (rows: WorkOrderPreviewRow[]) => Promise<void>;
}) {
	const { result, request, rowDigests } = reviewed;
	const queueMode = workOrderQueueMode(receipts);
	const ready = result.rows.filter((row) => {
		const key = rowDigests.get(row.id);
		return (
			key &&
			!row.errors.length &&
			workOrderCanQueue(row.launchDigest, receipts.get(key), queueMode)
		);
	});
	const { numeric, currency } = valueFormat(locale, copy);
	const invalid = result.rows.filter(
		(row) => row.errors.length && !receipts.get(rowDigests.get(row.id) ?? ""),
	);
	const renderTargets = (rows: WorkOrderPreviewRow[]) =>
		rows
			.map(
				(r) =>
					`${r.name} (${r.id === r.name ? "" : `${r.id} · `}AISA ${r.aisa ? "ON" : "OFF"})`,
			)
			.join(", ");
	return (
		<section aria-labelledby="intake-review" className="space-y-5">
			<div className="flex flex-wrap items-baseline justify-between gap-2">
				<h2 id="intake-review" className="font-semibold text-xl">
					{copy.review}
				</h2>
				<p className="text-sm text-zinc-400">
					{result.regionAllowlistActive
						? copy.policyActive
						: copy.policyInactive}
				</p>
			</div>
			{result.rows.length > 1 && (
				<div className="flex flex-wrap items-center gap-3">
					<Button
						type="button"
						aria-describedby="intake-ready"
						onClick={() => void queue(ready)}
						disabled={!canSubmit || working !== undefined || !ready.length}
					>
						{copy.queueReady} ({ready.length})
						{ready.length === 1 && (
							<span aria-hidden="true" className="max-w-44 truncate">
								{" "}
								· {ready[0]?.name}
							</span>
						)}
					</Button>
					<p role="status" className="text-sm text-zinc-400">
						{copy.accepted}{" "}
						{
							result.rows.filter(
								({ id }) =>
									receipts.get(rowDigests.get(id) ?? "")?.status === "accepted",
							).length
						}{" "}
						/ {result.rows.length}
					</p>
					<div id="intake-ready" className="w-full break-words text-sm">
						{ready.length > 0 && (
							<p>
								{copy.ready} · {renderTargets(ready)}
							</p>
						)}
						{invalid.length > 0 && (
							<p className="text-amber-300">
								{copy.excluded} · {renderTargets(invalid)}
							</p>
						)}
					</div>
				</div>
			)}
			<ul className="divide-y divide-zinc-700 rounded-lg border border-zinc-700">
				{result.rows.map((row) => {
					const estimate = row.estimate;
					const minutes =
						estimate?.baseMilliMinutes == null
							? null
							: estimate.baseMilliMinutes / 1000;
					const rate = request.pricing.contractUsdPerBillableMinute;
					const intentDigest = rowDigests.get(row.id);
					const receipt = intentDigest ? receipts.get(intentDigest) : undefined;
					const jobId =
						canSubmit && receipt && "resourceId" in receipt
							? receipt.resourceId
							: undefined;
					const canQueue =
						!row.errors.length &&
						workOrderCanQueue(row.launchDigest, receipt, queueMode);
					const receiptNotice = receiptMessage(receipt, copy);
					return (
						<li
							key={row.id}
							className="grid gap-3 p-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_auto] lg:items-start"
						>
							<div className="min-w-0">
								<h3 className="break-all font-semibold">{row.name}</h3>
								<p className="break-all text-sm text-zinc-400">
									{row.id}
									{!jobId && ` / ${row.template}`}
								</p>
								{!jobId && (
									<p className="mt-2 text-sm text-zinc-300">
										{copy.priority} {numeric(row.priority)} · AISA{" "}
										{row.aisa ? "ON" : "OFF"}
										{row.testLabel && " · test"}
									</p>
								)}
								{!jobId && row.regions.length > 0 && (
									<p className="break-words text-sm text-zinc-400">
										{copy.region} {row.regions.join(", ")}
									</p>
								)}
								{!jobId &&
									row.outputAccess?.map((access) => (
										<p className="mt-1 break-all text-sm" key={access.key}>
											{access.kind} / {access.key} ·{" "}
											<span
												className={
													access.state === "PRIVATE" ||
													access.state === "DEFAULT_PRIVATE"
														? "text-zinc-200"
														: "text-amber-300"
												}
											>
												{copy.access[access.state]}
											</span>
										</p>
									))}
								{receiptNotice && (
									<p className="text-sm text-amber-300">{receiptNotice}</p>
								)}
								{!jobId && row.errors.length > 0 && (
									<ul
										aria-label={copy.error}
										className="mt-1 space-y-1 text-sm text-red-300"
									>
										{[...new Set(row.errors)].map((code) => (
											<li key={code}>
												{Object.hasOwn(copy.security, code)
													? copy.security[code]
													: code}
											</li>
										))}
									</ul>
								)}
							</div>
							{!jobId && (
								<div className="min-w-0">
									<p className="text-sm text-zinc-300">
										{copy.encoding}{" "}
										<strong className="text-zinc-50 tabular-nums">
											{numeric(minutes)}
										</strong>
									</p>
									{rate !== undefined && (
										<p className="text-sm text-zinc-300">
											{copy.baseUsd}{" "}
											<strong className="text-zinc-50 tabular-nums">
												{currency(minutes === null ? null : minutes * rate)}
											</strong>
										</p>
									)}
									{minutes === null && estimate && (
										<details className="text-sm text-amber-300">
											<summary className="cursor-pointer">
												{copy.reason}
											</summary>
											<p>
												{[
													row.durationSeconds == null && copy.duration,
													estimate.weightedOutputFactor === null && copy.weight,
													estimate.codecMultiplier === null && copy.codec,
													estimate.bitrateMultiplier === null && copy.bitrate,
													estimate.passMultiplier === null && copy.pass,
												]
													.filter(Boolean)
													.join(" / ")}
											</p>
										</details>
									)}
									{row.operationCount !== undefined && (
										<details className="mt-1">
											<summary className="cursor-pointer text-sm text-zinc-200">
												{copy.plan}
											</summary>
											<div className="mt-1 space-y-1">
												<p className="text-xs text-zinc-400">
													{copy.operationCount} {numeric(row.operationCount)}
												</p>
												<p className="break-all text-xs text-zinc-400">
													{row.destinations?.join(", ")} · {row.outputPrefix}
												</p>
												<p className="text-xs text-zinc-400">
													{copy.estimateInput} {row.inputCodec ?? copy.unknown}{" "}
													/ {numeric(row.inputBitrateMbps)} Mbps /{" "}
													{numeric(row.durationSeconds)} s
												</p>
												{estimate && (
													<p className="text-xs text-zinc-400">
														{copy.encodeFactors}{" "}
														{[
															estimate.weightedOutputFactor,
															estimate.codecMultiplier,
															estimate.bitrateMultiplier,
															estimate.passMultiplier,
														]
															.map(numeric)
															.join(" × ")}
													</p>
												)}
												{row.warnings.map((warning) => (
													<p
														key={warning}
														className="break-all text-xs text-amber-300"
													>
														{warning}
													</p>
												))}
											</div>
										</details>
									)}
								</div>
							)}
							{jobId ? (
								<Link
									href={`/vod/jobs/${jobId}`}
									className={`justify-self-start text-sm underline underline-offset-4 lg:col-start-3 ${receipt?.status === "accepted" ? "text-emerald-300" : "text-amber-300"}`}
								>
									{receipt && "jobStatus" in receipt
										? `${copy.inspectFailed} (${receipt.jobStatus})`
										: receipt?.status === "quarantined"
											? copy.inspectFailed
											: copy.queued}
								</Link>
							) : (
								<Button
									type="button"
									variant="secondary"
									disabled={!canSubmit || !canQueue || working !== undefined}
									className="justify-self-start"
									onClick={() => void queue([row])}
								>
									{working === row.id ? copy.queuing : copy.queue}
								</Button>
							)}
						</li>
					);
				})}
			</ul>
			<p className="text-xs text-zinc-400">{copy.estimateNote}</p>
			<MonthlyEstimate
				copy={copy}
				locale={locale}
				preview={result}
				pricing={request.pricing}
			/>
			{result.bundles.length > 0 && (
				<section className="space-y-2" aria-labelledby="intake-bundles">
					<h3 id="intake-bundles" className="font-semibold">
						{copy.bundle}
					</h3>
					<ul className="divide-y divide-zinc-800 rounded-lg border border-zinc-700 text-sm">
						{result.bundles.map(({ orderIds, savedBaseMilliMinutes }) => (
							<li key={orderIds.join(",")} className="px-3 py-2">
								<p className="break-words font-medium">{orderIds.join(", ")}</p>
								<p className="text-zinc-300">
									{copy.saved}{" "}
									{numeric(
										savedBaseMilliMinutes === null
											? null
											: savedBaseMilliMinutes / 1000,
									)}
								</p>
							</li>
						))}
					</ul>
					<p className="text-xs text-zinc-400">{copy.bundleNote}</p>
				</section>
			)}
		</section>
	);
}
