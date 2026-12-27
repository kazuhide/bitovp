import { isDeepStrictEqual } from "node:util";
import {
	liveVerificationRequestSchema,
	liveVerificationTargetSchema,
	verificationRequestSha256,
} from "@bitovp/core";
import {
	LiveVerificationConflict,
	liveVerificationReceipt,
	readExecutionEvents,
} from "@bitovp/db";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getServerContext } from "@/lib/server/context";
import {
	jsonError,
	readJson,
	routeError,
	validationError,
} from "@/lib/server/http";
import { liveWriteEnvelope } from "@/lib/server/live-mirror-gate";
import { POST as feederAction } from "../../../feeder-sessions/[id]/actions/route";
import { createFeeder } from "../../../feeder-sessions/handler";
import { POST as channelAction } from "../../[id]/actions/route";
import { requestRecording } from "../../[id]/live-to-vod/handler";
import { POST as createChannel } from "../../route";

const target = liveVerificationTargetSchema.extend({
	channelId: z.uuid(),
	runId: z.uuid(),
});
const stop = z.strictObject({
	action: z.enum(["stop", "stop-feeder"]),
	verificationId: z.uuid(),
	target,
	feederId: z.uuid().optional(),
});
const submit = liveVerificationRequestSchema.extend({
	target,
	body: z.record(z.string(), z.unknown()),
});
const create = z.strictObject({
	action: z.literal("create"),
	verificationId: z.uuid(),
	body: z.record(z.string(), z.unknown()),
});
const dispatch = z.looseObject({
	verificationKey: z.string().min(1),
	requestSha256: z.string().regex(/^[a-f0-9]{64}$/),
	verificationDispatch: z.looseObject({ intentId: z.uuid() }),
});
const schema = z.union([stop, submit, create]);
const conflict = () =>
	jsonError(409, "Unknown or changed verification request or airing");
function internal(req: Request, body: unknown) {
	return new Request(req.url, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

/** Require an actual tenant-scoped EV-01 reservation before spending. */
export async function GET(req: Request) {
	const query = new URL(req.url).searchParams;
	const id = z.uuid().safeParse(query.get("verificationId"));
	if (!id.success) return validationError(id.error);
	try {
		const { prisma, tenant } = await getServerContext();
		const row = await prisma.verificationResourceIntent.findUnique({
			where: { id: id.data },
			select: {
				kind: true,
				organizationId: true,
				scenario: true,
				id: true,
				events: {
					orderBy: { sequence: "asc" },
					select: { eventType: true, details: true },
				},
			},
		});
		if (row?.kind !== "LIVE_CHANNEL")
			return jsonError(404, "Verification not found");
		const requestId = query.get("requestId");
		if (requestId !== null) {
			const execution = readExecutionEvents(row.events);
			const request = [execution.feed, execution.record].find(
				(r) => r?.requestId === requestId,
			);
			if (!request) return jsonError(404, "Request not found");
			return NextResponse.json({
				version: 1,
				verificationId: row.id,
				target: execution.target,
				request,
			});
		}
		return NextResponse.json(
			{
				version: 1,
				verificationId: row.id,
				organizationId: row.organizationId,
				actor: tenant?.isImpersonating ? undefined : tenant?.actor,
				scenario: row.scenario,
			},
			{ headers: { "Cache-Control": "no-store" } },
		);
	} catch (error) {
		return routeError(error);
	}
}

export async function POST(req: Request) {
	const body = schema.safeParse(await readJson(req));
	if (!body.success) return validationError(body.error);
	try {
		const { prisma } = await getServerContext();
		const data = body.data;
		if ("action" in data && data.action === "create") {
			// Validate exactly the request the ordinary route will admit. Keep the
			// outer acknowledgement intact for its separate actor and plan check.
			const inner = dispatch.safeParse(liveWriteEnvelope(data.body).request);
			if (!inner.success) return validationError(inner.error);
			if (inner.data.verificationDispatch.intentId !== data.verificationId)
				return conflict();
			// Preserve the ordinary create session/dispatch fences. A v1 rollback
			// must return 404 even before the first paid create.
			const headers = new Headers(req.headers);
			headers.delete("content-length");
			return createChannel(
				new Request(req.url, {
					method: "POST",
					headers,
					body: JSON.stringify(data.body),
				}),
			);
		}
		const { channelId, ...displayed } = data.target;
		const params = Promise.resolve({ id: channelId });
		if ("action" in data) {
			const intent = await prisma.verificationResourceIntent.findUnique({
				where: { id: data.verificationId },
				select: {
					kind: true,
					localId: true,
					events: {
						select: { eventType: true, details: true },
						orderBy: { sequence: "asc" },
					},
				},
			});
			if (intent?.kind !== "LIVE_CHANNEL" || intent.localId !== channelId)
				return conflict();
			const execution = readExecutionEvents(intent.events);
			if (!isDeepStrictEqual(execution.target, data.target)) return conflict();
			if (data.action === "stop-feeder") {
				if (!data.feederId || execution.feed?.issuedId !== data.feederId)
					return conflict();
				return feederAction(internal(req, { action: "stop" }), {
					params: Promise.resolve({ id: data.feederId }),
				});
			}
			return channelAction(
				internal(req, { action: "stop", target: displayed }),
				{ params },
			);
		}
		const { body: input, ...verification } = data;
		if (verificationRequestSha256(input) !== verification.request.bodySha256)
			return conflict();
		const feed = verification.request.operation === "feed";
		const replay = async () => {
			const issued = await liveVerificationReceipt(prisma, verification);
			if (issued)
				return NextResponse.json(
					feed
						? { id: issued, replayed: true }
						: {
								attemptId: issued,
								liveChannelRunId: displayed.runId,
								replayed: true,
							},
				);
		};
		const existing = await replay();
		if (existing) return existing;
		if (
			feed
				? input.liveChannelId !== channelId || input.switchFromActive
				: typeof input.outputKey !== "string" || !input.outputKey.trim()
		)
			return conflict();
		const response = feed
			? await createFeeder(internal(req, input), verification)
			: await requestRecording(internal(req, input), { params }, verification);
		// Another submission can commit between the first lookup and a capacity
		// or active-recording rejection. Re-read the same request, never enqueue it.
		return response.status === 409 ? ((await replay()) ?? response) : response;
	} catch (error) {
		if (error instanceof LiveVerificationConflict) return conflict();
		return routeError(error);
	}
}
