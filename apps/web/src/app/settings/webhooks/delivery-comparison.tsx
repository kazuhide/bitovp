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
	type DirectManifest,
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
					{t("webhookReg.delivery.fired")}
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
					<Badge>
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
	const history = rows.filter((row) => row.kind !== "liveManifestReady");
	const direct = rows.filter((row) => row.kind === "liveManifestReady");
	const compared = history.map(deliveryDifference).filter((d) => d !== null);
	const differences = compared.filter((d) => d !== 0).length;
	const polls = history.filter((row) => row.pollOnly === true).length;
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
					{history.length ? (
						<span className="text-zinc-400 tabular-nums">
							{t("webhookReg.delivery.coverage", {
								compared: compared.length,
								total: history.length,
							})}
						</span>
					) : null}
					{direct.length ? (
						<Badge>
							{t("webhookReg.delivery.directCount", { count: direct.length })}
						</Badge>
					) : null}
					{differences > 0 ? (
						<Badge>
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
			<div id={id} hidden={!open} className="mt-2 space-y-3">
				{open && history.length ? (
					<HistoryTable rows={history} title={title} />
				) : null}
				{open && direct.length ? <DirectManifests rows={direct} /> : null}
			</div>
		</div>
	);
}

function HistoryTable({ rows, title }: { rows: Capture[]; title: string }) {
	const { t } = useT();
	return (
		<div className="max-h-80 overflow-auto rounded-md border border-zinc-800">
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
							{t("webhookReg.delivery.fired")}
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
		</div>
	);
}

function ManifestReceipt({
	manifest,
	complete,
}: {
	manifest: DirectManifest;
	complete: boolean;
}) {
	const { t } = useT();
	return (
		<li className="grid grid-cols-2 items-center gap-2 py-1.5 @2xl:grid-cols-3">
			<div className="col-span-2 flex min-w-0 flex-wrap items-center gap-x-1 @2xl:col-span-1">
				<span>{manifest.format ?? t("webhookReg.delivery.formatUnknown")}</span>
				<div className="min-w-0 max-w-44">
					<CopyableId value={manifest.id} label={t("webhookReg.manifestId")} />
				</div>
				{!manifest.expected ? (
					<Badge>{t("webhookReg.delivery.unmatched")}</Badge>
				) : null}
			</div>
			{manifest.receivedAt ? (
				<>
					<div>
						<span className="block text-zinc-400">
							{t("webhookReg.delivery.signedReceipt")}
						</span>
						<time dateTime={manifest.receivedAt}>
							{formatDateTime(manifest.receivedAt)}
						</time>
					</div>
					{manifest.processedAt ? (
						<div>
							<span className="block text-zinc-400">
								{t("webhookReg.delivery.processed")}
							</span>
							<time dateTime={manifest.processedAt}>
								{formatDateTime(manifest.processedAt)}
							</time>
						</div>
					) : (
						<span className="text-zinc-400">
							{t("webhookReg.delivery.pending")}
						</span>
					)}
				</>
			) : (
				<span className="col-span-2 text-zinc-400">
					{complete
						? t("webhookReg.delivery.noReceipt")
						: t("webhookReg.delivery.unconfirmed")}
				</span>
			)}
		</li>
	);
}

function DirectManifests({ rows }: { rows: Capture[] }) {
	const { t } = useT();
	const id = useId();
	const title = t("webhookReg.liveManifestReady");
	return (
		<section
			aria-labelledby={id}
			className="text-xs text-zinc-300 tabular-nums"
		>
			<div className="mb-2 flex items-center gap-2">
				<h3 id={id} className="font-medium text-zinc-200">
					{title}
				</h3>
				<HelpOverlay labelFor={title}>
					{t("webhookReg.delivery.directHint")}
				</HelpOverlay>
			</div>
			<ul className="max-h-80 divide-y divide-zinc-800 overflow-auto rounded-md border border-zinc-800">
				{rows.map(({ id, encodingId, direct }) => (
					<li key={id}>
						<div className="flex flex-wrap items-center gap-1 bg-zinc-950 px-3 py-1.5">
							{t("jobDetail.encodingId")}
							<CopyableId
								value={encodingId}
								label={t("jobDetail.encodingId")}
							/>
							{direct && !direct.complete ? (
								<Badge>{t("webhookReg.delivery.partialDirect")}</Badge>
							) : null}
						</div>
						{direct?.manifests.length ? (
							<ul className="divide-y divide-zinc-800/70 px-3">
								{direct.manifests.map((manifest) => (
									<ManifestReceipt
										key={manifest.id}
										manifest={manifest}
										complete={direct.complete}
									/>
								))}
							</ul>
						) : (
							<p className="px-3 py-2 text-zinc-400">
								{t("webhookReg.delivery.noManifests")}
							</p>
						)}
					</li>
				))}
			</ul>
		</section>
	);
}
