"use client";

import type { ManifestPlaybackLink } from "@bitovp/core";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { CopyButton } from "@/components/copy-button";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatDateTime } from "@/lib/format";
import { useT } from "@/lib/i18n/context";
import { readLiveOrigin } from "@/lib/live-origin-monitor";
import { playbackReasonMessage } from "@/lib/playback-reason";

type ManifestListProps = {
	links: ManifestPlaybackLink[];
	/**
	 * Which links may be played, by key. The caller decides — `playableLinks`
	 * applies the C1/ACL/SMOOTH rules — so this component never has to know them.
	 */
	playableKeys: ReadonlySet<string>;
	/** Omitted where there is no enlarged view to open (the live channel page). */
	onPlay?: (link: ManifestPlaybackLink, trigger: HTMLButtonElement) => void;
	/** Anchor id for a page's section nav ; omit elsewhere. */
	headingId?: string;
};

/**
 * Lists each manifest with its known URL or storage path and any addressing
 * issue. Compatible Live HLS paths can be checked from the browser on demand.
 */
export function ManifestList({
	links,
	playableKeys,
	onPlay,
	headingId,
}: ManifestListProps) {
	const { t } = useT();
	if (links.length === 0) {
		return null;
	}
	return (
		<>
			<h2
				id={headingId}
				className="mt-6 scroll-mt-12 font-medium text-sm text-zinc-200"
			>
				{t("jobDetail.manifests")}
			</h2>
			<ul className="mt-2 space-y-2">
				{links.map((link) => (
					<li
						key={link.key}
						className="rounded-md border border-zinc-800 px-3 py-2"
					>
						<div className="flex items-center gap-3">
							<Badge>{link.kind}</Badge>
							<span className="min-w-0 flex-1 truncate font-mono text-xs text-zinc-300">
								{link.url ?? link.path}
							</span>
							<CopyButton
								value={link.url ?? link.path}
								label={t(
									link.url
										? "jobDetail.copyManifestUrl"
										: "jobDetail.copyManifestPath",
									{ kind: link.kind, value: link.url ?? link.path },
								)}
							>
								{t("common.copy")}
							</CopyButton>
							{onPlay && playableKeys.has(link.key) ? (
								<Button
									variant="secondary"
									size="sm"
									onClick={(event) => onPlay(link, event.currentTarget)}
								>
									{t("jobDetail.play")}
								</Button>
							) : null}
						</div>
						{link.reason ? (
							<p className="mt-1 text-xs text-zinc-500">
								{t(
									playbackReasonMessage(link.reason).key,
									playbackReasonMessage(link.reason).values,
								)}
								{/* The one reason whose remedy is a single field on a
								    single settings row gets the way there. Margin, not a
								    JSX spacer, between two Japanese runs. */}
								{link.reason.code === "MSL_EDGE_URL_NOT_CONFIGURED" ? (
									<Link
										href="/settings/credentials"
										className="ml-1 text-emerald-400 hover:underline"
									>
										{t("playback.openCredentialSettings")}
									</Link>
								) : null}
							</p>
						) : null}
						{link.reason?.code === "NOT_PUBLIC" && link.anonymousHlsCheckUrl ? (
							<AnonymousHlsCheck
								key={link.anonymousHlsCheckUrl}
								url={link.anonymousHlsCheckUrl}
							/>
						) : null}
					</li>
				))}
			</ul>
		</>
	);
}

type AccessCheck =
	| { kind: "idle" | "pending" | "unconfirmed" }
	| { kind: "confirmed"; at: string };

/** A browser's sampled playlist access is independent of encoder/output state. */
function AnonymousHlsCheck({ url }: { url: string }) {
	const { t } = useT();
	const current = useRef<AbortController | null>(null);
	const [result, setResult] = useState<AccessCheck>({ kind: "idle" });
	useEffect(
		() => () => {
			current.current?.abort();
			current.current = null;
		},
		[],
	);

	async function checkAccess() {
		if (current.current) return;
		const request = new AbortController();
		current.current = request;
		setResult({ kind: "pending" });
		const timer = setTimeout(() => request.abort(), 8_000);
		const readings = await readLiveOrigin(url, "HLS", request.signal, {
			requireQueryless: true,
		}).finally(() => clearTimeout(timer));
		if (current.current !== request) return;
		current.current = null;
		const confirmed =
			!request.signal.aborted &&
			readings.length > 0 &&
			readings.every(
				(reading) => !reading.failure && reading.position !== null,
			);
		setResult(
			confirmed
				? { kind: "confirmed", at: new Date().toISOString() }
				: { kind: "unconfirmed" },
		);
	}

	return (
		<div className="mt-2 text-xs text-zinc-400">
			<Button
				variant="secondary"
				size="sm"
				disabled={result.kind === "pending"}
				onClick={() => void checkAccess()}
			>
				{t(
					result.kind === "pending"
						? "playback.anonymousHlsChecking"
						: "playback.anonymousHlsCheck",
				)}
			</Button>
			{result.kind === "confirmed" ? (
				<div className="mt-2">
					<p role="status">
						{t("playback.anonymousHlsChecked", {
							time: formatDateTime(result.at),
						})}
					</p>
					<div className="mt-1 flex items-center gap-3">
						<span className="min-w-0 flex-1 truncate font-mono" title={url}>
							{url}
						</span>
						<CopyButton
							value={url}
							label={t("jobDetail.copyManifestUrl", {
								kind: "HLS",
								value: url,
							})}
						>
							{t("common.copy")}
						</CopyButton>
					</div>
				</div>
			) : result.kind === "unconfirmed" ? (
				<p className="mt-1" role="status">
					{t("playback.anonymousHlsUnconfirmed")}
				</p>
			) : null}
		</div>
	);
}
