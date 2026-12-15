import {
	fileQcDirectionSchema,
	qcProfileRulesSchema,
	standardFileQcProfileSchema,
} from "@bitovp/core";
import { z } from "zod";
import type { FileQcProfileItem } from "@/app/qc/files/file-qc-shared";
import {
	demoFileQcSamples,
	fileQcDetail,
	fileQcListItem,
} from "./file-qc-fixtures";
import type { DemoRecord } from "./fixtures";

const profilesPath = "/api/file-qc/profiles";
const jobsPath = "/api/file-qc/jobs";
const maxProfiles = 25;
const reviewSchema = z.strictObject({
	reviewStatus: z.enum(["OPEN", "CONFIRMED", "WAIVED", "FALSE_POSITIVE"]),
	expectedReviewedAt: z.iso.datetime().nullable(),
	reviewNote: z.string().trim().min(1).max(1000).optional(),
});
const fields = z.strictObject({
	name: z.string().trim().min(1).max(120),
	description: z.string().trim().max(2000),
	rules: qcProfileRulesSchema,
});
const createProfile = fields.extend({
	slug: z
		.string()
		.max(80)
		.regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
	direction: fileQcDirectionSchema,
	description: fields.shape.description.default(""),
});
const updateProfile = fields
	.partial()
	.extend({ expectedRevision: z.int().positive() })
	.refine((data) => Object.keys(data).length > 1);

export function createDemoFileQcRoutes({
	json,
	readBody,
	now,
}: {
	json: (value: unknown, status?: number) => Response;
	readBody: (request: Request) => Promise<DemoRecord>;
	now: () => number;
}) {
	let samples = demoFileQcSamples(now());
	const profiles: FileQcProfileItem[] = [];
	const error = (status: number, message: string) =>
		json({ error: message }, status);

	async function route(
		request: Request,
		url: URL,
	): Promise<Response | undefined> {
		const { method } = request;
		const path = url.pathname.replace(/\/$/, "");
		if (!path.startsWith("/api/file-qc/")) return;

		if (path === profilesPath && method === "GET")
			return json({
				standards: standardFileQcProfileSchema.options,
				items: profiles,
			});
		if (path === profilesPath && method === "POST") {
			const result = createProfile.safeParse(await readBody(request));
			if (!result.success) return error(400, "Invalid QC profile.");
			if (profiles.some((p) => p.slug === result.data.slug))
				return error(409, "This profile slug is taken.");
			if (profiles.length >= maxProfiles)
				return error(400, "Reset the demo to create more profiles.");
			const profile = {
				...result.data,
				id: crypto.randomUUID(),
				revision: 1,
				isBuiltIn: false,
			};
			profiles.push(profile);
			return json(profile, 201);
		}
		const profileId = /^\/api\/file-qc\/profiles\/([^/]+)$/.exec(path)?.[1];
		if (profileId && method === "PATCH") {
			const result = updateProfile.safeParse(await readBody(request));
			if (!result.success) return error(400, "Invalid QC profile change.");
			const { expectedRevision, ...changes } = result.data;
			const profile = profiles.find((p) => p.id === profileId);
			if (!profile) return error(404, "QC profile not found.");
			if (profile.revision !== expectedRevision)
				return error(409, "The profile has changed.");
			Object.assign(profile, changes);
			profile.revision++;
			return json(profile);
		}

		if (path === jobsPath && method === "GET")
			return json({
				items: samples.map((sample) =>
					fileQcListItem(
						sample,
						url.searchParams.get("includeSummary") === "1",
					),
				),
			});
		const job =
			/^\/api\/file-qc\/jobs\/([^/]+)(?:\/(remediations|findings\/([^/]+)))?$/.exec(
				path,
			);
		if (!job) return;
		const sample = samples.find((s) => s.id === job[1]);
		if (!sample) return error(404, "File QC report not found.");
		if (method === "GET" && !job[2] && !url.searchParams.has("series"))
			return json(fileQcDetail(sample));
		if (method === "GET" && job[2] === "remediations")
			return json({ jobs: [] });
		if (method === "PATCH" && job[3]) {
			const result = reviewSchema.safeParse(await readBody(request));
			if (!result.success) return error(400, "Invalid finding review.");
			const finding = sample.findings.find((f) => f.id === job[3]);
			if (!finding) return error(404, "Finding not found.");
			const { expectedReviewedAt, reviewStatus, reviewNote } = result.data;
			if (finding.reviewedAt !== expectedReviewedAt)
				return error(409, "This review has changed.");
			if (
				!reviewNote &&
				(reviewStatus === "WAIVED" ||
					(reviewStatus === "FALSE_POSITIVE" && finding.severity === "WARN"))
			)
				return error(400, "Provide a review reason.");
			finding.reviewStatus = reviewStatus;
			finding.reviewNote = reviewNote ?? null;
			finding.reviewedAt = new Date(
				Math.max(
					now(),
					expectedReviewedAt ? Date.parse(expectedReviewedAt) + 1 : 0,
				),
			).toISOString();
			return json(finding);
		}
	}
	return {
		route,
		reset() {
			samples = demoFileQcSamples(now());
			profiles.length = 0;
		},
	};
}
