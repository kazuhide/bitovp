import { createHash, randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { isLocalGpuEnabled, vodInputPreviewJobSchema } from "@bitovp/core";
import { localGpuAllows } from "@bitovp/core/local-gpu";
import {
	getCloudTimelineRequirements,
	getVodInputTimelineTrack,
	MAX_VOD_INPUT_IMAGE_PIXELS,
	VOD_INPUT_IMAGE_OUTPUT_PROVIDERS,
	vodInputPreviewRequestSchema,
	vodInputPreviewResultSchema,
} from "@bitovp/core/vod-input-timeline";
import { type AppPrismaClient, DB_NULL, type Prisma } from "@bitovp/db";
import { MediaOperationError } from "../library-editing/process";
import { probeVodInputSources, renderVodInputPreview } from "./media";
import {
	prepareVodInputCloudTimeline,
	prepareVodInputTimeline,
} from "./prepare-timeline";
import type { VodInputBrowserFactory } from "./range-bridge";
import { prepareVodInputImage } from "./still-image";

export const VOD_INPUT_PREVIEW_LEASE_MS = 30_000;
export const VOD_INPUT_PREVIEW_TASK_TIMEOUT_MS = 180_000;
export const VOD_INPUT_PREVIEW_UUID =
	/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
type Reservation = <T>(
	pixels: number,
	signal: AbortSignal,
	work: (signal: AbortSignal) => Promise<T>,
) => Promise<T>;

export function vodInputPreviewAttemptDirectory(
	root: string,
	organizationId: string,
	taskId: string,
	token: string,
): string {
	if (
		!isAbsolute(root) ||
		root.includes("\0") ||
		![organizationId, taskId, token].every((value) =>
			VOD_INPUT_PREVIEW_UUID.test(value),
		)
	)
		throw new MediaOperationError("INVALID_LOCAL_PATH");
	return join(resolve(root), organizationId, taskId, token);
}

const errorMessages: Record<string, string> = {
	LOCAL_GPU_DISABLED: "This operation requires a local GPU.",
	TIMELINE_CLOUD_UNSUPPORTED:
		"These edits or source formats cannot use cloud concatenation. Inspect the sources again or prepare the full timeline.",
	PREPARATION_SOURCE_UNSUPPORTED:
		"Preparation requires measured 8-bit BT.709 SDR video, square pixels and a known frame rate. Inspect the sources again or use a supported source.",
	PREPARATION_OUTPUT_UNSUPPORTED:
		"Preparation requires readable and writable S3-compatible or GCS HMAC output storage.",
	PREPARATION_OUTPUT_UNVERIFIED:
		"The prepared timeline could not be verified in output storage. Prepare it again.",
	TIMELINE_INTERVAL_TOO_SHORT:
		"A video interval is shorter than one output frame. Extend that interval before preparing.",
	SOURCE_CHANGED: "The source changed. Inspect the source again.",
	SOURCE_UNVERIFIED: "The storage provider cannot verify this source version.",
	SOURCE_UNSUPPORTED:
		"The source format or dimensions are not supported for CPU preview.",
	SOURCE_READ_LIMIT:
		"The preview reached its source read limit. Use a shorter preview range.",
	SOURCE_READ_TIMED_OUT: "The source storage did not respond in time.",
	SOURCE_AUDIO_MISSING:
		"Every clip needs an audio stream when sequence audio is enabled.",
	SOURCE_VIDEO_MISSING: "A video clip has no usable video stream.",
	TIMELINE_VIDEO_MISSING: "Choose a video source before creating video output.",
	TIMELINE_GAP_TOO_LONG:
		"Keep leading/trailing gaps within 10 seconds and gaps between clips within 20 seconds.",
	SOURCE_PREVIEW_INVALID: "Recreate the source preview before trying again.",
	SOURCE_RANGE_INVALID:
		"A clip or preview range is outside the measured source duration.",
	PROBE_UNAVAILABLE:
		"The source inspection is unavailable. Inspect the source again.",
	CREDENTIAL_UNAVAILABLE: "A source storage credential is unavailable.",
	RESOURCE_UNAVAILABLE:
		"CPU preview is waiting for worker resources. Try again later.",
	TIMED_OUT:
		"The CPU preview exceeded its time limit. Use a shorter preview range.",
	TASK_EXPIRED: "The preview expired. Create a new preview.",
	IMAGE_UNSUPPORTED:
		"Use a single PNG or JPEG image within the image size limits.",
	IMAGE_OUTPUT_UNSUPPORTED:
		"Choose an output storage location that supports image preparation.",
	IMAGE_OUTPUT_WRITE_FAILED:
		"The prepared image could not be saved to the selected storage.",
	IMAGE_OUTPUT_UNVERIFIED:
		"The saved image could not be verified. Prepare it again.",
	IMAGE_OUTPUT_INVALID:
		"The prepared image has an invalid format or duration. Prepare it again.",
	IMAGE_PREPARE_FAILED: "The image could not be prepared.",
};

/** Durable intent and artifact adoption share the same expiring owner fence. */
export function createVodInputPreviewProcessor(deps: {
	prisma: AppPrismaClient;
	browserFor: VodInputBrowserFactory;
	workDir: string;
	ffmpegPath?: string;
	ffprobePath?: string;
	now?: () => Date;
	signal?: AbortSignal;
	reserve?: Reservation;
	probe?: typeof probeVodInputSources;
	render?: typeof renderVodInputPreview;
	prepareImage?: typeof prepareVodInputImage;
	prepareTimeline?: typeof prepareVodInputTimeline;
	prepareCloudTimeline?: typeof prepareVodInputCloudTimeline;
	heartbeatMs?: number;
}) {
	const now = deps.now ?? (() => new Date());
	return async (raw: unknown) => {
		const { taskId } = vodInputPreviewJobSchema.parse(raw);
		const row = await deps.prisma.vodInputPreviewTask.findUnique({
			where: { id: taskId },
		});
		if (!row) return { status: "MISSING" };
		if (["SUCCEEDED", "FAILED", "CANCELED"].includes(row.status))
			return { status: row.status };
		if (row.expiresAt <= now() || row.cancelRequestedAt) {
			await deps.prisma.vodInputPreviewTask.updateMany({
				where: { id: taskId, status: "PENDING" },
				data: { status: "CANCELED", stage: "CANCELED", finishedAt: now() },
			});
			return { status: "CANCELED" };
		}
		const token = randomUUID();
		const claimed = await deps.prisma.vodInputPreviewTask.updateMany({
			where: {
				id: taskId,
				cancelRequestedAt: null,
				expiresAt: { gt: now() },
				OR: [
					{ status: "PENDING" },
					{
						status: "RUNNING",
						OR: [{ leaseUntil: { lt: now() } }, { leaseUntil: null }],
					},
				],
			},
			data: {
				status: "RUNNING",
				stage: "PREPARING",
				leaseToken: token,
				leaseUntil: new Date(now().getTime() + VOD_INPUT_PREVIEW_LEASE_MS),
				attempts: { increment: 1 },
				startedAt: now(),
				error: DB_NULL,
			},
		});
		if (!claimed.count) return { status: "LEASE_HELD" };
		const directory = vodInputPreviewAttemptDirectory(
			deps.workDir,
			row.organizationId,
			taskId,
			token,
		);
		const controller = new AbortController();
		const intent = vodInputPreviewRequestSchema.safeParse(row.request);
		const cloud =
			intent.success &&
			intent.data.kind === "TIMELINE_PREPARE" &&
			intent.data.mode === "CLOUD_CONCATENATION";
		const timeoutMs =
			row.kind === "TIMELINE_PREPARE" && !cloud
				? 4 * 3600_000
				: VOD_INPUT_PREVIEW_TASK_TIMEOUT_MS;
		const deadline = AbortSignal.timeout(timeoutMs);
		const signal = AbortSignal.any([
			controller.signal,
			deadline,
			...(deps.signal ? [deps.signal] : []),
		]);
		const owner = () => ({
			id: taskId,
			leaseToken: token,
			leaseUntil: { gt: now() },
		});
		const fence = () => ({
			...owner(),
			status: "RUNNING",
			expiresAt: { gt: now() },
			cancelRequestedAt: null,
		});
		const renew = async (stage?: string) => {
			signal.throwIfAborted();
			const changed = await deps.prisma.vodInputPreviewTask.updateMany({
				where: fence(),
				data: {
					leaseUntil: new Date(now().getTime() + VOD_INPUT_PREVIEW_LEASE_MS),
					...(stage ? { stage } : {}),
				},
			});
			if (!changed.count) throw new MediaOperationError("LEASE_LOST");
		};
		let renewing: Promise<void> | undefined;
		const heartbeat = setInterval(() => {
			if (renewing) return;
			renewing = renew()
				.catch(() => controller.abort(new MediaOperationError("LEASE_LOST")))
				.finally(() => {
					renewing = undefined;
				});
		}, deps.heartbeatMs ?? 1000);
		heartbeat.unref();
		let adopted = false;
		let remoteObjectMayRemain = !cloud;
		const cleanupData = () => {
			const preparationCleanup =
				remoteObjectMayRemain &&
				intent.success &&
				intent.data.kind === "TIMELINE_PREPARE"
					? {
							objectPrefix: `${[
								intent.data.output.prefix.replace(/\/$/, ""),
								"bitovp-generated-inputs",
								row.organizationId,
								taskId,
							]
								.filter(Boolean)
								.join("/")}/`,
							attemptId: token,
							remoteObjectMayRemain: true as const,
						}
					: undefined;
			return preparationCleanup ? { result: { preparationCleanup } } : {};
		};
		const failureData = (code: string, canceled = false) => ({
			status: canceled ? "CANCELED" : "FAILED",
			...cleanupData(),
			stage: canceled ? "CANCELED" : "FAILED",
			error: {
				code,
				message: errorMessages[code] ?? "CPU preview could not be completed.",
			},
			leaseToken: null,
			leaseUntil: null,
			finishedAt: now(),
		});
		// A live lease may still record cleanup after task expiry. Only an
		// uncanceled running task may be marked failed. DELETE and the expiry
		// sweep own the final state and timestamps if they won the race.
		const releaseUnadopted = async () => {
			const expired = await deps.prisma.vodInputPreviewTask.updateMany({
				where: { ...fence(), expiresAt: { lte: now() } },
				data: failureData("TASK_EXPIRED"),
			});
			if (expired.count) return { status: "FAILED" };
			const released = await deps.prisma.vodInputPreviewTask.updateMany({
				where: {
					...owner(),
					status: "CANCELED",
					cancelRequestedAt: { not: null },
				},
				data: { ...cleanupData(), leaseToken: null, leaseUntil: null },
			});
			return { status: released.count ? "CANCELED" : "LEASE_LOST" };
		};
		try {
			if (!intent.success) throw intent.error;
			const request = intent.data;
			if (!cloud && !localGpuAllows(request.kind, isLocalGpuEnabled()))
				throw new MediaOperationError("LOCAL_GPU_DISABLED");
			if (
				request.kind !== row.kind ||
				createHash("sha256").update(JSON.stringify(request)).digest("hex") !==
					row.requestHash
			)
				throw new MediaOperationError("INVALID_INTENT");
			let sources: Extract<typeof request, { kind: "PROBE" }>["sources"];
			let result: Prisma.InputJsonObject;
			let artifact: { path: string; size: number; sha256: string } | undefined;
			const reserve: Reservation =
				deps.reserve ??
				(async (_pixels, permitSignal, work) => work(permitSignal));
			const media = {
				browserFor: deps.browserFor,
				ffmpegPath: deps.ffmpegPath,
				ffprobePath: deps.ffprobePath,
				signal,
			};
			if (request.kind === "IMAGE_PREPARE") {
				const outputCredential = await deps.prisma.credential.findUnique({
					where: { id: request.output.credentialId },
					select: { provider: true },
				});
				if (!outputCredential)
					throw new MediaOperationError("CREDENTIAL_UNAVAILABLE");
				if (
					!(VOD_INPUT_IMAGE_OUTPUT_PROVIDERS as readonly string[]).includes(
						outputCredential.provider,
					)
				)
					throw new MediaOperationError("IMAGE_OUTPUT_UNSUPPORTED");
				await mkdir(directory, { recursive: true, mode: 0o700 });
				await renew("IMAGE_PREPARING");
				const prepared = await reserve(
					MAX_VOD_INPUT_IMAGE_PIXELS,
					signal,
					(permitSignal) =>
						(deps.prepareImage ?? prepareVodInputImage)({
							...media,
							signal: permitSignal,
							request,
							organizationId: row.organizationId,
							taskId,
							attemptId: token,
							directory,
						}),
				);
				sources = [request.source, prepared.source];
				result = { prepared };
			} else if (request.kind === "PROBE") {
				sources = request.sources;
				await renew("PROBING");
				result = {
					sources: await reserve(0, signal, (permitSignal) =>
						(deps.probe ?? probeVodInputSources)({
							...media,
							signal: permitSignal,
							sources,
						}),
					),
				};
			} else {
				const probe = await deps.prisma.vodInputPreviewTask.findUnique({
					where: { id: request.probeId },
				});
				if (
					!probe ||
					probe.organizationId !== row.organizationId ||
					probe.id !== row.probeId ||
					probe.kind !== "PROBE" ||
					probe.status !== "SUCCEEDED" ||
					probe.cancelRequestedAt ||
					probe.expiresAt <= now()
				)
					throw new MediaOperationError("PROBE_UNAVAILABLE");
				const probeRequest = vodInputPreviewRequestSchema.parse(probe.request);
				const facts = vodInputPreviewResultSchema.parse(probe.result).sources;
				if (
					probeRequest.kind !== "PROBE" ||
					(cloud &&
						createHash("sha256")
							.update(JSON.stringify(probeRequest))
							.digest("hex") !== probe.requestHash) ||
					!facts ||
					facts.length !== probeRequest.sources.length ||
					facts.some(
						(fact) =>
							!probeRequest.sources.some((source) => source.key === fact.key),
					) ||
					new Set(facts.map((fact) => fact.key)).size !== facts.length
				)
					throw new MediaOperationError("PROBE_UNAVAILABLE");
				sources = probeRequest.sources;
				await mkdir(directory, { recursive: true, mode: 0o700 });
				await renew(cloud ? "PREPARING" : "RENDERING");
				const selectedVideo = cloud
					? new Set(
							getVodInputTimelineTrack(request.document, "video").map(
								(clip) => clip.sourceKey,
							),
						)
					: undefined;
				const pixels = Math.max(
					0,
					...facts.map(({ key, video }) =>
						video && (!selectedVideo || selectedVideo.has(key))
							? video.width * video.height
							: 0,
					),
				);
				if (request.kind === "TIMELINE_PREPARE") {
					const input = {
						...media,
						timeoutMs,
						sources,
						facts,
						request,
						directory,
						organizationId: row.organizationId,
						taskId,
						attemptId: token,
					};
					if (request.mode === "CLOUD_CONCATENATION") {
						const requirements = getCloudTimelineRequirements(
							request.document,
							facts,
						);
						if (!requirements)
							throw new MediaOperationError("TIMELINE_CLOUD_UNSUPPORTED");
						const fillerPixels = requirements.fillerDurationMs
							? requirements.width * requirements.height
							: 0;
						const cloudConcatenation = await reserve(
							Math.max(pixels, fillerPixels),
							signal,
							(permitSignal) =>
								(deps.prepareCloudTimeline ?? prepareVodInputCloudTimeline)({
									...input,
									signal: permitSignal,
									onUpload: () => {
										remoteObjectMayRemain = true;
									},
								}),
						);
						if (cloudConcatenation.filler) remoteObjectMayRemain = true;
						result = { cloudConcatenation };
						if (cloudConcatenation.filler)
							sources = [...sources, cloudConcatenation.filler.source];
					} else {
						const preparation = await reserve(pixels, signal, (permitSignal) =>
							(deps.prepareTimeline ?? prepareVodInputTimeline)({
								...input,
								signal: permitSignal,
							}),
						);
						result = { preparation };
						sources = [...sources, preparation.source];
					}
				} else {
					const rendered = await reserve(pixels, signal, (permitSignal) =>
						(deps.render ?? renderVodInputPreview)({
							...media,
							signal: permitSignal,
							sources,
							facts,
							request,
							directory,
						}),
					);
					if (rendered.path !== join(directory, "preview.mp4"))
						throw new MediaOperationError("OUTPUT_INVALID");
					artifact = rendered;
					result = {
						preview: {
							startMs: request.range.startMs,
							durationMs: rendered.durationMs,
							size: rendered.size,
							sha256: rendered.sha256,
						},
					};
				}
			}
			const credentialIds = [
				...new Set(sources.map((source) => source.credentialId)),
			];
			if (
				(await deps.prisma.credential.count({
					where: { id: { in: credentialIds } },
				})) !== credentialIds.length
			)
				throw new MediaOperationError("CREDENTIAL_UNAVAILABLE");
			await renew("FINALIZING");
			signal.throwIfAborted();
			const completed = await deps.prisma.vodInputPreviewTask.updateMany({
				where: fence(),
				data: {
					status: "SUCCEEDED",
					stage: "READY",
					result: vodInputPreviewResultSchema.parse(result),
					finishedAt: now(),
					leaseToken: null,
					leaseUntil: null,
					...(artifact
						? {
								artifactPath: artifact.path,
								artifactToken: token,
								artifactSize: BigInt(artifact.size),
								artifactSha256: artifact.sha256,
							}
						: {}),
				},
			});
			adopted = completed.count > 0;
			if (!adopted) return await releaseUnadopted();
			return { status: "SUCCEEDED" };
		} catch (error) {
			const latest = await deps.prisma.vodInputPreviewTask.findUnique({
				where: { id: taskId },
			});
			if (latest?.status !== "RUNNING") return await releaseUnadopted();
			const canceled = !!latest.cancelRequestedAt || deps.signal?.aborted;
			const code = deadline.aborted
				? "TIMED_OUT"
				: error instanceof Error &&
						["ResourceUnavailableError", "VmafResourceLeaseError"].includes(
							error.name,
						)
					? "RESOURCE_UNAVAILABLE"
					: error instanceof MediaOperationError
						? error.code
						: row.kind === "TIMELINE_PREPARE"
							? "PREPARATION_FAILED"
							: row.kind === "IMAGE_PREPARE"
								? "IMAGE_PREPARE_FAILED"
								: "PREVIEW_FAILED";
			const settled = await deps.prisma.vodInputPreviewTask.updateMany({
				where: {
					...fence(),
					cancelRequestedAt: latest.cancelRequestedAt ? { not: null } : null,
				},
				data: failureData(code, canceled),
			});
			if (!settled.count) return await releaseUnadopted();
			return { status: canceled ? "CANCELED" : "FAILED" };
		} finally {
			clearInterval(heartbeat);
			controller.abort();
			await renewing;
			if (
				!adopted ||
				row.kind === "IMAGE_PREPARE" ||
				row.kind === "TIMELINE_PREPARE"
			)
				await rm(directory, { recursive: true, force: true });
		}
	};
}
