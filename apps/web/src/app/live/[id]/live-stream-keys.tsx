"use client";

import type { LiveInput } from "@bitovp/core";
import Link from "next/link";
import { type RefObject, useEffect, useEffectEvent, useState } from "react";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n/context";
import type { CurrentTarget } from "./current-send-target";
import {
	type Assistance,
	ExternalTestSendPanel,
} from "./external-test-send-panel";
import { GuardedCopy } from "./guarded-copy";
import { ProtectedStreamKey } from "./protected-stream-key";
import type { SendAccess } from "./send-access";
import {
	type AssignedPoints,
	checkBindings,
	type KeyCheck,
} from "./stream-key-metadata";

type Props = {
	airing: Extract<CurrentTarget, { state: "ready" }>;
	access: SendAccess;
	assignedPoints?: AssignedPoints;
	points: NonNullable<
		Extract<LiveInput, { kind: "REDUNDANT_RTMP" }>["staticIngestPoints"]
	>;
	assist: Assistance;
	retryDeadline: RefObject<number>;
};

const delays = [2000, 4000, 8000, 16000];

/** One instance belongs to one principal, account, airing and set of point
 * IDs. This request handles metadata only. It never reserves or reveals. */
export function LiveStreamKeys(props: Props) {
	const [generation, setGeneration] = useState(0);
	return (
		<Assignment
			key={generation}
			{...props}
			refresh={() => setGeneration((n) => n + 1)}
		/>
	);
}

const statusKeys = {
	waiting: "liveSend.pendingKey",
	manual: "liveSend.manual",
	unmapped: "liveSend.unmapped",
	conflict: "liveSend.conflict",
	denied: "liveSend.denied",
	limited: "liveSend.limited",
	unavailable: "liveSend.unavailable",
} as const;

function Assignment({
	airing,
	assignedPoints,
	points,
	access,
	assist,
	retryDeadline,
	refresh,
}: Props & { refresh: () => void }) {
	const { t, locale } = useT();
	const [result, setResult] = useState<{ check: KeyCheck; at: number } | null>(
		null,
	);
	const [checkedManual, setCheckedManual] = useState(false);
	const [busy, setBusy] = useState(false);
	const [limited, setLimited] = useState(false);
	const checkNow = useEffectEvent((signal: AbortSignal) =>
		checkBindings(
			airing.accountId,
			airing.encodingId,
			points,
			signal,
			assignedPoints,
		),
	);
	const current = useEffectEvent(() => access.current());
	useEffect(() => {
		const controller = new AbortController();
		const { signal } = controller;
		let timer: number | undefined;
		let attempt = 0;
		async function load() {
			if (signal.aborted) return;
			if (!current()) {
				setResult({ check: { state: "unavailable" }, at: Date.now() });
				return;
			}
			setBusy(true);
			setLimited(false);
			let check: KeyCheck;
			try {
				check =
					retryDeadline.current > Date.now()
						? { state: "limited", until: retryDeadline.current }
						: await checkNow(
								AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
							);
			} catch {
				check = { state: "unavailable" };
			}
			if (signal.aborted) return;
			setBusy(false);
			if (!current()) check = { state: "unavailable" };
			const now = Date.now();
			setResult({ check, at: now });
			if (check.state === "limited") {
				setLimited(true);
				const until = check.until;
				retryDeadline.current = until;
				const resume = () => {
					if (signal.aborted) return;
					if (Date.now() < until) {
						timer = window.setTimeout(
							resume,
							Math.min(until - Date.now(), 2147483647),
						);
					} else if (attempt++ < delays.length) void load();
					else setLimited(false);
				};
				resume();
			} else if (check.state === "waiting" && attempt < delays.length) {
				timer = window.setTimeout(load, delays[attempt++]);
			}
		}
		// Let a development Strict Mode clean-up cancel its first mount.
		void Promise.resolve().then(load);
		return () => {
			controller.abort();
			window.clearTimeout(timer);
		};
	}, [retryDeadline]);
	// A failed GET or copy verification supersedes the earlier metadata.
	// Remove *both* keys and the send instructions until a manual recheck.
	const invalidate = () => {
		setCheckedManual(false);
		setResult({ check: { state: "unavailable" }, at: Date.now() });
	};
	const check = result?.check;
	const ready =
		check?.state === "ready" || (check?.state === "unmapped" && checkedManual);
	const message = !result
		? t("liveSend.checking")
		: result.check.state === "ready"
			? t("liveSend.confirmed", {
					at: new Date(result.at).toLocaleTimeString(locale),
				})
			: t(statusKeys[result.check.state]);
	return (
		<>
			<div className="space-y-2 border-zinc-800 border-t pt-3 text-sm text-zinc-300">
				<div className="flex flex-wrap items-center gap-2">
					<p role={check?.state === "unavailable" ? "alert" : "status"}>
						{message}
					</p>
					<Button
						variant="secondary"
						size="sm"
						disabled={busy || limited || check?.state === "denied"}
						onClick={refresh}
					>
						{t("liveSend.refresh")}
					</Button>
				</div>
				{check?.state === "ready" || check?.state === "unmapped"
					? check.bindings.map((binding, i) => (
							<div key={binding.id} className="space-y-1">
								<div className="flex flex-wrap items-center gap-2">
									<span className="font-medium text-zinc-100">
										{t(
											binding.type === "TEMPORARY"
												? "liveSend.issued"
												: "liveSend.reserved",
										)}
									</span>
									{check.state === "unmapped" ? (
										<span>
											{t("liveSend.unmappedInput", {
												letter: i === 0 ? "A" : "B",
											})}
										</span>
									) : assignedPoints && points.length > 1 ? (
										<span>
											{t("liveSend.pointN", { n: i + 1 })} {points[i]?.name}
										</span>
									) : null}
									<code className="wrap-anywhere text-xs">{binding.id}</code>
									<GuardedCopy
										label={t("liveSend.copyId")}
										value={binding.id}
										current={access.current}
									/>
								</div>
								{ready ? (
									<ProtectedStreamKey
										bitmovinAccountId={airing.accountId}
										streamKeyId={binding.id}
										airing={{ access, binding, invalidate }}
									/>
								) : null}
							</div>
						))
					: null}
				{check?.state !== "ready" ? (
					<>
						<Link href="/settings/live" className="text-sky-300 underline">
							{t("liveSend.management")}
						</Link>
						{check?.state === "unmapped" ? (
							<label className="flex items-start gap-2">
								<input
									type="checkbox"
									checked={checkedManual}
									onChange={(e) => setCheckedManual(e.target.checked)}
								/>
								{t("liveSend.confirmManual")}
							</label>
						) : null}
					</>
				) : null}
			</div>
			<ExternalTestSendPanel
				{...assist}
				options={
					ready
						? assist.options
						: [{ state: "pending", reasonKey: "liveSend.prepare" }]
				}
				current={() => ready && access.current()}
			/>
		</>
	);
}
