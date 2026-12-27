import {
	DEFAULT_VMAF_MODEL,
	effectiveLivePlanForRun,
	enumerateLiveCaptureTargets,
	handOffInspection,
	historicalLiveChannelPlanSchema,
	isLocalGpuEnabled,
	liveOutputFingerprint,
	masterKeyFromEnv,
	VMAF_SCORING_VERSION,
	vmafModelNameSchema,
	vmafSourceFor,
} from "@bitovp/core";
import { localGpuAllows } from "@bitovp/core/local-gpu";
import {
	LIVE_VMAF_RUN_SELECT,
	type Prisma,
	readLiveVmafOutputs,
	readLiveVmafSource,
} from "@bitovp/db";
import { NextResponse } from "next/server";
import { z } from "zod";
import { customerErrorDetails } from "@/lib/customer-error";
import { getServerContext } from "@/lib/server/context";
import { requireQcVmafEnabled } from "@/lib/server/feature-flags";
import {
	invalidIdResponse,
	jsonError,
	localGpuDisabledResponse,
	readJson,
	routeError,
	validationError,
} from "@/lib/server/http";
import {
	checkLiveCaptureReadiness,
	LIVE_CAPTURE_READ_TIMEOUT_MS,
} from "@/lib/server/live-capture-readiness";
import {
	latestScheduleBinding,
	rejectAisaGraphMutation,
} from "@/lib/server/live-channel-mutation-guard";
import { getVmafQueue } from "@/lib/server/queue";
import { browserForCredentialId } from "@/lib/server/storage";

type RouteParams = { params: Promise<{ id: string }> };
const channelSelect = {
	stepLog: true,
	organizationId: true,
	id: true,
	origin: true,
	runs: latestScheduleBinding,
	status: true,
	plan: true,
	bitmovinEncodingId: true,
} as const;
const unobservable = () =>
	jsonError(
		409,
		"Capture readiness could not be verified. Check output settings and read access, then try again.",
		customerErrorDetails("LIVE_VMAF_READINESS_UNOBSERVABLE"),
	);

/**
 * "Capture VMAF" on a pseudo-live channel (P4-PR6b). Creates a LIVE VmafJob
 * whose params name the channel + a capture window, then enqueues it on the
 * vmaf-runner queue (the worker dispatches LIVE → the live VMAF processor).
 *
 * Gated to RUNNING channels that have an attached feeder session — the live
 * VMAF capture needs the looping feeder source as the reference, so a real
 * external feed (no known source) cannot be scored this way. The window is
 * the recent-segment span to align (default 120s).
 */
const bodySchema = z.object({
	/** Recent-output capture window in seconds (the DVR tail to score). */
	windowSeconds: z.coerce.number().int().min(10).max(600).default(120),
	/** libvmaf model (filename-safe charset; see vmafModelNameSchema). */
	model: vmafModelNameSchema.default(DEFAULT_VMAF_MODEL),
});

