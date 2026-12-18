import type { DirectDelivery, DirectManifest } from "@/lib/webhook-delivery";

export type LiveStep = {
	runId: string;
	currentEncoding: string | null;
	kind: string;
	startedAt?: string | null;
	finishedAt?: string | null;
	providerTerminalAt?: Date | null;
	dispatched?: boolean | null;
	resourceId?: string | null;
	account?: string | null;
	version?: string | null;
	encoding?: string | null;
	hls?: unknown;
	dash?: unknown;
};

const providerId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

// Only outputs actually handed to START are expected. A leftover CREATE
// from a rebuild, or an ID in an unconfirmed start, proves nothing.
function planned(
	steps: LiveStep[],
	encodingId: string,
	account: string | null | undefined,
	version: unknown,
): Map<string, DirectManifest> | null {
	const starts = steps.filter((s) => s.kind === "START_LIVE_ENCODING");
	const start = starts[0];
	if (
		!start ||
		starts.length !== 1 ||
		start.currentEncoding !== encodingId ||
		start.encoding !== encodingId ||
		!account ||
		typeof version !== "string" ||
		!version
	)
		return null;
	const owned = (kind: string, id: string) => {
		const creators = steps.filter((s) => s.resourceId === id);
		return (
			creators.length === 1 &&
			creators[0]?.kind === kind &&
			creators[0].account === account &&
			creators[0].version === version
		);
	};
	if (!owned("CREATE_ENCODING", encodingId)) return null;
	const result = new Map<string, DirectManifest>();
	for (const [format, ids] of [
		["HLS", start.hls],
		["DASH", start.dash],
	] as const) {
		if (ids == null) continue;
		if (!Array.isArray(ids)) return null;
		for (const id of ids) {
			if (
				typeof id !== "string" ||
				!providerId.test(id) ||
				result.has(id) ||
				!owned(`CREATE_MANIFEST_${format}`, id)
			)
				return null;
			result.set(id, {
				id,
				format,
				expected: true,
				receivedAt: null,
				processedAt: null,
			});
		}
	}
	return result;
}

type Receipt = {
	fields: Record<string, unknown>;
	receivedAt: Date;
	processedAt: Date | null;
};

/** Inputs have passed signature, run, token, subscription and encoding checks.
 * Retain positive evidence even if the sample cannot establish absence. */
export function directDeliveries(
	steps: LiveStep[],
	encodingId: string,
	account: string | null | undefined,
	version: unknown,
	receipts: Receipt[],
	covered: boolean,
): DirectDelivery {
	const plan = planned(steps, encodingId, account, version);
	const byId = plan ?? new Map<string, DirectManifest>();
	let complete = covered && plan !== null;
	for (const { fields, receivedAt, processedAt } of receipts) {
		const manifest = fields.manifest as Record<string, unknown> | undefined;
		const id = manifest?.id ?? fields.manifestId;
		const format = manifest?.type;
		if (
			typeof id !== "string" ||
			!providerId.test(id) ||
			(fields.manifestId != null && fields.manifestId !== id) ||
			(format != null &&
				format !== "HLS" &&
				format !== "DASH" &&
				format !== "SMOOTH")
		) {
			complete = false;
			continue;
		}
		const entry = byId.get(id);
		if (!entry) complete = false;
		if (entry?.expected && format != null && format !== entry.format) {
			complete = false;
			continue;
		}
		const received = receivedAt.toISOString();
		const processed = processedAt?.toISOString() ?? null;
		// Retain one actual receipt per ID, preferring acknowledged deliveries.
		// Never pair the processing time of one retry with a different receipt.
		const prior = entry?.receivedAt;
		if (prior && entry) {
			if (!entry.expected && entry.format !== (format ?? null))
				entry.format = null;
			if (entry.processedAt && !processed) continue;
			if (
				Boolean(entry.processedAt) === Boolean(processed) &&
				(prior < received ||
					(prior === received &&
						(entry.processedAt ?? "") <= (processed ?? "")))
			)
				continue;
		}
		byId.set(id, {
			id,
			format: entry ? entry.format : (format ?? null),
			expected: entry?.expected ?? false,
			receivedAt: received,
			processedAt: processed,
		});
	}
	return {
		complete,
		manifests: [...byId.values()].sort((a, b) => a.id.localeCompare(b.id)),
	};
}
