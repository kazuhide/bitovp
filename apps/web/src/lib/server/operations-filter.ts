import "server-only";
import {
	type AppPrismaClient,
	dbSql,
	type EncodingJobStatus,
	type Prisma,
} from "@bitovp/db";
import {
	type OperationsFilter,
	operationsStatus,
} from "@/lib/operations-filter";

export function operationsAllowed(organizationId: string | undefined) {
	const configured = process.env.GRAFANA_BITOVP_ORG_ID?.trim().toLowerCase();
	return !!configured && configured === organizationId;
}

type ListRow = Prisma.EncodingJobGetPayload<{
	select: {
		id: true;
		name: true;
		labels: true;
		status: true;
		region: true;
		doneSteps: true;
		totalSteps: true;
		error: true;
		bitmovinEncodingId: true;
		bitmovinAccountId: true;
		qcVerdict: true;
		createdAt: true;
		updatedAt: true;
		finishedAt: true;
		fileQcPublicationPhase: true;
	};
}>;

function cohortSql(scope: OperationsFilter) {
	switch (scope.ops) {
		case "submitted":
			return dbSql`true`;
		case "terminal":
			return dbSql`j.status IN ('FINISHED','ERROR','QC_FAILED')`;
		case "status":
			return dbSql`j.status::text = ${operationsStatus(scope.opFilter)}`;
		case "finished":
			return dbSql`j.status='FINISHED' AND j."finishedAt" >= j."createdAt"`;
		case "priority": {
			// Keep the exact PostgreSQL decimal. Casting to JS number would
			// silently attribute a fractional value just above 90 to priority 90.
			const priority =
				scope.opFilter === "Unspecified" ? null : Number(scope.opFilter);
			return dbSql`j.status='FINISHED' AND j."finishedAt" >= j."createdAt"
				AND (CASE WHEN jsonb_typeof(j.plan #> '{bitmovin,schedulingPriority}')='number'
					THEN CASE WHEN (j.plan #> '{bitmovin,schedulingPriority}')::numeric BETWEEN 0 AND 100
					AND (j.plan #> '{bitmovin,schedulingPriority}')::numeric = trunc((j.plan #> '{bitmovin,schedulingPriority}')::numeric)
					THEN (j.plan #> '{bitmovin,schedulingPriority}')::numeric END END)
					IS NOT DISTINCT FROM ${priority}::numeric`;
		}
		case "qc": {
			switch (scope.opResult) {
				case "pass":
					return dbSql`(j."qcVerdict"->'pass')='true'::jsonb`;
				case "fail":
					return dbSql`(j."qcVerdict"->'pass')='false'::jsonb`;
				case "observed":
					return dbSql`jsonb_typeof(j."qcVerdict"->'pass')='boolean'`;
				case "missing":
					return dbSql`jsonb_typeof(j."qcVerdict"->'pass') IS DISTINCT FROM 'boolean'`;
				case "all":
					return dbSql`true`;
				default:
					return dbSql`false`; // no warning or remediation state for VMAF
			}
		}
	}
}

/** Same minimal columns as LIST_SELECT. Tenant-scoped SQL keeps both the
 * keyset cursor and all predicates in a single snapshot, including JSON nulls. */
export function operationsJobs(
	prisma: AppPrismaClient,
	scope: OperationsFilter,
	args: {
		limit: number;
		cursor?: string;
		status?: EncodingJobStatus;
		label?: string;
		qc?: "pass" | "fail";
	},
) {
	const clock =
		scope.ops === "finished" || scope.ops === "priority"
			? dbSql`j."finishedAt"`
			: dbSql`j."createdAt"`;
	return prisma.$queryRaw<ListRow[]>`
		SELECT j.id,j.name,COALESCE(j.labels, ARRAY[]::text[]) AS labels,
            j.status,j.region,j."doneSteps",j."totalSteps",j.error,
			j."bitmovinEncodingId",j."bitmovinAccountId",j."qcVerdict",
			j."createdAt",j."updatedAt",j."finishedAt",j."fileQcPublicationPhase"
		FROM "EncodingJob" j WHERE j.status <> 'DRAFT' AND isfinite(j."createdAt")
		AND ${clock} >= ${new Date(Number(scope.opFrom)).toISOString().slice(0, -1)}::timestamp
		AND ${clock} < ${new Date(Number(scope.opTo)).toISOString().slice(0, -1)}::timestamp
		AND (${cohortSql(scope)})
		AND ${scope.opSample === "all" ? dbSql`true` : dbSql`coalesce('test'=ANY(j.labels),false)=${scope.opSample === "only"}`}
		AND ${args.status ? dbSql`j.status::text=${args.status}` : dbSql`true`}
		AND ${args.label ? dbSql`${args.label}=ANY(j.labels)` : dbSql`true`}
		AND ${args.qc ? dbSql`(j."qcVerdict"->'pass')=to_jsonb(${args.qc === "pass"}::boolean)` : dbSql`true`}
		AND ${args.cursor ? dbSql`(j."createdAt",j.id)<(SELECT c."createdAt",c.id FROM "EncodingJob" c WHERE c.id=${args.cursor}::uuid)` : dbSql`true`}
		ORDER BY j."createdAt" DESC, j.id DESC LIMIT ${args.limit + 1}`;
}

export function operationsFileChecks(
	prisma: AppPrismaClient,
	scope: Extract<OperationsFilter, { ops: "qc" }>,
): Prisma.FileQcJobWhereInput {
	const tagged: Prisma.FileQcJobWhereInput = {
		encodingJob: { is: { labels: { has: "test" } } },
	};
	const selection: Prisma.FileQcJobWhereInput = {
		createdAt: {
			gte: new Date(Number(scope.opFrom)),
			lt: new Date(Number(scope.opTo)),
		},
		direction: scope.opFilter === "File QC intake" ? "INTAKE" : "OUTPUT",
		...(scope.opSample === "only"
			? tagged
			: scope.opSample === "exclude"
				? { NOT: tagged }
				: {}),
	};
	if (scope.opResult === "all") return selection;
	const created = prisma.fileQcJob.fields.createdAt;
	if (scope.opResult === "missing")
		return {
			...selection,
			OR: [
				{ status: { not: "FINISHED" } },
				{ finishedAt: null },
				{ finishedAt: { lt: created } },
				{ verdict: null },
			],
		};
	return {
		...selection,
		status: "FINISHED",
		finishedAt: { gte: created },
		verdict:
			scope.opResult === "observed"
				? { not: null }
				: (
						{
							pass: "PASS",
							warnings: "PASS_WITH_WARNINGS",
							remediation: "NEEDS_REMEDIATION",
							fail: "FAIL",
						} as const
					)[scope.opResult],
	};
}
