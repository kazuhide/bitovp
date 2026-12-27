import { DEFAULT_VMAF_MODEL, type EncodingPlan } from "@bitovp/core";
import { localGpuAllowsMeasurement } from "@bitovp/core/local-gpu";
import { z } from "zod";
import { isActiveVmafStatus, type VmafJobListItem } from "@/app/qc/vmaf-shared";
import { bulkIdsSchema, dedupeIds } from "@/lib/bulk-ops";
import { createDemoFileQcRoutes } from "./file-qc-routes";
import type { DemoRouteOptions } from "./runtime";
import {
	computeProfile,
	initialReports,
	measurement,
	type ReportJob,
	reportCsv,
	reportDetail,
	reportJob,
	reportStatus,
	reportSummary,
} from "./vmaf-reports";

const limit = 20;
const path = "/api/vmaf-jobs";

// Mirror submitEncodingJob for both preview and admission. A saved model
// or execution preference alone does not request a measurement.
export function vodRequestsQc({
	qc,
	intakeQc,
}: Pick<EncodingPlan, "qc" | "intakeQc">) {
	return Boolean(
		qc?.vmaf || qc?.psnr || qc?.banding || qc?.gate || qc?.fileQc || intakeQc,
	);
}

export function createDemoQualityRoutes(
	options: DemoRouteOptions & { finishedVod: (id: string) => boolean },
) {
	const { now, json, runtime, readBody, finishedVod } = options;
	const files = createDemoFileQcRoutes(options);
	let reports =
		z.array(reportJob).max(limit).safeParse(runtime.read("vmaf", null)).data ??
		initialReports(now());
	const summaries = new Map<string, VmafJobListItem>();
	const error = (status: number, error: string) => json({ error }, status);
	const status = (job: ReportJob) =>
		reportStatus(job, runtime.stage(job.createdAt));
	function save() {
		runtime.write("vmaf", reports);
		runtime.notify("qc");
	}
	function add(request: ReportJob["request"]) {
		if (reports.length >= limit) return "";
		const id = crypto.randomUUID();
		reports.unshift({
			id,
			createdAt: now(),
			request,
			variation: 1 + (reports.length % 7) / 3,
		});
		save();
		return id;
	}
	function capture(channelId: string) {
		return runtime.qcVmaf() &&
			runtime.gpu() &&
			z.uuid().safeParse(channelId).success
			? add({ channelId })
			: "";
	}
	function remove(id: string) {
		const index = reports.findIndex((job) => job.id === id);
		const job = reports[index];
		if (!job) return "Report not found.";
		if (isActiveVmafStatus(status(job)))
			return "Wait for the measurement to finish.";
		summaries.delete(id);
		reports.splice(index, 1);
	}
	function summary(job: ReportJob) {
		const cached = summaries.get(job.id);
		if (cached?.status === status(job)) return cached;
		const result = reportSummary(
			reportDetail(job, runtime.stage(job.createdAt)),
		);
		summaries.set(job.id, result);
		return result;
	}

	async function route(
		request: Request,
		url: URL,
	): Promise<Response | undefined> {
		const { method } = request;
		const endpoint = url.pathname.replace(/\/$/, "");
		const fileQc = endpoint.startsWith("/api/file-qc/");
		if (!fileQc && !endpoint.startsWith("/api/vmaf-")) return;
		if (!runtime.qcVmaf()) return error(404, "QC/VMAF is turned off.");
		if (fileQc) return files.route(request, url);
		if (endpoint === "/api/vmaf-compute-profiles" && method === "GET")
			return json({
				items: runtime.read("cloudDisabled", false) ? [] : [computeProfile],
			});
		if (endpoint === path && method === "GET") {
			const encoding = url.searchParams.get("encodingJobId");
			const items = reports
				.filter(
					({ request }) =>
						!encoding ||
						("encodingJobId" in request && request.encodingJobId === encoding),
				)
				.map(summary);
			return json({ items, nextCursor: null });
		}
		if (endpoint === path && method === "POST") {
			const parsed = measurement.safeParse(await readBody(request));
			if (!parsed.success) return error(400, "Invalid measurement settings.");
			const input = parsed.data;
			if (!localGpuAllowsMeasurement(input.execution, runtime.gpu()))
				return json(
					{ code: "LOCAL_GPU_DISABLED", error: "Local GPU disabled." },
					409,
				);
			if (
				input.execution.backend === "CLOUD" &&
				runtime.read("cloudDisabled", false)
			)
				return error(409, "Cloud profile disabled.");
			if (!finishedVod(input.encodingJobId))
				return error(409, "Select a finished encoding.");
			const id = add(input);
			return id
				? json(
						{
							id,
							status: "PENDING",
							mode: "VOD",
							model: input.kind ? null : (input.model ?? DEFAULT_VMAF_MODEL),
							...(input.kind
								? { kind: "BANDING", detector: "CAMBI" }
								: input.banding
									? { banding: true }
									: {}),
						},
						201,
					)
				: error(409, "Delete a report to create another.");
		}
		if (endpoint === `${path}/bulk-delete` && method === "POST") {
			const parsed = bulkIdsSchema.safeParse(await readBody(request));
			if (!parsed.success) return error(400, "Invalid report selection.");
			const deleted: string[] = [];
			const skipped: { id: string; reason: string }[] = [];
			for (const id of dedupeIds(parsed.data.ids)) {
				const reason = remove(id);
				if (reason) skipped.push({ id, reason });
				else deleted.push(id);
			}
			if (deleted.length) save();
			return json({ deleted, skipped });
		}
		const match = /^\/api\/vmaf-jobs\/([^/]+)(?:\/(cancel|export))?$/.exec(
			endpoint,
		);
		if (!match) return;
		const job = reports.find((item) => item.id === match[1]);
		if (!job) return error(404, "Report not found.");
		if (method === "DELETE" && !match[2]) {
			const reason = remove(job.id);
			if (reason) return error(409, reason);
			save();
			return new Response(null, { status: 204 });
		}
		if (method === "POST" && match[2] === "cancel") {
			if ("channelId" in job.request)
				return error(409, "Only VOD measurements can be canceled.");
			const cancelRequested = isActiveVmafStatus(status(job));
			if (cancelRequested) {
				job.canceledAt = now();
				save();
			}
			return json({ id: job.id, cancelRequested, stopped: false });
		}
		if (method !== "GET" || match[2] === "cancel") return;
		const report = reportDetail(job, runtime.stage(job.createdAt));
		if (!match[2]) return json(report);
		if (report.status !== "FINISHED") return error(409, "No finished scores.");
		const result = url.searchParams.get("result");
		if (result) {
			const index = report.results.findIndex((row) => row.id === result);
			if (index < 0) return error(404, "Rendition not found.");
			report.results.splice(index + 1);
			report.results.splice(0, index);
			if (report.liveResults)
				report.liveResults = report.liveResults.filter(
					(row) => row.id === result,
				);
		}
		return url.searchParams.get("format") === "csv"
			? reportCsv(report)
			: json({ illustrative: true, ...report });
	}
	return {
		route,
		capture,
		reset() {
			reports = initialReports(now());
			summaries.clear();
			files.reset();
		},
	};
}
