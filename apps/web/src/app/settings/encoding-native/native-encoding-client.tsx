"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useId, useState } from "react";
import { CopyableId } from "@/components/copyable-id";
import { Button } from "@/components/ui/button";
import { SelectNative } from "@/components/ui/input";
import { apiFetch } from "@/lib/api";
import {
	type EncodingCatalogueKind,
	encodingCatalogueDiagnostic,
	encodingCatalogueKinds,
	encodingCatalogueProtocols,
} from "@/lib/encoding-catalogue";
import { formatBitrate, formatDateTime } from "@/lib/format";
import { useT } from "@/lib/i18n/context";
import type { NativeOperationReceipt } from "@/lib/native-account-operations";
import {
	NativeEncodingHeader,
	NativeLoadFailure,
	useNativeOperationIdentity,
} from "./native-encoding-ui";
import {
	findGroupAction,
	type NativeOperationGroup,
	nativeOperationGroup,
	nativeOperationHref,
	nativeResourceDeletion,
} from "./native-operation-groups";

type TemplateType = "" | "VOD" | "LIVE";
type Target = {
	kind: EncodingCatalogueKind;
	bitmovinAccountId: string;
	protocol?: string;
};
type Account = { id: string; label: string };
type Item = {
	id: string;
	name?: string;
	type?: "VOD" | "LIVE";
	resourceType?: string;
	status?: "STOPPED" | "STARTED" | "ERROR";
	createdAt?: string;
	modifiedAt?: string;
	inputId?: string;
	outputCount?: number;
	cloudRegion?: string;
	bitrateBps?: number;
	width?: number;
	height?: number;
	frameRate?: number;
	encodingMode?: string;
	presetConfiguration?: string;
	slices?: number;
	accessUnitDelimiter?: boolean;
	bPyramid?: boolean;
	sampleRateHz?: number;
};
type Page = { offset: number; totalCount: number; items: Item[] };
const kindLabels = {
	templates: "encodingNative.templates",
	"watch-folders": "encodingNative.watchFolders",
	inputs: "encodingNative.inputs",
	outputs: "encodingNative.outputs",
	codecs: "encodingNative.codecs",
	"video-codecs": "encodingNative.videoCodecs",
	"audio-codecs": "encodingNative.audioCodecs",
	"subtitle-codecs": "encodingNative.subtitleCodecs",
	filters: "encodingNative.filters",
} as const;
const defaultProtocol: Partial<Record<EncodingCatalogueKind, string>> = {
	inputs: "s3",
	outputs: "s3",
	"video-codecs": "h264",
	"audio-codecs": "aac",
	"subtitle-codecs": "webvtt",
};

function createAction(
	group: NativeOperationGroup,
	protocol: string | undefined,
) {
	switch (group) {
		case "templates":
			return "create-template";
		case "watch-folders":
			return "create-watch-folder";
		case "filters":
			return protocol === "azure-speech-to-captions"
				? "create-azure-captions"
				: undefined;
		case "inputs":
			return protocol === "direct-file-upload"
				? "create-direct-upload"
				: findGroupAction(group, `create-${protocol}-input`);
		case "outputs":
			return findGroupAction(group, `create-${protocol}-output`);
		default:
			return undefined;
	}
}

