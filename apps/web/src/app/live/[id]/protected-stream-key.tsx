"use client";

import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiFetch } from "@/lib/api";
import { useT } from "@/lib/i18n/context";
import type { StreamKeyDto } from "@/lib/live-runtime/schemas";
import { GuardedCopy } from "./guarded-copy";
import { type SendAccess, useSendOperator } from "./send-access";
import {
	inspectKey,
	type KeyBinding,
	matchesBinding,
} from "./stream-key-metadata";

type Props = {
	bitmovinAccountId: string;
	streamKeyId: string;
	airing?: { binding: KeyBinding; access: SendAccess; invalidate: () => void };
};

export function ProtectedStreamKey(props: Props) {
	return props.airing ? (
		<OperatorField {...props} access={props.airing.access} />
	) : (
		<SettingsField {...props} />
	);
}

function SettingsField(props: Props) {
	const access = useSendOperator();
	return access ? <OperatorField {...props} access={access} /> : null;
}

function OperatorField(props: Props & { access: SendAccess }) {
	const { bitmovinAccountId, streamKeyId, access, airing } = props;
	return (
		<Reveal
			key={JSON.stringify([
				access.scope,
				bitmovinAccountId,
				streamKeyId,
				airing?.binding,
			])}
			{...props}
		/>
	);
}

/** Never put the value into query/mutation caches, links or diagnostics.
 * Each explicit reveal owns its own request and ephemeral display lifetime. */
function Reveal({
	bitmovinAccountId,
	streamKeyId,
	airing,
	access,
}: Props & { access: SendAccess }) {
	const { t } = useT();
	const [revealed, setRevealed] = useState<{
		value: string;
		until: number;
	} | null>(null);
	const [pending, setPending] = useState(false);
	const [failed, setFailed] = useState(false);
	const active = useRef<AbortController | null>(null);
	const guard = useRef(access.current);
	useLayoutEffect(() => {
		guard.current = access.current;
	}, [access]);
	useLayoutEffect(
		() => () => {
			active.current?.abort();
			active.current = null;
		},
		[],
	);
	const clear = useCallback(() => {
		active.current?.abort();
		active.current = null;
		setPending(false);
		setRevealed(null);
	}, []);
	useEffect(() => {
		function hide() {
			if (document.hidden) clear();
		}
		document.addEventListener("visibilitychange", hide);
		window.addEventListener("pagehide", clear);
		return () => {
			document.removeEventListener("visibilitychange", hide);
			window.removeEventListener("pagehide", clear);
		};
	}, [clear]);
	useEffect(() => {
		if (!revealed) return;
		const timer = window.setTimeout(
			clear,
			Math.max(0, revealed.until - Date.now()),
		);
		return () => window.clearTimeout(timer);
	}, [revealed, clear]);
	function reject() {
		clear();
		if (airing) airing.invalidate();
		else setFailed(true);
	}
	async function reveal() {
		if (active.current || !guard.current()) return;
		const controller = new AbortController();
		active.current = controller;
		setPending(true);
		setFailed(false);
		try {
			const row = await apiFetch<StreamKeyDto>(
				"/api/live/stream-keys/" +
					encodeURIComponent(streamKeyId) +
					"?bitmovinAccountId=" +
					encodeURIComponent(bitmovinAccountId),
				{ cache: "no-store", signal: controller.signal },
			);
			if (controller.signal.aborted) return;
			if (
				!guard.current() ||
				row.id?.toLowerCase() !== streamKeyId.toLowerCase() ||
				typeof row.value !== "string" ||
				!row.value.trim() ||
				(airing && !matchesBinding(row, airing.binding))
			) {
				reject();
				return;
			}
			setRevealed({ value: row.value, until: Date.now() + 60_000 });
		} catch {
			if (!controller.signal.aborted) reject();
		} finally {
			if (active.current === controller) {
				active.current = null;
				setPending(false);
			}
		}
	}
	return (
		<div className="flex min-w-0 flex-wrap items-center gap-2">
			{revealed ? (
				<>
					<Input
						aria-label={t("settings.streamKey")}
						readOnly
						autoComplete="off"
						spellCheck={false}
						className="min-w-0 flex-1 basis-56 font-mono text-xs"
						value={revealed.value}
						onFocus={(event) => event.currentTarget.select()}
					/>
					<Button size="sm" variant="ghost" onClick={clear}>
						{t("liveSend.hide")}
					</Button>
					<GuardedCopy
						label={t("liveSend.copyKey")}
						value={revealed.value}
						current={() => guard.current() && Date.now() < revealed.until}
						verify={
							airing
								? async (signal) => {
										const res = await inspectKey(
											bitmovinAccountId,
											streamKeyId,
											signal,
										);
										return (
											res.ok && matchesBinding(await res.json(), airing.binding)
										);
									}
								: undefined
						}
						onExpired={reject}
					/>
					<span className="text-xs text-zinc-400">{t("liveSend.ttl")}</span>
				</>
			) : (
				<Button
					size="sm"
					variant="secondary"
					disabled={pending}
					onClick={reveal}
				>
					{t(airing ? "liveSend.revealCurrent" : "settings.revealKey")}
				</Button>
			)}
			{failed ? (
				<span role="alert" className="text-sm text-amber-300">
					{t("liveSend.revealFailed")}
				</span>
			) : null}
		</div>
	);
}
