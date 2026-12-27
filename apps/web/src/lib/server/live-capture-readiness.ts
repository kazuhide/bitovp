import {
	beforeLiveAdmission,
	eligibleLiveSegment,
	enumerateLiveCaptureTargets,
	initSegmentCandidates,
	type LiveCaptureTarget,
	type LiveChannelPlan,
	newestContiguousRun,
	segmentNamePattern,
	vmafSourceFor,
} from "@bitovp/core";
import type { ObjectStorageBrowser } from "@bitovp/storage";

export const LIVE_CAPTURE_READ_TIMEOUT_MS = 5_000;
const BUDGET_MS = 15_000;
const MAX_TARGETS = 16;
const MAX_PAGES = 10;
type State = "ready" | "awaiting" | "unobservable";

/** Existence/freshness only: not a complete capture window or decoded-media proof. */
export async function checkLiveCaptureReadiness(
	plan: LiveChannelPlan,
	airing: {
		createdAt: Date;
		providerAcceptedAt: Date;
		windowSeconds: number;
	},
	resolveBrowser: (
		credentialId: string,
	) => Promise<ObjectStorageBrowser | null>,
	now: () => number = Date.now,
): Promise<{
	kind: State;
	ready: number;
	total: number;
	checkedAt: number;
	expiresAt: number;
}> {
	const checkedAt = now();
	const deadline = checkedAt + BUDGET_MS;
	let expiresAt = deadline;
	const targets = enumerateLiveCaptureTargets(plan);
	const total = targets.length;
	const start = airing.createdAt.getTime();
	const connectedAt = airing.providerAcceptedAt.getTime();
	const { windowSeconds } = airing;
	const unknown = {
		kind: "unobservable" as const,
		ready: 0,
		total,
		checkedAt,
		expiresAt,
	};
	if (
		!Number.isFinite(start) ||
		!Number.isFinite(connectedAt) ||
		connectedAt < start ||
		connectedAt > checkedAt ||
		!Number.isFinite(windowSeconds) ||
		windowSeconds <= 0 ||
		total === 0 ||
		total > MAX_TARGETS ||
		total !==
			plan.renditions.filter((r) => r.codec === "H264" || r.codec === "H265")
				.length
	)
		return unknown;

	async function inspect(target: LiveCaptureTarget): Promise<State> {
		let browser: ObjectStorageBrowser | null = null;
		try {
			const output = plan.outputs.find((out) => out.key === target.outputKey);
			if (!output) return "unobservable";
			const source = vmafSourceFor(output);
			if (!source.streamable) return "unobservable";
			const path = target.segmentPrefix.replace(/^\/+|\/+$/g, "");
			const safeName = (name: string) =>
				name.length > 0 &&
				!/[\\/]/.test(name) &&
				!name.includes("\0") &&
				name !== "." &&
				name !== "..";
			if (
				path.includes("\\") ||
				path.split("/").some((part) => part === ".." || part === ".") ||
				!safeName(target.segmentNaming) ||
				!target.segmentNaming.includes("%number%") ||
				(target.kind === "FMP4" &&
					!safeName(
						target.initSegmentNameTemplate ?? target.initSegmentName ?? "",
					))
			)
				return "unobservable";
			const prefix = path ? `${path}/` : "";
			const pattern = segmentNamePattern(
				target.segmentNaming,
				target.segmentNamingIsTemplate === true,
			);
			if (now() >= deadline) return "unobservable";
			browser = await resolveBrowser(source.credentialId);
			if (!browser?.getObject || !browser.headObject) return "unobservable";
			const media: { number: number; modified: number }[] = [];
			const names = new Set<string>();
			// An initialization may predate the confirmed feed, but must be
			// from this airing and cannot postdate the selected media.
			let initAt = target.kind === "TS" ? -Infinity : Infinity;
			let uncertain = false;
			const initNames = new Set<string>();
			let cursor: string | undefined;
			const cursors = new Set<string>();
			for (let page = 0; page < MAX_PAGES; page++) {
				if (now() >= deadline) return "unobservable";
				// SDK timeouts are opt-in at browser construction. Await this call;
				// never race it into a detached read or start another after the budget.
				const result = await browser.listObjects({
					bucket: source.bucket,
					prefix,
					recursive: true,
					limit: 100,
					...(cursor ? { cursor } : {}),
				});
				if (now() >= deadline || result.objects.length > 100)
					return "unobservable";
				for (const object of result.objects) {
					if (!object.key.startsWith(prefix)) continue;
					const name = object.key.slice(prefix.length);
					// A second LIST entry for the same direct child cannot be
					// bound to a single version, even on a later page.
					if (!name || /[\\/]/.test(name)) continue;
					if (names.has(name)) return "unobservable";
					names.add(name);
					if (!safeName(name)) continue;
					const number = Number.parseInt(pattern.exec(name)?.[1] ?? "", 10);
					const isSegment = Number.isSafeInteger(number);
					const isInit =
						target.kind === "FMP4" &&
						(target.initSegmentNameTemplate
							? initSegmentCandidates(
									[name],
									target.initSegmentName,
									target.initSegmentNameTemplate,
								).length === 1
							: name === target.initSegmentName);
					if (isInit) {
						initNames.add(name);
						if (initNames.size > 1) return "unobservable";
					}
					if (!isSegment && !isInit) continue;
					if (!Number.isFinite(object.size) || object.size <= 0) continue;
					const modified = Date.parse(object.lastModified ?? "");
					const observedAt = now();
					if (!Number.isFinite(modified) || modified > observedAt) {
						uncertain = true;
						continue;
					}
					if (modified < start) continue;
					if (isInit && beforeLiveAdmission(modified, observedAt))
						initAt = modified;
					if (isSegment) media.push({ number, modified });
				}
				if (!result.nextCursor) {
					// Lexicographic pages can put an earlier contiguous segment
					// after the literal init and an apparently usable suffix.
					const at = now();
					const run = newestContiguousRun(
						media
							.filter(({ modified }) =>
								eligibleLiveSegment(modified, {
									now: at,
									windowSeconds,
									connectedAt,
									segmentLengthSec: target.segmentLengthSec,
								}),
							)
							.sort((a, b) => a.number - b.number),
					);
					if (!run[0] || initAt > run[0].modified)
						return uncertain ? "unobservable" : "awaiting";
					// A slow sibling listing or lock can age the last known segment
					// out of this request. The lower window bound is inclusive.
					const latestMedia = Math.max(...run.map((item) => item.modified));
					expiresAt = Math.min(
						expiresAt,
						latestMedia + windowSeconds * 1000 + 1,
					);
					return "ready";
				}
				if (cursors.has(result.nextCursor)) return "unobservable";
				cursors.add(result.nextCursor);
				cursor = result.nextCursor;
			}
			return "unobservable";
		} catch {
			// No SDK messages, paths, URLs or credentials in customer responses.
			return "unobservable";
		} finally {
			browser?.dispose?.();
		}
	}

	const results: State[] = [];
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(2, total) }, async () => {
			while (next < total) {
				const target = targets[next++];
				if (target) results.push(await inspect(target));
			}
		}),
	);
	const ready = results.filter((state) => state === "ready").length;
	const finished = now();
	return {
		kind:
			finished >= expiresAt || results.includes("unobservable")
				? "unobservable"
				: ready === total
					? "ready"
					: "awaiting",
		ready,
		total,
		checkedAt: finished,
		expiresAt,
	};
}
