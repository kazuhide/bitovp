"use client";

import { ChevronDown, ChevronRight } from "lucide-react";
import { useId, useState } from "react";
import { CopyableId } from "@/components/copyable-id";
import { Badge } from "@/components/ui/badge";
import { HelpOverlay } from "@/components/ui/help-overlay";
import { formatDateTime } from "@/lib/format";
import { useT } from "@/lib/i18n/context";
import {
	type DeliveryOverview,
	deliveryDifference,
} from "@/lib/webhook-delivery";
import { kindLabel } from "./registration-panel";

type Capture = DeliveryOverview["registrations"][number];

function ComparisonRow({ row }: { row: Capture }) {
	const { t } = useT();
	const difference = deliveryDifference(row);
	const manifest =
		row.kind === "manifestFinished" || row.kind === "manifestError";
	return (
		<tr className="grid grid-cols-4 items-end p-2 @2xl:table-row @2xl:p-0">
			<th
				scope="row"
				className="col-span-4 text-left font-normal text-zinc-300 @2xl:px-3 @2xl:py-1.5"
			>
				{kindLabel(row.kind, t)}
				<div className="max-w-44">
					<CopyableId
						value={row.encodingId}
						label={
							manifest ? t("webhookReg.manifestId") : t("jobDetail.encodingId")
						}
					/>
				</div>
			</th>
			<td className="col-span-4 text-left text-zinc-400 @2xl:px-3 @2xl:py-1.5">
				{row.history !== "complete" ? (
					<div>
						{row.history === "partial"
							? t("webhookReg.delivery.partial")
							: t("webhookReg.delivery.unknown")}
					</div>
				) : null}
				{row.capturedAt ? (
					<time dateTime={row.capturedAt}>
						<span aria-hidden="true" className="mr-1 @2xl:hidden">
							{t("webhookReg.delivery.snapshot")}
						</span>
						{formatDateTime(row.capturedAt)}
					</time>
				) : null}
				{row.pollOnly ? (
					<div className="mt-1">
						<Badge tone="neutral">{t("webhookReg.delivery.apiFirst")}</Badge>
					</div>
				) : null}
			</td>
			<td className="pt-2 @2xl:px-3 @2xl:py-1.5">
				<span
					aria-hidden="true"
					className="mb-1 block text-zinc-400 @2xl:hidden"
				>
					FIRED
				</span>
				{row.fired ?? "—"}
			</td>
			<td className="pt-2 @2xl:px-3 @2xl:py-1.5">
				<span
					aria-hidden="true"
					className="mb-1 block text-zinc-400 @2xl:hidden"
				>
					{t("webhookReg.delivery.muted")}
				</span>
				{row.muted ?? "—"}
			</td>
			<td className="pt-2 @2xl:px-3 @2xl:py-1.5">
				<span
					aria-hidden="true"
					className="mb-1 block text-zinc-400 @2xl:hidden"
				>
					{t("webhookReg.delivery.signedTriggers")}
				</span>
				{row.verified ?? "—"}
			</td>
			<td className="pt-2 @2xl:px-3 @2xl:py-1.5">
				<span
					aria-hidden="true"
					className="mb-1 block text-zinc-400 @2xl:hidden"
				>
					{t("webhookReg.delivery.difference")}
				</span>
				{difference === null ? (
					"—"
				) : difference === 0 ? (
					0
				) : (
					<Badge tone="warn">
						{difference > 0 ? "+" : ""}
						{difference}
					</Badge>
				)}
			</td>
		</tr>
	);
}

export function DeliveryComparison({ rows }: { rows: Capture[] }) {
	const { t } = useT();
	const [open, setOpen] = useState(false);
	const id = useId();
	const title = t("webhookReg.delivery.comparison");
	if (!rows.length)
		return (
			<p className="text-xs text-zinc-400">
				{t("webhookReg.delivery.emptyComparison")}
			</p>
		);
	const compared = rows.map(deliveryDifference).filter((d) => d !== null);
	const differences = compared.filter((d) => d !== 0).length;
	const polls = rows.filter((row) => row.pollOnly === true).length;
	const Icon = open ? ChevronDown : ChevronRight;
	return (
		<div className="border-zinc-800 border-t pt-2">
			<div className="flex items-center gap-2">
				<button
					type="button"
					aria-expanded={open}
					aria-controls={id}
					className="flex min-h-8 flex-wrap items-center gap-2 rounded text-left font-medium text-xs text-zinc-200 hover:text-emerald-300 focus-visible:outline-2 focus-visible:outline-emerald-500"
					onClick={() => setOpen(!open)}
				>
					<Icon className="size-4" aria-hidden="true" />
					{title}
					<span className="text-zinc-400 tabular-nums">
						{t("webhookReg.delivery.coverage", {
							compared: compared.length,
							total: rows.length,
						})}
					</span>
					{differences > 0 ? (
						<Badge tone="warn">
							{t("webhookReg.delivery.gapCount", { count: differences })}
						</Badge>
					) : null}
					{polls > 0 ? (
						<Badge>
							{t("webhookReg.delivery.pollCount", { count: polls })}
						</Badge>
					) : null}
				</button>
				<HelpOverlay labelFor={title}>
					{t("webhookReg.delivery.comparisonHint")}
				</HelpOverlay>
			</div>
			<div
				id={id}
				hidden={!open}
				className="mt-2 max-h-80 overflow-auto rounded-md border border-zinc-800"
			>
				{open ? (
					<table
						aria-label={title}
						className="w-full table-fixed text-right text-xs text-zinc-300 tabular-nums @2xl:table-auto"
					>
						<thead className="sr-only z-10 bg-zinc-950 @2xl:not-sr-only @2xl:sticky @2xl:top-0">
							<tr className="border-zinc-800 border-b text-zinc-400">
								<th scope="col" className="px-3 py-2 text-left font-medium">
									{t("webhookReg.colKind")}
								</th>
								<th scope="col" className="px-3 py-2 text-left font-medium">
									{t("webhookReg.delivery.snapshot")}
								</th>
								<th scope="col" className="px-3 py-2 font-medium">
									FIRED
								</th>
								<th scope="col" className="px-3 py-2 font-medium">
									{t("webhookReg.delivery.muted")}
								</th>
								<th scope="col" className="px-3 py-2 font-medium">
									{t("webhookReg.delivery.signedTriggers")}
								</th>
								<th scope="col" className="px-3 py-2 font-medium">
									{t("webhookReg.delivery.difference")}
								</th>
							</tr>
						</thead>
						<tbody className="block divide-y divide-zinc-800/70 @2xl:table-row-group">
							{rows.map((row) => (
								<ComparisonRow key={row.id} row={row} />
							))}
						</tbody>
					</table>
				) : null}
			</div>
		</div>
	);
}