export function NativeEncodingClient() {
	const { t } = useT();
	const { identity, canSubmit } = useNativeOperationIdentity();
	const fieldId = useId();
	const [accountId, setAccountId] = useState<string>();
	const [kind, setKind] = useState<EncodingCatalogueKind>("templates");
	const [type, setType] = useState<TemplateType>("");
	const [protocol, setProtocol] = useState("");
	const [offsets, setOffsets] = useState([0]);
	const [selected, setSelected] = useState<string>();
	const offset = offsets.at(-1) ?? 0;
	const accounts = useQuery({
		queryKey: ["bitmovin-accounts"],
		queryFn: ({ signal }) =>
			apiFetch<Account[]>("/api/bitmovin-accounts", { signal }),
	});
	const activeId = accountId ?? accounts.data?.[0]?.id ?? "";
	const accountReady =
		accounts.isSuccess &&
		accounts.data.some((account) => account.id === activeId);
	const options = encodingCatalogueProtocols[kind];
	const storage = kind === "inputs" || kind === "outputs";
	const params: Target = {
		kind,
		bitmovinAccountId: activeId,
		...(options && protocol && { protocol }),
	};
	const list = useQuery({
		queryKey: ["encoding-native", params, type, offset],
		queryFn: ({ signal }) =>
			apiFetch<Page>(
				`/api/encoding-native?${new URLSearchParams({
					...params,
					offset: String(offset),
					...(kind === "templates" && type ? { type } : {}),
				})}`,
				{ signal },
			),
		enabled: accountReady,
		retry: false,
		refetchOnWindowFocus: false,
	});

	function moveTo(next: number[]) {
		setOffsets(next);
		setSelected(undefined);
	}

	const page = list.data;
	const operationGroup = nativeOperationGroup(kind);
	const createOperation =
		operationGroup && createAction(operationGroup, params.protocol);
	const history = useQuery({
		queryKey: ["native-operations", identity, activeId],
		queryFn: ({ signal }) =>
			apiFetch<{ rows: NativeOperationReceipt[] }>(
				`/api/encoding-native/operations?${new URLSearchParams({ bitmovinAccountId: activeId })}`,
				{ signal },
			),
		enabled: canSubmit && accountReady && !!operationGroup && !!selected,
	});
	const end = page ? page.offset + page.items.length : offset;
	return (
		<section className="min-w-0 max-w-5xl space-y-4">
			<NativeEncodingHeader root title={t("encodingNative.title")} />
			<nav className="flex flex-wrap gap-x-4 gap-y-2 text-emerald-400 text-sm">
				<Link
					href="/settings/encoding-native/operations"
					className="underline underline-offset-4"
				>
					{t("encodingNative.operations")}
				</Link>
				<Link
					href="/settings/encoding-native/statistics"
					className="underline underline-offset-4"
				>
					{t("encodingStatistics.title")}
				</Link>
				<Link
					href="/settings/encoding-native/codecs"
					className="underline underline-offset-4"
				>
					{t("encodingNative.codecConfigurations")}
				</Link>
				<Link
					href="/settings/encoding-native/manifests"
					className="underline underline-offset-4"
				>
					{t("jobDetail.manifests")}
				</Link>
			</nav>
			{accounts.isError ? (
				<NativeLoadFailure
					message={t("errorDefinitions.accountsFailed")}
					error={accounts.error}
					pending={accounts.isFetching}
					reload={() => void accounts.refetch()}
				/>
			) : accounts.isPending ? (
				<Loading />
			) : accounts.data.length === 0 ? (
				<Link
					href="/settings/bitmovin"
					className="inline-flex min-h-11 items-center text-emerald-400 text-sm underline underline-offset-4"
				>
					{t("errorDefinitions.addAccount")}
				</Link>
			) : (
				<>
					<div className="grid gap-3 text-sm text-zinc-400 sm:grid-cols-3">
						<label htmlFor={`${fieldId}-account`} className="min-w-0 space-y-1">
							<span>{t("errorDefinitions.account")}</span>
							<SelectNative
								id={`${fieldId}-account`}
								value={accountReady ? activeId : ""}
								onChange={(event) => {
									setAccountId(event.target.value);
									moveTo([0]);
								}}
							>
								<option value="" disabled>
									{t("errorDefinitions.chooseAccount")}
								</option>
								{accounts.data.map((account) => (
									<option key={account.id} value={account.id}>
										{account.label}
									</option>
								))}
							</SelectNative>
						</label>
						<label
							htmlFor={`${fieldId}-resource`}
							className="min-w-0 space-y-1"
						>
							<span>{t("encodingNative.resource")}</span>
							<SelectNative
								id={`${fieldId}-resource`}
								value={kind}
								onChange={(event) => {
									const next = encodingCatalogueKinds.find(
										(value) => value === event.target.value,
									);
									if (!next) return;
									setKind(next);
									setType("");
									setProtocol(defaultProtocol[next] ?? "");
									moveTo([0]);
								}}
							>
								{encodingCatalogueKinds.map((value) => (
									<option key={value} value={value}>
										{t(kindLabels[value])}
									</option>
								))}
							</SelectNative>
						</label>
						{kind === "templates" && (
							<label
								htmlFor={`${fieldId}-template-type`}
								className="min-w-0 space-y-1"
							>
								<span>{t("encodingNative.templateType")}</span>
								<SelectNative
									id={`${fieldId}-template-type`}
									value={type}
									onChange={(event) => {
										const next = event.target.value;
										setType(next === "VOD" || next === "LIVE" ? next : "");
										moveTo([0]);
									}}
								>
									<option value="">{t("encodingNative.allTypes")}</option>
									<option value="VOD">VOD</option>
									<option value="LIVE">Live</option>
								</SelectNative>
							</label>
						)}
						{options && (
							<label
								htmlFor={`${fieldId}-protocol`}
								className="min-w-0 space-y-1"
							>
								<span>
									{t(
										storage
											? "encodingNative.protocol"
											: "encodingNative.configType",
									)}
								</span>
								<SelectNative
									id={`${fieldId}-protocol`}
									value={protocol}
									onChange={(event) => {
										setProtocol(event.target.value);
										moveTo([0]);
									}}
								>
									{(storage || kind === "filters") && (
										<option value="">{t("encodingNative.allTypes")}</option>
									)}
									{Object.entries(options).map(([value, label]) => (
										<option key={value} value={value}>
											{label}
										</option>
									))}
								</SelectNative>
							</label>
						)}
					</div>
					{canSubmit && accountReady && operationGroup && (
						<Link
							href={nativeOperationHref({
								account: activeId,
								group: operationGroup,
								action: createOperation,
							})}
							className="inline-flex min-h-9 items-center rounded-md border border-zinc-700 bg-zinc-900 px-4 text-sm text-zinc-200 hover:bg-zinc-800 focus-visible:outline-2 focus-visible:outline-emerald-500"
						>
							{t(
								createOperation
									? "encodingNative.createResource"
									: "encodingNative.resourceOperations",
							)}
						</Link>
					)}
					{!accountReady ? (
						<p role="status" className="text-sm text-zinc-400">
							{t("errorDefinitions.accountUnavailable")}
						</p>
					) : list.isError ? (
						<NativeLoadFailure
							message={t("encodingNative.loadFailed")}
							error={list.error}
							pending={list.isFetching}
							reload={() => void list.refetch()}
						/>
					) : page ? (
						page.items.length === 0 ? (
							<p role="status" className="text-sm text-zinc-400">
								{t("encodingNative.empty")}
							</p>
						) : (
							<ul className="divide-y divide-zinc-800 rounded-md border border-zinc-800">
								{page.items.map((item) => (
									<li key={item.id} className="min-w-0">
										<button
											type="button"
											aria-expanded={selected === item.id}
											aria-controls={
												selected === item.id
													? `encoding-resource-${item.id}`
													: undefined
											}
											className="flex min-h-11 w-full flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2 text-left text-sm text-zinc-100 hover:bg-zinc-800 focus-visible:outline-2 focus-visible:outline-emerald-500"
											onClick={() =>
												setSelected(selected === item.id ? undefined : item.id)
											}
										>
											<span className="min-w-0 wrap-anywhere">
												{item.name ?? item.id}
											</span>
											<span className="flex shrink-0 items-center gap-3 text-zinc-400">
												<ResourceClassification item={item} />
												{t("encodingNative.details")}
											</span>
										</button>
										{selected === item.id && (
											<ResourceDetail
												target={params}
												id={item.id}
												history={
													canSubmit && history.isSuccess
														? history.data.rows
														: undefined
												}
											/>
										)}
									</li>
								))}
							</ul>
						)
					) : (
						<Loading />
					)}
					{accountReady &&
						(offsets.length > 1 || (page && end < page.totalCount)) && (
							<nav
								aria-label={t("encodingNative.pagination")}
								className="flex flex-wrap items-center gap-2 text-sm text-zinc-400"
							>
								<Button
									variant="secondary"
									size="sm"
									disabled={offsets.length === 1}
									onClick={() => moveTo(offsets.slice(0, -1))}
								>
									{t("providerResources.previous")}
								</Button>
								{page && page.items.length > 0 && (
									<span>
										{t("encodingNative.range", {
											start: page.offset + 1,
											end,
											total: page.totalCount,
										})}
									</span>
								)}
								<Button
									variant="secondary"
									size="sm"
									disabled={!page || list.isError || end >= page.totalCount}
									onClick={() => moveTo([...offsets, end])}
								>
									{t("providerResources.next")}
								</Button>
							</nav>
						)}
				</>
			)}
		</section>
	);
}

