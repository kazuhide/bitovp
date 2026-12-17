import "server-only";
import { z } from "zod";
import {
	isPlaybackMetric,
	type MetricKey,
	type MetricPoint,
	type MetricSeries,
} from "@/lib/run-metrics";
import { operationsAllowed } from "./operations-filter";
import { readBoundedBody } from "./request-body";

const minute = 60_000;
const alias = "bitovp";
const dimensions = {
	rebuf: "REBUFFER_PERCENTAGE",
	views: "MAX_CONCURRENTVIEWERS",
} as const;
type PlaybackKey = keyof typeof dimensions;

function gateway(organizationId: string | undefined) {
	if (!operationsAllowed(organizationId)) return;
	const raw = process.env.BITOVP_ANALYTICS_GATEWAY_URL?.trim();
	if (!raw || !URL.canParse(raw)) return;
	const url = new URL(raw);
	if (
		!["https:", "http:"].includes(url.protocol) ||
		url.username ||
		url.password ||
		url.pathname !== "/" ||
		url.search ||
		url.hash
	)
		return;
	// Match the Analytics gateway's refresh bounds. Invalid configuration must
	// not silently increase how frequently we query a metered service.
	const interval =
		process.env.BITMOVIN_ANALYTICS_QUERY_INTERVAL_SECONDS || "60";
	const intervalSeconds = Number(interval);
	if (
		!/^\d{1,4}$/.test(interval) ||
		intervalSeconds < 10 ||
		intervalSeconds > 3600
	)
		return;
	return { origin: url.origin, intervalSeconds };
}

/** Safe for server-rendered page props. Collapsed views do no network I/O. */
export function runPlaybackConfig(organizationId: string | undefined) {
	const config = gateway(organizationId);
	return {
		available: !!config,
		intervalSeconds: config?.intervalSeconds ?? 60,
	};
}

async function gatewayJson(
	url: string,
	signal: AbortSignal,
	query?: object,
): Promise<unknown> {
	const response = await fetch(url, {
		method: query ? "POST" : "GET",
		redirect: "error",
		cache: "no-store",
		signal,
		...(query
			? {
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(query),
				}
			: {}),
	});
	const bytes = await readBoundedBody(response, 32 * 1024);
	if (response.status !== 200 || !bytes)
		throw new Error("Playback unavailable");
	return JSON.parse(new TextDecoder().decode(bytes));
}

// The gateway fronts one license. The preview audience uses the very same
// encoding IDs, so an encoding filter alone cannot establish viewer traffic.
const viewerLicense = z.object({
	data: z.object({
		result: z.object({
			items: z.tuple([
				z.object({
					licenseKey: z.literal(alias),
					name: z.literal("Production"),
				}),
			]),
		}),
	}),
});

const frame = z.object({
	data: z.object({
		result: z.object({
			columnLabels: z.tuple([
				z.object({ key: z.literal("TIMESTAMP") }),
				z.object({ key: z.string() }),
			]),
			rowCount: z.int().nonnegative(),
			rows: z
				.array(z.tuple([z.int(), z.number().nonnegative().nullable()]))
				.max(61),
		}),
	}),
});

function samples(
	raw: unknown,
	key: PlaybackKey,
	start: number,
	end: number,
): MetricPoint[] {
	const { columnLabels, rows, rowCount } = frame.parse(raw).data.result;
	if (columnLabels[1].key !== dimensions[key] || rowCount > rows.length)
		throw new Error("Unexpected playback result");
	const values = new Map<number, number | null>();
	for (const [at, value] of rows) {
		// gateway.frame pads the right edge with a single null row.
		if (
			at % minute ||
			at < start ||
			at > end ||
			values.has(at) ||
			(at === end && value !== null) ||
			(key === "views" && value !== null && !Number.isSafeInteger(value))
		)
			throw new Error("Unexpected playback minute");
		values.set(at, value);
	}
	const points: MetricPoint[] = [];
	for (let at = start; at < end; at += minute) {
		const value = values.get(at) ?? null;
		points.push({
			at: new Date(at).toISOString(),
			until: new Date(at + minute).toISOString(),
			source: "analytics",
			value,
			...(value === null ? { reason: "missing" } : {}),
		});
	}
	// rowCount includes explicitly reported nulls but excludes gateway padding.
	if (
		rowCount > points.length ||
		points.filter((point) => point.value !== null).length > rowCount
	)
		throw new Error("Inconsistent playback sample count");
	return points;
}

type PlaybackRequest = {
	organizationId: string | undefined;
	/** Only the ID on the tenant-scoped, authorized run row. */
	encodingId: string | null;
	keys: readonly MetricKey[];
	fromMs: number;
	toMs: number;
	nowMs: number;
	signal?: AbortSignal;
};

export async function readRunPlaybackMetrics(
	input: PlaybackRequest,
): Promise<MetricSeries[]> {
	const keys = input.keys.filter(isPlaybackMetric);
	if (!keys.length) return [];
	const series = (
		key: PlaybackKey,
		state: MetricSeries["state"],
		points: MetricPoint[] = [],
	): MetricSeries => ({
		key,
		unit: key === "views" ? "viewers" : "ratio",
		state,
		points,
		lastObservedAt:
			points.findLast((point) => point.value !== null)?.at ?? null,
		fetchedAt: new Date().toISOString(),
		truncated: false,
	});
	const config = gateway(input.organizationId);
	const { encodingId } = input;
	if (!config || !encodingId?.trim() || encodingId.length > 200)
		return keys.map((key) => series(key, "unlinked"));
	const start = Math.ceil(input.fromMs / minute) * minute;
	const end = Math.floor(Math.min(input.toMs, input.nowMs) / minute) * minute;
	if (!(end > start && end - start <= 60 * minute))
		return keys.map((key) => series(key, "empty"));
	const timeout = AbortSignal.timeout(15_000);
	const signal = input.signal
		? AbortSignal.any([input.signal, timeout])
		: timeout;
	try {
		const audience = await gatewayJson(
			`${config.origin}/analytics/licenses`,
			signal,
		);
		if (!viewerLicense.safeParse(audience).success)
			return keys.map((key) => series(key, "unlinked"));
	} catch {
		return keys.map((key) => series(key, "error"));
	}
	// Use the private gateway's exact, complete UTC minute bounds for both
	// charts. It handles remapping VIDEO_ID to the configured collector field.
	const base = {
		licenseKey: alias,
		filters: [{ name: "VIDEO_ID", operator: "EQ", value: encodingId }],
		interval: "MINUTE",
		groupBy: [],
		orderBy: [],
		start: new Date(start).toISOString(),
		end: new Date(end).toISOString(),
	};
	return Promise.all(
		keys.map(async (key) => {
			try {
				const raw =
					key === "views"
						? await gatewayJson(
								`${config.origin}/analytics/metrics/MAX_CONCURRENTVIEWERS`,
								signal,
								{ ...base, metric: dimensions.views },
							)
						: await gatewayJson(
								`${config.origin}/analytics/queries/avg`,
								signal,
								{ ...base, dimension: dimensions.rebuf },
							);
				const points = samples(raw, key, start, end);
				const count = points.filter((point) => point.value !== null).length;
				return series(
					key,
					count === 0 ? "empty" : count === points.length ? "ok" : "partial",
					points,
				);
			} catch {
				return series(key, "error");
			}
		}),
	);
}
