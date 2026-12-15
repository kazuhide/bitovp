import "server-only";
import { NextResponse } from "next/server";
import { z } from "zod";
import {
	diagnosticsEncodingVersionsSchema,
	diagnosticsEventSchema,
	diagnosticsHdStartSchema,
	diagnosticsLadderResultSchema,
	diagnosticsSrtSchema,
	diagnosticsStreamSchema,
	diagnosticsSummarySchema,
	diagnosticsTaskSchema,
	finalHeartbeatSchema,
	type LiveDiagnosticsLadderRow,
	liveDiagnosticsQuerySchema,
} from "@/lib/live-diagnostics/schemas";
import { writeAuditLog } from "./audit";
import { bitmovinClientForAccount } from "./bitmovin";
import { getServerContext, type ServerContext } from "./context";
import {
	invalidIdResponse,
	jsonError,
	routeError,
	validationError,
} from "./http";

type Params = { id: string; runId: string };
const providerPageSchema = z.object({
	items: z.array(z.unknown()).max(100),
	totalCount: z.number().int().nonnegative(),
});

function observedLadder(
	wire: unknown,
	encodingId: string,
): LiveDiagnosticsLadderRow[] | null {
	const { data } = z
		.object({ data: z.object({ result: diagnosticsLadderResultSchema }) })
		.parse(wire);
	const { streams } = data.result;
	if (data.result.encodingId !== encodingId)
		throw new Error("Statistics do not match the run encoding");
	if (!streams) return null;
	if (new Set(streams.map((row) => row.streamId)).size !== streams.length)
		throw new Error("Duplicate encoded stream statistics");
	const rows = streams
		.filter(
			(row) => (row.encodedBytes ?? 0) > 0 || (row.encodedSeconds ?? 0) > 0,
		)
		.map(({ encodedBytes: _bytes, encodedSeconds: _seconds, ...row }) => row);
	// An explicit empty list or a complete set of zero samples can vouch for
	// zero. A row without output counters cannot.
	return rows.length > 0 ||
		streams.every((row) => row.encodedBytes === 0 && row.encodedSeconds === 0)
		? rows
		: null;
}

/** This metadata read uses the same immutable run/account binding as statistics. */
async function encodingVersions(
	ctx: ServerContext,
	api: NonNullable<Awaited<ReturnType<typeof bitmovinClientForAccount>>>,
	accountId: string,
	encodingId: string,
	req: Request,
) {
	const path = `/encoding/encodings/${encodingId}`;
	const started = Date.now();
	try {
		const versions = diagnosticsEncodingVersionsSchema.parse(
			await api.encoding.encodings.get(encodingId),
		);
		await writeAuditLog(
			ctx,
			{
				method: "GET",
				path,
				bitmovinAccountId: accountId,
				statusCode: 200,
				durationMs: Date.now() - started,
				response: versions,
			},
			req,
		);
		return versions;
	} catch (err) {
		const upstream = (err as { httpStatusCode?: unknown } | null)
			?.httpStatusCode;
		const statusCode =
			typeof upstream === "number" &&
			Number.isInteger(upstream) &&
			upstream >= 400 &&
			upstream <= 599
				? upstream
				: 502;
		await writeAuditLog(
			ctx,
			{
				method: "GET",
				path,
				bitmovinAccountId: accountId,
				statusCode,
				durationMs: Date.now() - started,
				response: { error: "Unable to retrieve encoder version metadata" },
			},
			req,
		);
		throw err;
	}
}

/** Reads are bound to the run's immutable encoding and original provider audit
 * account. Channel settings can be edited after a broadcast, so they are never
 * credential provenance. Missing or conflicting history fails closed. */
export async function getLiveRunDiagnostics(
	req: Request,
	{ id, runId }: Params,
	final = false,
) {
	const response = await handleDiagnostics(req, { id, runId }, final);
	response.headers.set("Cache-Control", "private, no-store");
	return response;
}