export async function POST(req: Request, { params }: RouteParams) {
	// : OFF means this surface does not exist for the deployment.
	// The recovery pair (qc-override, qc-report) is deliberately NOT gated.
	const disabled = await requireQcVmafEnabled();
	if (disabled) {
		return disabled;
	}
	const { id } = await params;
	const invalid = invalidIdResponse(id);
	if (invalid) {
		return invalid;
	}
	const parsed = bodySchema.safeParse((await readJson(req)) ?? {});
	if (!parsed.success) {
		return validationError(parsed.error);
	}
	if (!localGpuAllows("LIVE_CAPTURE_VMAF", isLocalGpuEnabled()))
		return localGpuDisabledResponse();
	const { windowSeconds, model } = parsed.data;
	try {
		// Fail fast: the worker must decrypt the output + source credentials to
		// list/download segments — a broken MASTER_KEY would just wedge the job.
		masterKeyFromEnv();
		const ctx = await getServerContext();
		const channel = await ctx.prisma.liveChannel.findUnique({
			where: { id },
			select: channelSelect,
		});
		if (!channel) {
			return jsonError(404, "Not found");
		}
		const refusal = rejectAisaGraphMutation(channel, ctx.tenant);
		if (refusal) return refusal;
		if (channel.status !== "RUNNING") {
			return jsonError(
				409,
				`VMAF capture needs a RUNNING channel (status: ${channel.status})`,
				customerErrorDetails("LIVE_VMAF_NOT_RUNNING", {
					status: channel.status,
				}),
			);
		}
		// (d): the worker's capture throws when the target output
		// cannot be read back — but only AFTER the job is queued and the
		// operator has walked away. Refuse HERE, so the channel learns at the
		// click rather than from a failed job.
		//
		// The predicate was `kind !== "S3"`, mirrored from the worker, and the
		// worker's own message said "S3-family" while its check said S3.
		// Akamai Object Storage is
		// GENERIC_S3 (C10), so an AOS channel could not be measured at all —
		// while the capture primitive it would have used lists through a
		// provider-agnostic browser and explicitly handles S3-compatible
		// stores. Both sites now ask the same shared rule, which is the point:
		// this rail exists to say what the worker will say, and it can only do
		// that if it is the same sentence.
		const parsedPlan = historicalLiveChannelPlanSchema.safeParse(channel.plan);
		if (!parsedPlan.success) return unobservable();
		if (parsedPlan.success) {
			// EVERY target, not just the first (review of #190).
			//
			// `enumerateLiveCaptureTargets` returns one per VIDEO rendition and
			// each carries its own `destination.outputKey`; the worker scores all
			// of them. Inspecting `[0]` made this rail the same SENTENCE as the
			// worker over a different POPULATION — a plan whose first rendition
			// lands on readable storage and whose second lands on MSL returned
			// 201 here and threw there, which is exactly the walked-away failure
			// (d) exists to prevent.
			for (const target of enumerateLiveCaptureTargets(parsedPlan.data)) {
				if (!target.segmentNaming.includes("%number%")) {
					return jsonError(
						409,
						`VMAF capture needs %number% in segment naming for rendition "${target.renditionKey}" to order captured segments; encoding remains available.`,
						customerErrorDetails("LIVE_VMAF_SEGMENT_NUMBER_REQUIRED", {
							rendition: target.renditionKey,
						}),
					);
				}
				const output = parsedPlan.data.outputs.find(
					(o) => o.key === target.outputKey,
				);
				if (!output) {
					continue;
				}
				const source = vmafSourceFor(output);
				if (!source.streamable) {
					return jsonError(
						409,
						`live VMAF capture cannot use output "${output.key}" (${output.kind}) for rendition "${target.renditionKey}": ${source.reason}`,
						customerErrorDetails("LIVE_VMAF_OUTPUT_UNREADABLE", {
							output: output.key,
							rendition: target.renditionKey,
						}),
					);
				}
			}
		}
		// Pin the exact running generation before any storage I/O.
		const currentRun = await ctx.prisma.liveChannelRun.findFirst({
			where: { liveChannelId: id, organizationId: channel.organizationId },
			orderBy: { seq: "desc" },
			select: LIVE_VMAF_RUN_SELECT,
		});

		if (
			currentRun?.status !== "RUNNING" ||
			currentRun.organizationId !== channel.organizationId ||
			currentRun.liveChannelId !== id ||
			!currentRun.bitmovinEncodingId ||
			currentRun.bitmovinEncodingId !== channel.bitmovinEncodingId
		)
			return unobservable();
		const effectivePlan = effectiveLivePlanForRun(parsedPlan.data, currentRun);
		if (!effectivePlan) return unobservable();
		// The source and output must come from the same airing. Only the server
		// chooses the feeder and the attempt. Revalidate both after storage I/O.
		const outputs = await readLiveVmafOutputs(
			ctx.prisma,
			currentRun,
			effectivePlan,
		);
		if (!outputs) return unobservable();
		const airing = { run: currentRun, plan: channel.plan, outputs };
		const source = await readLiveVmafSource(ctx.prisma, airing);
		if (!source)
			return jsonError(
				409,
				"VMAF capture needs one confirmed pseudo-live feeder for this airing. Check that the looping source is connected and has not switched.",
				customerErrorDetails("LIVE_VMAF_FEEDER_REQUIRED"),
			);
		// #253: the HLS observer's sticky, any-rendition publish flag is not
		// capture readiness. Inspect the worker's actual TS/fMP4 targets instead.
		const readiness = await checkLiveCaptureReadiness(
			effectivePlan,
			{
				createdAt: currentRun.createdAt,
				providerAcceptedAt: source.providerAcceptedAt,
				windowSeconds,
			},
			async (credentialId) => {
				const locations = outputs.filter(
					(o) => o.credentialId === credentialId,
				);
				const expected = locations[0];
				if (!expected) return null;
				const browser = await browserForCredentialId(
					ctx,
					credentialId,
					(config) =>
						locations.some(
							(o) =>
								liveOutputFingerprint(
									{ provider: o.provider, config },
									credentialId,
									o.bucket,
								) !== o.fingerprint,
						),
					{
						expectedCredential: {
							provider: expected.provider,
							updatedAt: expected.updatedAt,
						},
						requireCredentialEndpoint: true,
						readTimeoutMs: LIVE_CAPTURE_READ_TIMEOUT_MS,
					},
				);
				return browser === "stopped" ? null : browser;
			},
		);
		if (readiness.kind === "unobservable") return unobservable();
		if (readiness.kind === "awaiting") {
			return jsonError(
				409,
				"Not every capture target has current-run segments yet. Check the input and output, wait briefly, then capture again.",
				customerErrorDetails("LIVE_VMAF_FIRST_SEGMENT_PENDING"),
			);
		}
		const job = await ctx.prisma.$transaction(async (tx) => {
			// Existing writers use both channel → run (Start) and run → channel
			// (terminal reconcile). Never wait while holding either row: a busy
			// exact identity is a retryable refusal, not readiness. Returning null
			// ends this read-only transaction and releases any acquired lock.
			const channels = await tx.$queryRaw<
				{ id: string }[]
			>`SELECT "id" FROM "LiveChannel" WHERE "id" = ${id}::uuid FOR UPDATE SKIP LOCKED`;
			if (channels.length !== 1) return null;
			const runs = await tx.$queryRaw<
				{ id: string }[]
			>`SELECT "id" FROM "LiveChannelRun" WHERE "id" = ${currentRun.id}::uuid FOR UPDATE SKIP LOCKED`;
			if (runs.length !== 1) return null;
			const publishers = await tx.$queryRaw<
				{ id: string }[]
			>`SELECT "id" FROM "FeederSession" WHERE "id" = ${source.receipt.feederSessionId}::uuid AND "liveChannelRunId" = ${currentRun.id}::uuid FOR UPDATE SKIP LOCKED`;
			if (publishers.length !== 1) return null;
			const attempts = await tx.$queryRaw<
				{ id: string }[]
			>`SELECT "id" FROM "FeederPushAttempt" WHERE "id" = ${source.receipt.feederPushAttemptId}::uuid AND "feederSessionId" = ${source.receipt.feederSessionId}::uuid AND "liveChannelRunId" = ${currentRun.id}::uuid FOR UPDATE SKIP LOCKED`;
			if (attempts.length !== 1) return null;
			const latestChannel = await tx.liveChannel.findUnique({
				where: { id },
				select: channelSelect,
			});
			const latestRun = await tx.liveChannelRun.findFirst({
				where: { liveChannelId: id, organizationId: channel.organizationId },
				orderBy: { seq: "desc" },
				select: LIVE_VMAF_RUN_SELECT,
			});
			// Bind immutable run fields via the receipt. A playlist poll can
			// update originObservation between these two reads without changing them.
			if (
				latestRun?.status !== "RUNNING" ||
				JSON.stringify(latestChannel) !== JSON.stringify(channel)
			)
				return null;
			const lockedOutputs = await readLiveVmafOutputs(
				tx,
				latestRun,
				effectivePlan,
			);
			if (!lockedOutputs) return null;
			const lockedSource = await readLiveVmafSource(tx, {
				run: latestRun,
				plan: channel.plan,
				outputs: lockedOutputs,
			});
			const admittedAt = Date.now();
			if (
				!lockedSource ||
				lockedSource.receipt.proofSha256 !== source.receipt.proofSha256 ||
				admittedAt < readiness.checkedAt ||
				admittedAt >= readiness.expiresAt
			)
				return null;
			return tx.vmafJob.create({
				data: {
					// The worker freezes the window at createdAt. Persist the same
					// instant that passed the final checks, after any lock wait.
					createdAt: new Date(admittedAt),
					mode: "LIVE",
					model,
					// Explicit, not the column default: the default is 1 so the migration
					// labels historical rows correctly, which means a new row relying on
					// it would claim to be pre-fix.
					scoringVersion: VMAF_SCORING_VERSION,
					status: "PENDING",
					handoffKind: "LIVE_VMAF",
					params: {
						liveChannelId: id,
						windowSeconds,
						liveChannelRunId: currentRun.id,
						liveSource: source.receipt,
					} as Prisma.InputJsonValue,
				},
				select: { id: true },
			});
		});
		if (!job) return unobservable();
		const result = await handOffInspection<{ status: string }>(
			{ status: "PENDING" },
			() =>
				getVmafQueue().add(
					"vmaf",
					{ vmafJobId: job.id },
					{ jobId: job.id, removeOnComplete: 1000, removeOnFail: 1000 },
				),
			() =>
				ctx.prisma.vmafJob.findUnique({
					where: { id: job.id, mode: "LIVE" },
					select: { status: true },
				}),
		);
		return NextResponse.json(
			{
				id: job.id,
				mode: "LIVE",
				status: result.row.status,
				windowSeconds,
				code: result.code,
			},
			{ status: result.status },
		);
	} catch (err) {
		return routeError(err);
	}
}
