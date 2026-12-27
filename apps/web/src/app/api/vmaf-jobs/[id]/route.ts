import type { PooledMetrics } from "@bitovp/core";
import {
	encodingPlanSchema,
	hdrMeasurementOf,
	localVmafExecutionOf,
	publicHlsQcEvidenceOf,
	referencePreparationOf,
	vmafExecutionSchema,
} from "@bitovp/core";
import { watchAzureOutputAccounts } from "@bitovp/db";
import { NextResponse } from "next/server";
import type {
	BandingResultDetail,
	LiveReportMetadata,
	LiveResultDetail,
	QcJobDetail,
	RenditionRef,
	VmafResultDetail,
} from "@/app/qc/vmaf-shared";
import { requestOrganizationId } from "@/lib/passive-request";
import { hasBanding, isBandingOnly } from "@/lib/qc-kind";
import {
	bandingAssessmentOf,
	bandingExecutionOf,
	bandingPooledOf,
} from "@/lib/server/banding-public";
import { getServerContext } from "@/lib/server/context";
import { deleteVmafJobLocally } from "@/lib/server/delete-jobs";
import { requireQcVmafEnabled } from "@/lib/server/feature-flags";
import { invalidIdResponse, jsonError, routeError } from "@/lib/server/http";
import {
	commonReference,
	measuredRendition,
	measurementOf,
	pairDecision,
	publicClock,
	rowReference,
	sampleCheck,
} from "@/lib/server/vmaf-comparison";
import { checkedPreview } from "@/lib/server/vmaf-eligibility";
import {
	downsampleBandingFrameBlob,
	readVmafChartData,
} from "@/lib/server/vmaf-frames";
import { liveScoreReader } from "@/lib/server/vmaf-live-scoring";
import { bandingPreviewDescriptor } from "@/lib/server/vmaf-preview";
import { requiredForQc } from "@/lib/server/vmaf-retention";
import { needsAzureAccountCheck } from "@/lib/vod-azure-outputs";

/**
 * `params.subsample`, when a worker recorded it; null otherwise.
 *
 * `n_subsample=N` scores every Nth frame, so the per-frame series is sparser and
 * the `min` can miss the transient worst frame while the pooled mean barely moves.
 * Two reports can be the same scoring generation and still not be comparable on
 * their minima, so this has to reach the UI. Absent ⇒ full precision, which is
 * every report written before the worker recorded it and every run with the env
 * unset (the default).
 */
function subsampleOf(params: unknown): number | null {
	if (typeof params !== "object" || params === null) {
		return null;
	}
	const value = (params as { subsample?: unknown }).subsample;
	return typeof value === "number" && Number.isInteger(value) && value > 1
		? value
		: null;
}

import {
	publicVmafTaskSelect,
	publicVmafTasks,
} from "@/lib/server/vmaf-task-progress";

type RouteParams = { params: Promise<{ id: string }> };

/**
 * VMAF report detail. Returns the job + each result's renditionRef + EXACT
 * pooled metrics + a DOWNSAMPLED per-frame series (gunzip framesGzip →
 * bucket-min downsample to ≤ DOWNSAMPLE_CAP, worst frame pinned). The raw
 * blob can be ~270k frames (3h clip) — only the downsampled series crosses to
 * the browser; the full data is reachable via the export route.
 */
