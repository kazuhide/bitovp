import { NextResponse } from "next/server";
import { z } from "zod";
import { AuthContextError } from "@/lib/auth/tenancy";
import { metricKeys, type RunMetrics } from "@/lib/run-metrics";
import { getServerContext } from "@/lib/server/context";
import { invalidIdResponse, jsonError, routeError } from "@/lib/server/http";
import { readMetricSeries } from "@/lib/server/run-metric-series";
import {
	canReadRunMetrics,
	findMetricRun,
	hasHls,
	metricScope,
	metricWindowEnd,
} from "@/lib/server/run-metrics-access";

const scopeHeader = "x-bitovp-metrics-scope";
// Date.parse truncates a finer fraction. Reject it before checking bounds.
const bound = z.iso
	.datetime()
	.refine((value) => !/\.\d{4}/.test(value))
	.transform(Date.parse);
const querySchema = z
	.strictObject({
		from: bound,
		to: bound,
		metrics: z
			.string()
			.max(64)
			.transform((v) => v.split(","))
			.pipe(z.array(z.enum(metricKeys)).min(1).max(metricKeys.length))
			.refine((keys) => new Set(keys).size === keys.length),
		streamId: z
			.string()
			.regex(/^(single|\d{1,10})$/)
			.optional(),
	})
	.refine((q) => q.to > q.from && q.to - q.from <= 3_600_000);

function privateResponse(response: NextResponse) {
	response.headers.set("Cache-Control", "private, no-store");
	return response;
}

type Params = { params: Promise<{ id: string; runId: string }> };

export async function GET(req: Request, params: Params) {
	const search = new URL(req.url).searchParams;
	const query = Object.fromEntries(search);
	const parsed = querySchema.safeParse(query);
	if (!parsed.success || Object.keys(query).length !== search.size)
		return privateResponse(jsonError(400, "Invalid metrics query"));
	return serve(req, params, parsed.data);
}

// Reauthorize pinned and standalone views without loading metric series.
export async function HEAD(req: Request, params: Params) {
	if (new URL(req.url).search)
		return privateResponse(new NextResponse(null, { status: 400 }));
	const response = await serve(req, params);
	// Authorization errors on GET have a JSON body. HEAD must never return it.
	return response.ok
		? response
		: privateResponse(new NextResponse(null, { status: response.status }));
}

async function serve(
	req: Request,
	{ params }: Params,
	query?: z.output<typeof querySchema>,
) {
	const { id, runId } = await params;
	const invalid = invalidIdResponse(id) ?? invalidIdResponse(runId);
	if (invalid) return privateResponse(invalid);
	try {
		const ctx = await getServerContext();
		const scope = metricScope(ctx.tenant);
		const expected = req.headers.get(scopeHeader);
		if (
			!ctx.tenant ||
			!canReadRunMetrics(ctx.tenant, null) ||
			(expected !== null && expected !== scope)
		)
			return privateResponse(jsonError(403, "Run metrics access denied"));
		const run = await findMetricRun(ctx, id, runId);
		if (!run)
			return privateResponse(jsonError(404, "Run not found on this channel"));
		const { liveChannel } = run;
		if (!canReadRunMetrics(ctx.tenant, liveChannel.plan, liveChannel, run))
			return privateResponse(jsonError(403, "Run metrics access denied"));

		const nowMs = Date.now();
		const windowStart = (run.runningSince ?? run.createdAt).toISOString();
		const windowEnd = await metricWindowEnd(ctx, run, nowMs);
		if (!query) {
			const headers = new Headers({ [scopeHeader]: scope });
			headers.set("x-bitovp-run-status", run.status);
			headers.set("x-bitovp-run-window-start", windowStart);
			if (windowEnd)
				headers.set("x-bitovp-run-window-end", windowEnd.toISOString());
			if (run.endedAt)
				headers.set("x-bitovp-run-ended-at", run.endedAt.toISOString());
			return privateResponse(new NextResponse(null, { headers }));
		}
		const { from, to, metrics, streamId } = query;
		const end = Math.min(nowMs, windowEnd?.getTime() ?? nowMs);
		const start = run.createdAt.getTime();
		const clip = (t: number) => Math.min(end, Math.max(start, t));
		const fromMs = clip(from);
		const toMs = clip(to);
		const data = await readMetricSeries(
			ctx.prisma,
			{
				organizationId: ctx.tenant.organizationId,
				channelId: run.liveChannelId,
				runId: run.id,
				encodingId: run.bitmovinEncodingId,
				keys: metrics,
				streamId,
				fromMs,
				toMs,
				nowMs,
			},
			{
				scope,
				hasHls: hasHls(liveChannel.plan),
				ended: !!windowEnd,
				overlaps: Math.max(from, start) <= Math.min(to, end),
				signal: req.signal,
			},
		);
		if (!data) return privateResponse(jsonError(400, "Invalid video stream"));
		if (data.series.every((s) => s.state === "error"))
			return privateResponse(jsonError(503, "Run metrics unavailable"));
		const body: RunMetrics = {
			channelId: run.liveChannelId,
			runId: run.id,
			status: run.status,
			endedAt: run.endedAt?.toISOString() ?? null,
			windowStart,
			windowEnd: windowEnd?.toISOString() ?? null,
			serverNow: new Date(nowMs).toISOString(),
			from: new Date(fromMs).toISOString(),
			to: new Date(toMs).toISOString(),
			...data,
		};
		return privateResponse(
			NextResponse.json(body, { headers: { [scopeHeader]: scope } }),
		);
	} catch (error) {
		return privateResponse(
			error instanceof AuthContextError
				? routeError(error)
				: jsonError(503, "Run metrics unavailable"),
		);
	}
}