function ResourceClassification({ item }: { item: Item }) {
	const { t } = useT();
	if (item.type) return item.type === "VOD" ? "VOD" : "Live";
	if (item.resourceType) return item.resourceType;
	return item.status ? t(`encodingNative.status.${item.status}`) : null;
}

function ResourceDetail({
	target,
	id,
	history,
}: {
	target: Target;
	id: string;
	history?: readonly NativeOperationReceipt[];
}) {
	const { t } = useT();
	const detail = useQuery({
		queryKey: ["encoding-native-detail", target, id],
		queryFn: ({ signal }) =>
			apiFetch<{ item: Item }>(
				`/api/encoding-native?${new URLSearchParams({ ...target, id })}`,
				{ signal },
			),
		retry: false,
		refetchOnWindowFocus: false,
	});
	const item = detail.data?.item;
	const view = encodingCatalogueDiagnostic(target.kind, target.protocol);
	const deletion =
		item?.id === id &&
		!detail.isError &&
		history
			?.flatMap((receipt) => {
				if (receipt.providerId !== id) return [];
				const target = nativeResourceDeletion(receipt, history);
				return target ? [target] : [];
			})
			.find((candidate) => candidate.group === target.kind);
	return (
		<div
			id={`encoding-resource-${id}`}
			className="space-y-3 border-t border-zinc-800 px-3 py-3"
		>
			{detail.isError ? (
				<NativeLoadFailure
					message={t("encodingNative.detailFailed")}
					error={detail.error}
					pending={detail.isFetching}
					reload={() => void detail.refetch()}
				/>
			) : item ? (
				<dl className="grid gap-x-5 gap-y-1 text-sm text-zinc-300 sm:grid-cols-[max-content_minmax(0,1fr)]">
					<dt>{t("uiX.idNoun")}</dt>
					<dd>
						<CopyableId value={item.id} />
					</dd>
					{(item.type || item.status || item.resourceType) && (
						<>
							<dt>
								{t(
									item.type
										? "encodingNative.templateType"
										: item.status
											? "encodingNative.statusLabel"
											: "encodingNative.configType",
								)}
							</dt>
							<dd>
								<ResourceClassification item={item} />
							</dd>
						</>
					)}
					{item.createdAt && (
						<>
							<dt>{t("encodingNative.created")}</dt>
							<dd>{formatDateTime(item.createdAt)}</dd>
						</>
					)}
					{item.modifiedAt && (
						<>
							<dt>{t("encodingNative.modified")}</dt>
							<dd>{formatDateTime(item.modifiedAt)}</dd>
						</>
					)}
					{item.cloudRegion && (
						<>
							<dt>{t("encodingNative.region")}</dt>
							<dd>{item.cloudRegion}</dd>
						</>
					)}
					{item.bitrateBps !== undefined && (
						<>
							<dt>{t("encodingNative.bitrate")}</dt>
							<dd>{formatBitrate(item.bitrateBps)}</dd>
						</>
					)}
					{item.width !== undefined && item.height !== undefined && (
						<>
							<dt>{t("encodingNative.resolution")}</dt>
							<dd>
								{item.width} × {item.height}
							</dd>
						</>
					)}
					{item.frameRate !== undefined && (
						<>
							<dt>{t("encodingNative.frameRate")}</dt>
							<dd>{item.frameRate} fps</dd>
						</>
					)}
					{item.encodingMode && (
						<>
							<dt>{t("wizard.encodingMode")}</dt>
							<dd>{item.encodingMode}</dd>
						</>
					)}
					{item.presetConfiguration && (
						<>
							<dt>{t("wizard.presetConfiguration")}</dt>
							<dd>{item.presetConfiguration}</dd>
						</>
					)}
					{item.slices !== undefined && (
						<>
							<dt>{t("wizard.slices")}</dt>
							<dd>{item.slices}</dd>
						</>
					)}
					{item.accessUnitDelimiter !== undefined && (
						<>
							<dt>{t("encodingNative.accessUnitDelimiter")}</dt>
							<dd>
								{t(
									item.accessUnitDelimiter
										? "encodingNative.on"
										: "encodingNative.off",
								)}
							</dd>
						</>
					)}
					{item.bPyramid !== undefined && (
						<>
							<dt>{t("encodingNative.bPyramid")}</dt>
							<dd>
								{t(item.bPyramid ? "encodingNative.on" : "encodingNative.off")}
							</dd>
						</>
					)}
					{item.sampleRateHz !== undefined && (
						<>
							<dt>{t("encodingNative.sampleRate")}</dt>
							<dd>{item.sampleRateHz} Hz</dd>
						</>
					)}
					{item.inputId && (
						<>
							<dt>{t("encodingNative.inputId")}</dt>
							<dd>
								<CopyableId value={item.inputId} />
							</dd>
						</>
					)}
					{item.outputCount !== undefined && (
						<>
							<dt>{t("encodingNative.outputCount")}</dt>
							<dd>{item.outputCount}</dd>
						</>
					)}
				</dl>
			) : (
				<Loading />
			)}
			{deletion && (
				<Link
					href={nativeOperationHref({
						...deletion,
						account: target.bitmovinAccountId,
					})}
					className="inline-flex min-h-8 items-center rounded-md border border-red-900/60 bg-red-950/40 px-3 text-red-300 text-xs hover:bg-red-900/40 focus-visible:outline-2 focus-visible:outline-red-400"
				>
					{t("encodingNative.reviewDeletion")}
				</Link>
			)}
			{item && !detail.isError && view && (
				<ResourceDiagnostic target={target} id={id} view={view} />
			)}
		</div>
	);
}

