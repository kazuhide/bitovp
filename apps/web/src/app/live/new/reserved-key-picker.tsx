"use client";
import { useLayoutEffect, useRef, useState } from "react";
import { type SendAccess, useSendOperator } from "@/app/live/[id]/send-access";
import { inspectKey } from "@/app/live/[id]/stream-key-metadata";
import { Button } from "@/components/ui/button";
import { Input, SelectNative } from "@/components/ui/input";
import { apiFetch } from "@/lib/api";
import { useT } from "@/lib/i18n/context";
import type { PageDto } from "@/lib/infrastructure/schemas";
import type { StreamKeyDto } from "@/lib/live-runtime/schemas";
import type { LiveStaticIngestPoint } from "./build-live-plan";
import { isAvailable, isKeyId } from "./static-key-choice";

type Props = {
	account: string;
	accountLabel?: string;
	point: LiveStaticIngestPoint;
	index: number;
	others: string[];
	onChoose: (id: string) => void;
	name?: string;
};
const limit = 20;

export function ReservedKeyPicker(props: Props) {
	const { t } = useT();
	const access = useSendOperator();
	if (!access)
		return <p className="text-sm text-zinc-400">{t("liveKeys.waiting")}</p>;
	return (
		<Picker
			key={JSON.stringify([access.scope, props.account, props.index])}
			{...props}
			access={access}
		/>
	);
}