export async function GET(req: Request, { params }: RouteParams) {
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
	try {
		const ctx = await getServerContext();
		const job = await ctx.prisma.vmafJob.findUnique({
			where: { id },
			select: {
				id: true,
				encodingJobId: true,
				triggerKey: true,
				// The linked encoding's name (plan.name) — the report's human title.
				// LIVE jobs have no encodingJob, so this resolves to null.
				encodingJob: { select: { name: true, plan: true, status: true } },
				mode: true,
				model: true,
				scoringVersion: true,
				params: true,
				status: true,
				error: true,
				totalUnits: true,
				doneUnits: true,
				cores: true,
				threads: true,
				concurrency: true,
				createdAt: true,
				updatedAt: true,
				results: {
					orderBy: { createdAt: "asc" },
					select: {
						id: true,
						renditionRef: true,
						provenance: true,
						pooled: true,
					},
				},
			},
		});
		if (!job) {
			return jsonError(404, "Not found");
		}

		const bandingOnly = isBandingOnly(job.params);
		const bandingEnabled = hasBanding(job.params);
		const results: VmafResultDetail[] = [];
		const liveResults: LiveResultDetail[] = [];
		const bandingResults: BandingResultDetail[] = [];
		// Resolve public metadata once for all results. A missing credential
		// removes its media links without hiding the historical measurements.
		const previewJob =
			job.results.length && needsAzureAccountCheck(job.encodingJob?.plan)
				? {
						...job,
						currentAzureAccounts: await watchAzureOutputAccounts(
							ctx.prisma,
							job.encodingJob?.plan,
						).catch(() => new Map<string, string>()),
					}
				: job;
		// A separate cache contract prevents old tabs receiving synchronized media.
		const v2 = req.headers.get("x-bitovp-vmaf") === "2";
		const ids = [
			...new Set(
				(req.headers.get("x-bitovp-compare-jobs") ?? "")
					.split(",")
					.filter((x) => x && x !== id),
			),
		];
		if (v2 && (ids.length > 5 || ids.some((x) => invalidIdResponse(x))))
			return jsonError(400, "Invalid comparison scope");
		const canCompare =
			v2 &&
			!bandingOnly &&
			job.mode === "VOD" &&
			job.status === "FINISHED" &&
			process.env.BITOVP_DISABLE_VMAF_COMPARISON !== "1";
		const peers =
			canCompare && ids.length
				? await ctx.prisma.vmafJob.findMany({
						where: {
							id: { in: ids },
							organizationId: requestOrganizationId(ctx),
							mode: "VOD",
							status: "FINISHED",
						},
						select: {
							id: true,
							model: true,
							scoringVersion: true,
							results: { take: 128, select: { id: true, provenance: true } },
						},
					})
				: [];
		const entries = (report: {
			model: string;
			scoringVersion: number;
			results: { id: string; provenance: unknown }[];
		}) =>
			report.results.slice(0, 128).map((item) => {
				const e = measurementOf(item);
				return {
					id: item.id,
					measurement:
						e &&
						e.model === report.model &&
						e.scoringVersion === report.scoringVersion
							? e
							: null,
				};
			});
		const comparisonRows = canCompare
			? [...entries(job), ...peers.flatMap(entries)]
			: [];
		const measured = new Map(
			comparisonRows.map((row) => [row.id, row.measurement]),
		);
		// Do not make later rows' eligibility depend on the time spent decoding
		// earlier charts. Bound simultaneous storage requests across the report.
		const previews = new Map<
			string,
			Awaited<ReturnType<typeof checkedPreview>>
		>();
		if (v2 && !bandingOnly) {
			const pending = job.results.values();
			await Promise.all(
				Array.from({ length: Math.min(job.results.length, 4) }, async () => {
					for (const r of pending) {
						req.signal.throwIfAborted();
						const signal = AbortSignal.any([
							req.signal,
							AbortSignal.timeout(6000),
						]);
						previews.set(
							r.id,
							await checkedPreview(
								ctx,
								signal,
								id,
								previewJob,
								r,
								requestOrganizationId(ctx),
							),
						);
					}
				}),
			);
		}
		for (const r of job.results) {
			req.signal.throwIfAborted();
			const stored = await ctx.prisma.vmafResult.findFirst({
				where: { id: r.id, vmafJobId: id },
				select: { framesGzip: true },
			});
			req.signal.throwIfAborted();
			if (!stored) throw new Error("VMAF result is no longer available");
			const evidence = v2 && !bandingOnly ? measurementOf(r) : null;
			const check = sampleCheck(evidence);
			const reader =
				job.mode === "LIVE" && !bandingOnly
					? liveScoreReader(r.pooled, stored.framesGzip, job.status)
					: undefined;
			if (!stored.framesGzip) reader?.finish();
			const series =
				!bandingOnly && stored.framesGzip
					? await readVmafChartData(
							stored.framesGzip,
							undefined,
							req.signal,
							evidence?.clock ? check.observe : undefined,
							reader,
						)
					: {
							frames: [],
							frameCount: 0,
							distribution: null,
							diagnosticFrames: [],
						};
			// LIVE results carry the PR6a alignment block in pooled.live; lift it
			// out so the report can render the live panels (VOD pooled has no live).
			const bandingSeries =
				bandingEnabled && stored.framesGzip
					? await downsampleBandingFrameBlob(
							stored.framesGzip,
							undefined,
							req.signal,
						)
					: undefined;
			const bandingPooled = bandingEnabled
				? bandingPooledOf(r.pooled)
				: undefined;
			if (
				bandingEnabled &&
				(!bandingPooled ||
					!bandingSeries ||
					bandingPooled.frameCount !== bandingSeries.frameCount)
			)
				throw new Error("Banding result has incomplete full-frame evidence");
			const bandingData = bandingPooled
				? {
						bandingFrames: bandingSeries?.frames ?? [],
						bandingFrameCount: bandingSeries?.frameCount ?? 0,
						bandingExecution: bandingExecutionOf(r.provenance),
						bandingAssessment: bandingAssessmentOf(r.pooled),
						bandingPreview: bandingPreviewDescriptor(
							id,
							previewJob,
							r,
							requestOrganizationId(ctx),
						),
					}
				: {};
			if (bandingOnly) {
				if (!bandingPooled)
					throw new Error("Banding pooled metrics are missing");
				bandingResults.push({
					id: r.id,
					renditionRef: r.renditionRef as RenditionRef,
					pooled: { banding: bandingPooled },
					...bandingData,
				});
				continue;
			}
			const validClock = check.valid() && reader?.diagnosticFrameCount !== null;
			if (!validClock) measured.set(r.id, null);
			const pooledRaw = (r.pooled ?? {}) as PooledMetrics & {
				live?: LiveReportMetadata;
				banding?: unknown;
				bandingAssessment?: unknown;
			};
			const {
				live: _rawLive,
				banding: _banding,
				bandingAssessment: _assessment,
				...pooled
			} = pooledRaw;
			const localExecution = localVmafExecutionOf(r.provenance);
			const referencePreparation = referencePreparationOf(r.provenance);
			const hdrMeasurement = hdrMeasurementOf(r.provenance);
			const hlsSource = publicHlsQcEvidenceOf(r.provenance);
			const live = reader?.alignment;
			const row: Omit<VmafResultDetail, "pooled"> = {
				id: r.id,
				renditionRef: measuredRendition(r, r.renditionRef as RenditionRef),
				...bandingData,
				frames: series.frames,
				frameCount: series.frameCount,
				distribution: series.distribution,
				preview: previews.get(r.id) ?? { unavailableReason: "RELOAD_REQUIRED" },
				...(v2
					? {
							comparison: {
								version: 2 as const,
								reference: rowReference(job, r),
								clock: validClock ? publicClock(evidence) : null,
								pairs: {},
							},
						}
					: {}),
				...(localExecution ? { localExecution } : {}),
				...(referencePreparation ? { referencePreparation } : {}),
				...(hdrMeasurement ? { hdrMeasurement } : {}),
				...(hlsSource ? { hlsSource } : {}),
				...(live ? { live } : {}),
			};
			if (reader) {
				const scoring = reader.summary();
				liveResults.push({
					...row,
					scoring,
					pooled: reader.pooled,
					diagnosticPooled: reader.diagnosticPooled,
					diagnosticFrameCount: reader.diagnosticFrameCount,
					diagnosticFrames: (series.diagnosticFrames ?? []).map(
						reader.diagnostic,
					),
				});
				// Older clients compare every result unconditionally.
				if (scoring.status === "comparable" && reader.pooled)
					results.push({ ...row, pooled: reader.pooled });
			} else {
				results.push({
					...row,
					pooled: {
						...pooled,
						...(bandingPooled ? { banding: bandingPooled } : {}),
					},
				});
			}
		}

		// Both detail responses must agree before a cross-report comparison is
		// offered. Each endpoint has inspected its own full series, never the peer's.
		for (const r of results) {
			if (!r.comparison || !measured.has(r.id)) continue;
			for (const other of comparisonRows) {
				if (other.id !== r.id)
					r.comparison.pairs[other.id] = pairDecision(
						measured.get(r.id) ?? null,
						measured.get(other.id) ?? null,
					);
			}
		}
		const execution =
			vmafExecutionSchema.safeParse(
				typeof job.params === "object" &&
					job.params !== null &&
					"execution" in job.params
					? job.params.execution
					: { backend: "LOCAL" },
			).data ?? null;
		const computeTasks =
			execution?.backend === "CLOUD"
				? publicVmafTasks(
						await ctx.prisma.vmafComputeTask.findMany({
							where: { vmafJobId: id },
							orderBy: [{ createdAt: "asc" }, { attempt: "asc" }],
							select: publicVmafTaskSelect,
						}),
					)
				: [];
		const plan = job.encodingJob?.plan as
			| { bitmovin?: { decodingErrorMode?: unknown } }
			| undefined;
		const decodingErrorMode =
			encodingPlanSchema.shape.bitmovin.shape.decodingErrorMode.safeParse(
				plan?.bitmovin?.decodingErrorMode,
			).data;
		const common = {
			decodingErrorMode,
			execution,
			computeTasks,
			id: job.id,
			encodingJobId: job.encodingJobId,
			...(requiredForQc(job, job.encodingJob?.status)
				? { requiredForQc: true }
				: {}),
			encodingName: job.encodingJob?.name ?? null,
			mode: job.mode,
			scoringVersion: job.scoringVersion,
			subsample: subsampleOf(job.params),
			status: job.status,
			error: job.error,
			totalUnits: job.totalUnits,
			doneUnits: job.doneUnits,
			cores: job.cores,
			threads: job.threads,
			concurrency: job.concurrency,
			createdAt: job.createdAt.toISOString(),
			updatedAt: job.updatedAt.toISOString(),
			// A common heading requires agreement across every returned row.
			reference: commonReference(job),
		};
		const payload: QcJobDetail = bandingOnly
			? {
					...common,
					kind: "BANDING",
					detector: "CAMBI",
					model: null,
					banding: true,
					reference: null,
					subsample: null,
					results: bandingResults,
				}
			: {
					...common,
					model: job.model,
					...(bandingEnabled ? { banding: true } : {}),
					results,
					...(job.mode === "LIVE" && { liveResults }),
				};
		return NextResponse.json(payload, {
			headers: {
				"Cache-Control": "private, no-store",
				Vary: "x-bitovp-vmaf, x-bitovp-compare-jobs",
			},
		});
	} catch (err) {
		return routeError(err);
	}
}

/**
 * Delete a finished VMAF report (its frame report). LOCAL records only — VMAF
 * is entirely our own libvmaf pipeline, so there is no Bitmovin resource and
 * nothing in object storage to touch.
 *
 * Terminal-only: only FINISHED and ERROR are deletable. PENDING / RUNNING
 * return 409 (the worker is still scoring) so an in-flight run never loses its
 * row mid-write.
 *
 * The delete itself (atomic terminal guard, FK cascade, audit) lives in the
 * shared `deleteVmafJobLocally` helper, which the bulk-delete route runs per id.
 */
export async function DELETE(req: Request, { params }: RouteParams) {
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
	try {
		const outcome = await deleteVmafJobLocally(await getServerContext(), id, {
			req,
		});
		if (!outcome.ok) {
			return jsonError(
				outcome.code === "NOT_FOUND" ? 404 : 409,
				outcome.message,
				outcome.code === "ACTIVE" && outcome.qcCode
					? { code: outcome.qcCode }
					: undefined,
			);
		}
		return NextResponse.json({ id, deleted: true });
	} catch (err) {
		return routeError(err);
	}
}