async function handleDiagnostics(
	req: Request,
	{ id, runId }: Params,
	final: boolean,
) {
	const invalid = invalidIdResponse(id) ?? invalidIdResponse(runId);
	if (invalid) return invalid;
	const search = new URL(req.url).searchParams;
	if (Array.from(search.keys()).some((key) => search.getAll(key).length !== 1))
		return jsonError(400, "Duplicate query parameter");
	if (final && search.size > 0)
		return jsonError(400, "Final heartbeat does not accept query parameters");
	const parsed = liveDiagnosticsQuerySchema.safeParse(
		Object.fromEntries(search),
	);
	if (!parsed.success) return validationError(parsed.error);
	const query = parsed.data;
	try {
		const ctx = await getServerContext();
		if (
			query.download &&
			(ctx.tenant?.isImpersonating || ctx.tenant?.role !== "ADMIN")
		)
			return jsonError(
				403,
				"Administrator access is required for raw task diagnostics",
			);
		const run = await ctx.prisma.liveChannelRun.findFirst({
			where: { id: runId, liveChannelId: id },
			select: {
				id: true,
				status: true,
				endedAt: true,
				bitmovinEncodingId: true,
				aisaAnalysisId: true,
			},
		});
		if (!run) return jsonError(404, "Live run not found");
		if (
			!run.bitmovinEncodingId ||
			!z.uuid().safeParse(run.bitmovinEncodingId).success
		)
			return jsonError(409, "This run has no provider encoding");
		if (
			final &&
			(!(run.status === "STOPPED" || run.status === "ERROR") || !run.endedAt)
		)
			return jsonError(
				409,
				"Final heartbeat is only available after the run has ended",
			);
		const encodingId = run.bitmovinEncodingId;
		const aisaAnalysis = z.uuid().safeParse(run.aisaAnalysisId);
		// Include CREATE evidence for runs that failed before live/start. The
		// response id, not a channel pointer or client account, binds that row.
		const provenance = await ctx.prisma.auditLog.findMany({
			where: {
				method: "POST",
				statusCode: { gte: 200, lt: 300 },
				OR: [
					{ path: `/encoding/encodings/${encodingId}/live/start` },
					{ path: `/encoding/encodings/${encodingId}/live/hd/start` },
					{ path: `/encoding/encodings/${encodingId}/live/channel/start` },
					{
						path: "/encoding/encodings",
						response: { path: ["id"], equals: encodingId },
					},
					// Dedicated AISA Create returns both immutable identities.
					// Neither the channel's current account nor Analysis alone can
					// establish credentials for a historical Encoding.
					...(aisaAnalysis.success
						? [
								{
									path: "/ai-scene-analysis/live-analyses",
									AND: [
										{
											response: {
												path: ["analysisId"],
												equals: aisaAnalysis.data,
											},
										},
										{ response: { path: ["encodingId"], equals: encodingId } },
									],
								},
							]
						: []),
				],
			},
			select: { bitmovinAccountId: true },
			distinct: ["bitmovinAccountId"],
		});
		const accounts = new Set(provenance.map((row) => row.bitmovinAccountId));
		const accountId = provenance[0]?.bitmovinAccountId;
		if (accounts.size !== 1 || !accountId)
			return jsonError(
				409,
				"The original Bitmovin account cannot be established for this run",
			);
		const kind = final ? "final-heartbeat" : query.kind;
		const ladderPath = `/encoding/statistics/encodings/${encodingId}`;
		let ladder: LiveDiagnosticsLadderRow[] | null | undefined;
		const api =
			kind === "ladder"
				? await bitmovinClientForAccount(
						ctx,
						accountId,
						req.signal,
						async (url, response) => {
							if (response.ok && new URL(url).pathname === `/v1${ladderPath}`) {
								// EncodingStats maps omitted streams to []. Preserve the
								// presence of the wire field before the SDK maps it.
								ladder = observedLadder(
									await response.clone().json(),
									encodingId,
								);
							}
						},
					)
				: await bitmovinClientForAccount(ctx, accountId);
		if (!api)
			return jsonError(
				404,
				"The original Bitmovin account is no longer available",
			);
		const basePath = `/encoding/statistics/encodings/${encodingId}/live-statistics`;
		const path = final
			? `/encoding/encodings/${encodingId}/live/heartbeat-final`
			: query.kind === "ladder"
				? ladderPath
				: query.kind === "task"
					? `/encoding/encodings/${encodingId}/status`
					: query.kind === "hd-start"
						? `/encoding/encodings/${encodingId}/live/hd/start`
						: query.kind === "channel-start"
							? `/encoding/encodings/${encodingId}/live/channel/start`
							: `${basePath}${query.kind === "summary" ? "" : `/${query.kind}`}${query.srtInputId ? `/${query.srtInputId}` : ""}`;
		const started = Date.now();
		try {
			const stats = api.encoding.statistics.encodings.liveStatistics;
			const paging = { offset: query.offset, limit: query.limit };
			const envelope = {
				kind,
				runId,
				encodingId,
				fetchedAt: new Date().toISOString(),
			};
			let result: Record<string, unknown>;
			if (final) {
				const data = finalHeartbeatSchema.parse(
					await api.encoding.encodings.live.heartbeatFinal.get(encodingId),
				);
				result = { ...envelope, data };
			} else if (query.kind === "ladder") {
				await api.encoding.statistics.encodings.get(encodingId);
				if (ladder === undefined)
					throw new Error("Encoding statistics wire response is missing");
				result = { ...envelope, data: ladder };
			} else if (query.kind === "task") {
				const task = await api.encoding.encodings.status(encodingId);
				const safe = diagnosticsTaskSchema.parse(task);
				result = {
					...envelope,
					data: query.download
						? {
								...safe,
								messages: safe.messages.map((metadata, index) => {
									const text = task.messages?.[index]?.text;
									return typeof text === "string"
										? {
												...metadata,
												text: text.slice(0, 16384),
												textTruncated: text.length > 16384,
											}
										: metadata;
								}),
							}
						: safe,
				};
			} else if (query.kind === "hd-start" || query.kind === "channel-start") {
				result = {
					...envelope,
					data: diagnosticsHdStartSchema.parse(
						query.kind === "channel-start"
							? await api.encoding.encodings.live.channel.getStartRequest(
									encodingId,
								)
							: await api.encoding.encodings.live.hd.getStartRequest(
									encodingId,
								),
					),
				};
			} else if (query.kind === "summary") {
				const [summary, versions] = await Promise.all([
					stats.get(encodingId),
					encodingVersions(ctx, api, accountId, encodingId, req).catch(
						() => ({}),
					),
				]);
				result = {
					...envelope,
					data: {
						...diagnosticsSummarySchema.pick({ status: true }).parse(summary),
						...versions,
					},
				};
			} else {
				const raw =
					query.kind === "events"
						? await stats.events.list(encodingId, paging)
						: query.kind === "streams"
							? await stats.streams.list(encodingId, paging)
							: query.srtInputId
								? await stats.srt.listBySrtInputId(
										encodingId,
										query.srtInputId,
										paging,
									)
								: await stats.srt.list(encodingId, paging);
				const page = providerPageSchema.parse(raw);
				if (page.items.length > query.limit)
					throw new Error("Provider exceeded page limit");
				const schema =
					query.kind === "events"
						? diagnosticsEventSchema
						: query.kind === "streams"
							? diagnosticsStreamSchema
							: diagnosticsSrtSchema;
				result = {
					...envelope,
					...paging,
					totalCount: page.totalCount,
					nextOffset:
						page.items.length > 0 &&
						query.offset + page.items.length < page.totalCount
							? query.offset + page.items.length
							: null,
					data: page.items.map((item) => schema.parse(item)),
				};
			}
			await writeAuditLog(
				ctx,
				{
					method: "GET",
					path,
					bitmovinAccountId: accountId,
					statusCode: 200,
					durationMs: Date.now() - started,
					request: { liveChannelId: id, runId, ...(final ? {} : query) },
					// Download URLs are bearer capabilities, never durable audit data.
					response:
						final || query.download
							? { ...envelope, data: { available: true } }
							: result,
				},
				req,
			);
			return NextResponse.json(result, {
				headers: {
					"Cache-Control": "private, no-store",
					...(query.download
						? {
								"Content-Disposition": `attachment; filename="live-task-${runId}.json"`,
							}
						: {}),
				},
			});
		} catch (err) {
			const upstream = (err as { httpStatusCode?: unknown } | null)
				?.httpStatusCode;
			const status =
				typeof upstream === "number" && [404, 409, 422].includes(upstream)
					? upstream
					: 502;
			const error =
				status === 404
					? "Provider diagnostics are unavailable or have expired"
					: "Unable to retrieve provider diagnostics";
			// Do not copy SDK message/shortMessage/stack: any can contain signed
			// URLs or input credentials, including on a failed download request.
			await writeAuditLog(
				ctx,
				{
					method: "GET",
					path,
					bitmovinAccountId: accountId,
					statusCode: status,
					durationMs: Date.now() - started,
					request: { liveChannelId: id, runId, ...(final ? {} : query) },
					error,
				},
				req,
			);
			return jsonError(status, error);
		}
	} catch (err) {
		return routeError(err);
	}
}