function Picker({
	account,
	accountLabel,
	index,
	point,
	others,
	name,
	onChoose,
	access,
}: Props & { access: SendAccess }) {
	const { t } = useT();
	const [page, setPage] = useState<PageDto<StreamKeyDto>>();
	const [failed, setFailed] = useState(false);
	const [offset, setOffset] = useState(0);
	const [refresh, setRefresh] = useState(0);
	const [search, setSearch] = useState("");
	const [draft, setDraft] = useState("");
	const [pending, setPending] = useState(false);
	const [uncertain, setUncertain] = useState(false);
	const operation = useRef<AbortController | null>(null);
	const latest = useRef({ onChoose, others });
	useLayoutEffect(() => {
		latest.current = { onChoose, others };
	});
	// biome-ignore lint/correctness/useExhaustiveDependencies: Row replacement invalidates the prior reservation request even at the same index.
	useLayoutEffect(() => {
		setPending(false);
		return () => {
			operation.current?.abort();
			operation.current = null;
		};
	}, [point]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: Refresh after a reservation or explicit retry even on the same page.
	useLayoutEffect(() => {
		const controller = new AbortController();
		setPage(undefined);
		setFailed(false);
		const query = new URLSearchParams({
			bitmovinAccountId: account,
			type: "RESERVED",
			limit: String(limit),
			offset: String(offset),
		});
		apiFetch<PageDto<StreamKeyDto>>(`/api/live/stream-keys?${query}`, {
			cache: "no-store",
			signal: controller.signal,
		})
			.then((result) => {
				if (!Array.isArray(result.items)) throw new Error();
				if (!controller.signal.aborted)
					setPage({
						...result,
						items: result.items.map(
							({
								id,
								name,
								type,
								status,
								assignedEncodingId,
								assignedIngestPointId,
							}) => ({
								id,
								name,
								type,
								status,
								assignedEncodingId,
								assignedIngestPointId,
							}),
						),
					});
			})
			.catch(() => {
				if (!controller.signal.aborted) setFailed(true);
			});
		return () => controller.abort();
	}, [account, offset, refresh]);
	const valid =
		draft.trim().length > 0 &&
		draft.trim().length <= 256 &&
		!/\p{Cc}/u.test(draft);
	async function reserve() {
		if (!valid || operation.current || !access.current()) return;
		const controller = new AbortController();
		operation.current = controller;
		const { signal } = controller;
		const current = () =>
			!signal.aborted && operation.current === controller && access.current();
		setPending(true);
		setUncertain(false);
		try {
			const saved = await apiFetch<StreamKeyDto>("/api/live/stream-keys", {
				method: "POST",
				signal,
				cache: "no-store",
				body: JSON.stringify({
					mode: "reserveForLive",
					bitmovinAccountId: account,
					name: draft.trim(),
				}),
			});
			if (!current()) return;
			if (!isKeyId(saved.id) || saved.type !== "RESERVED") throw new Error();
			const confirmation = await inspectKey(account, saved.id, signal);
			if (!confirmation.ok) throw new Error();
			const row: StreamKeyDto = await confirmation.json();
			if (!current()) return;
			if (
				row.id !== saved.id ||
				!isAvailable(row) ||
				latest.current.others.includes(row.id.toLowerCase())
			)
				throw new Error();
			latest.current.onChoose(row.id);
			setDraft("");
		} catch {
			if (current()) setUncertain(true);
		} finally {
			if (current()) {
				operation.current = null;
				setPending(false);
				setRefresh((v) => v + 1);
			}
		}
	}
	const selected = point.streamKeyId.toLowerCase();
	const visible =
		page?.items.filter(
			(row) =>
				isKeyId(row.id) &&
				[row.name, row.id].some((v) =>
					v?.toLowerCase().includes(search.trim().toLowerCase()),
				),
		) ?? [];
	const pointName = point.name || String(index + 1);
	return (
		<div className="grid min-w-0 gap-2 text-sm">
			<Input
				type="search"
				value={search}
				onChange={(e) => setSearch(e.target.value)}
				aria-label={t("liveKeys.search")}
				placeholder={t("liveKeys.search")}
			/>
			<SelectNative
				id={`lw-rr-skid-${index}`}
				aria-label={`${pointName} · ${t("liveKeys.choose")}`}
				disabled={pending}
				value={selected}
				onChange={(event) => onChoose(event.target.value)}
			>
				<option value="">{t("liveKeys.choose")}</option>
				{selected &&
				!visible.some((row) => row.id.toLowerCase() === selected) ? (
					<option value={selected}>
						{name} …{selected.slice(-6)}
					</option>
				) : null}
				{visible.map((row) => {
					const id = row.id.toLowerCase();
					const duplicate = others.includes(id);
					const reason = duplicate
						? t("liveKeys.selected")
						: isAvailable(row)
							? t("liveKeys.free")
							: row.status === "ASSIGNED" ||
									row.assignedEncodingId ||
									row.assignedIngestPointId
								? t("liveKeys.used")
								: t("liveKeys.unknown");
					return (
						<option
							key={id}
							value={id}
							disabled={duplicate || !isAvailable(row)}
						>
							{row.name} …{id.slice(-6)} · {reason}
						</option>
					);
				})}
			</SelectNative>
			{selected && <code className="break-all text-xs">{selected}</code>}
			{failed ? (
				<p role="alert">
					{t("liveKeys.failed")}{" "}
					<button
						type="button"
						className="underline"
						onClick={() => setRefresh((v) => v + 1)}
					>
						{t("common.retry")}
					</button>
				</p>
			) : !page ? (
				<p role="status">{t("common.loading")}</p>
			) : !visible.length ? (
				<p>{page.items.length ? t("liveKeys.noMatch") : t("liveKeys.none")}</p>
			) : null}
			<div className="flex flex-wrap gap-2">
				{offset > 0 && (
					<Button
						variant="secondary"
						size="sm"
						onClick={() => setOffset((v) => v - limit)}
					>
						{t("liveKeys.previous")}
					</Button>
				)}
				{page &&
					(typeof page.totalCount === "number"
						? offset + limit < page.totalCount
						: page.items.length === limit) && (
						<Button
							size="sm"
							variant="secondary"
							onClick={() => setOffset((v) => v + limit)}
						>
							{t("liveKeys.next")}
						</Button>
					)}
			</div>
			<details>
				<summary className="cursor-pointer font-medium text-emerald-400">
					{t("liveKeys.new")}
				</summary>
				<div className="mt-2 space-y-2">
					<p className="break-all">
						{accountLabel ?? account} · {pointName}
					</p>
					<p className="text-xs text-zinc-400">{t("liveKeys.stays")}</p>
					<Input
						disabled={pending}
						value={draft}
						aria-label={t("liveKeys.name")}
						placeholder={t("liveKeys.name")}
						maxLength={256}
						onChange={(e) => setDraft(e.target.value)}
					/>
					<Button
						variant="secondary"
						size="sm"
						disabled={!valid || pending}
						onClick={() => void reserve()}
					>
						{t("liveKeys.create")}
					</Button>
					{uncertain ? <p role="alert">{t("liveKeys.check")}</p> : null}
				</div>
			</details>
			{selected || uncertain ? (
				<a
					href="/settings/live"
					target="_blank"
					rel="noreferrer"
					className="text-xs underline"
				>
					{t("liveKeys.manage")}
				</a>
			) : null}
		</div>
	);
}
