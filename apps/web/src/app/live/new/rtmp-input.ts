import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { ApiError, apiFetch } from "@/lib/api";

const pageSchema = z.object({
	items: z.array(z.object({ id: z.uuid(), name: z.string().optional() })),
	totalCount: z.number().int().nonnegative(),
	offset: z.number().int().nonnegative().optional(),
});
type Input = z.infer<typeof pageSchema>["items"][number];
type Result =
	| { kind: "ready"; items: Input[] }
	| { kind: "failed"; offline: boolean };
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export async function listRtmpInputs(
	account: string,
	signal: AbortSignal,
): Promise<Result> {
	const found = new Map<string, Input>();
	let total: number | undefined;
	const invalid = { kind: "failed", offline: false } as const;
	for (;;) {
		const offset = found.size;
		const query = new URLSearchParams({
			bitmovinAccountId: account,
			offset: String(offset),
			limit: "100",
		});
		let body: unknown;
		try {
			signal.throwIfAborted();
			body = await apiFetch<unknown>(`/api/live/rtmp-inputs?${query}`, {
				cache: "no-store",
				signal,
			});
		} catch (e) {
			return {
				kind: "failed",
				offline:
					!signal.aborted &&
					(e instanceof TypeError ||
						// The proxy also uses 502 for upstream permission and quota failures.
						(e instanceof ApiError && (e.status === 503 || e.status === 504))),
			};
		}
		const parsed = pageSchema.safeParse(body);
		if (!parsed.success) return invalid;
		const p = parsed.data;
		total ??= p.totalCount;
		if (
			total !== p.totalCount ||
			(p.offset !== undefined && p.offset !== offset) ||
			p.items.length > 100 ||
			offset + p.items.length > total
		)
			return invalid;
		for (const item of p.items) {
			const id = item.id.toLowerCase();
			if (found.has(id)) return invalid;
			found.set(id, item);
		}
		if (found.size === total)
			return { kind: "ready", items: [...found.values()] };
		if (!p.items.length) return invalid;
	}
}

type Params = {
	active: boolean;
	account: string;
	id: string;
	identity: string;
	source: number;
	// Only a channel read in the current scope can supply a trusted pin.
	saved?: { account: string; id: string; identity: string };
};
type Picked = { kind: "idle" | "loading" } | Result;
function matches(items: Input[], id: string) {
	return id ? items.some((item) => same(item.id, id)) : items.length === 1;
}
export function useRtmpSelection({
	active,
	account,
	id,
	identity,
	source,
	saved,
}: Params) {
	const [attempt, retry] = useState(0);
	// Object identity distinguishes A -> B -> A, even if the first fetch ignores abort.
	const scope = useMemo(
		() => ({ active, account, identity, source }),
		[active, account, identity, source],
	);
	const selection = useMemo(() => ({ scope, attempt }), [scope, attempt]);
	// A retry may recover from an outage with a different automatic destination.
	// Preserve the observed ID across retries, never across account/plan changes.
	const [observed, observe] = useState<{ scope: typeof scope; id: string }>();
	const [reply, setReply] = useState<{
		selection: typeof selection;
		result: Result;
	}>();
	const [confirmed, setConfirmed] = useState<typeof selection>();
	const [revoked, revoke] = useState<Params["saved"]>();
	const snapshot = useMemo(
		() => ({ selection, id, confirmed, saved }),
		[selection, id, confirmed, saved],
	);
	const live = useRef<typeof snapshot | null>(null);
	useLayoutEffect(() => {
		live.current = snapshot;
		return () => {
			live.current = null;
		};
	}, [snapshot]);
	const eligible = active && !!account && !!identity;
	const trusted =
		!!saved &&
		saved !== revoked &&
		saved.account === account &&
		saved.identity === identity &&
		!!id &&
		same(saved.id, id);
	const result: Picked =
		!active || !account
			? { kind: "idle" }
			: !identity
				? { kind: "failed", offline: false }
				: reply?.selection === selection
					? reply.result
					: { kind: "loading" };
	useEffect(() => {
		if (!eligible) return;
		const controller = new AbortController();
		void listRtmpInputs(account, controller.signal).then((next) => {
			if (!controller.signal.aborted) setReply({ selection, result: next });
		});
		return () => controller.abort();
	}, [selection, eligible, account]);
	useEffect(() => {
		if (
			saved &&
			(!trusted ||
				(result.kind === "ready" && !matches(result.items, id)) ||
				(result.kind === "failed" && !result.offline))
		)
			revoke(saved);
	}, [saved, trusted, result, id]);
	const automatic =
		!id && result.kind === "ready" && result.items.length === 1
			? result.items[0]
			: undefined;
	useLayoutEffect(() => {
		if (automatic && observed?.scope !== scope)
			observe({ scope, id: automatic.id });
	}, [scope, automatic, observed]);
	const replacement =
		automatic && observed?.scope === scope && !same(automatic.id, observed.id)
			? automatic
			: undefined;
	const mayUseSaved = trusted && result.kind === "failed" && result.offline;
	const fallback = mayUseSaved && confirmed === selection;
	const valid =
		!active ||
		fallback ||
		(!replacement && result.kind === "ready" && matches(result.items, id));
	const current = () => live.current === snapshot;
	async function verify(plan: unknown) {
		if (!active) return current();
		const parsed = z
			.object({
				bitmovin: z.object({ accountId: z.string() }),
				liveInput: z.object({
					kind: z.literal("RTMP"),
					inputId: z.string().optional(),
				}),
			})
			.safeParse(plan);
		if (
			!current() ||
			!valid ||
			!parsed.success ||
			parsed.data.bitmovin.accountId !== account ||
			(parsed.data.liveInput.inputId ?? "") !== id
		)
			return false;
		const latest = await listRtmpInputs(account, new AbortController().signal);
		if (!current()) return false;
		setReply({ selection, result: latest });
		if (latest.kind === "failed") return latest.offline && fallback;
		if (!matches(latest.items, id)) return false;
		// A changed automatic destination needs another explicit click, even when
		// the replacement is again the only item.
		return (
			!!id ||
			(result.kind === "ready" &&
				latest.items[0] !== undefined &&
				result.items[0] !== undefined &&
				same(latest.items[0].id, result.items[0].id))
		);
	}
	return {
		selection,
		result,
		id,
		active,
		valid,
		replacement,
		confirmReplacement: () => {
			if (replacement && current()) observe({ scope, id: replacement.id });
		},
		mayUseSaved,
		fallback,
		current,
		verify,
		retry: () => retry((v) => v + 1),
		allowSaved: (allowed: boolean) =>
			setConfirmed(allowed ? selection : undefined),
	};
}
export type RtmpSelection = ReturnType<typeof useRtmpSelection>;