function ResourceDiagnostic({
	target,
	id,
	view,
}: {
	target: Target;
	id: string;
	view: "metadata" | "type";
}) {
	const { t } = useT();
	const [opened, setOpened] = useState(false);
	const result = useQuery({
		queryKey: ["encoding-native-diagnostic", target, id, view],
		queryFn: ({ signal }) =>
			apiFetch<{ keyCount?: number; resourceType?: string }>(
				`/api/encoding-native?${new URLSearchParams({ ...target, id, view })}`,
				{ signal },
			),
		enabled: opened,
		retry: false,
		refetchOnWindowFocus: false,
	});
	if (!opened) {
		return (
			<Button variant="secondary" size="sm" onClick={() => setOpened(true)}>
				{t(
					view === "metadata"
						? "encodingNative.metadata"
						: "encodingNative.typeCheck",
				)}
			</Button>
		);
	}
	if (result.isPending) return <Loading />;
	if (result.isError) {
		return (
			<NativeLoadFailure
				message={t("encodingNative.detailFailed")}
				error={result.error}
				pending={result.isFetching}
				reload={() => void result.refetch()}
			/>
		);
	}
	return (
		<dl
			aria-live="polite"
			className="flex flex-wrap gap-x-4 text-sm text-zinc-300"
		>
			<dt>
				{t(
					view === "metadata"
						? "encodingNative.metadataFields"
						: "encodingNative.configType",
				)}
			</dt>
			<dd>
				{view === "metadata" ? result.data.keyCount : result.data.resourceType}
			</dd>
		</dl>
	);
}

function Loading() {
	const { t } = useT();
	return (
		<p role="status" className="text-sm text-zinc-400">
			{t("common.loading")}
		</p>
	);
}
