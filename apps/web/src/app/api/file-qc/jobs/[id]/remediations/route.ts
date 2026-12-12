import { createHash, randomUUID } from "node:crypto";
import { remediationRecipeSchema } from "@bitovp/core";
import {
	createRemediationJob,
	FileQcInvalidRequest,
	FileQcRequestConflict,
	type Prisma,
} from "@bitovp/db";
import { NextResponse } from "next/server";
import { z } from "zod";
import { authorizeFileQcRequest } from "@/lib/server/file-qc";
import {
	invalidIdResponse,
	isFileQcCredentialConflict,
	jsonError,
	readJson,
	routeError,
	validationError,
} from "@/lib/server/http";

type RouteParams = { params: Promise<{ id: string }> };
const responseHeaders = { "Cache-Control": "no-store" };
const protectedCredentialRequired =
	"This credential cannot create a protected remediation output";
const remediationSelect = {
	id: true,
	status: true,
	dstKey: true,
	outputQcJobId: true,
	createdAt: true,
	finishedAt: true,
	error: true,
} satisfies Prisma.RemediationJobSelect;

const remediationRequestSchema = z.strictObject({
	recipe: remediationRecipeSchema,
	requestId: z.uuid().optional(),
});

function stableRemediationId(
	organizationId: string,
	jobId: string,
	requestId?: string,
) {
	if (!requestId) return randomUUID();
	const digest = createHash("sha256")
		.update(
			JSON.stringify(
				[organizationId, jobId, requestId].map((id) => id.toLowerCase()),
			),
		)
		.digest("hex");
	return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

export async function GET(req: Request, { params }: RouteParams) {
	const { id } = await params;
	const invalid = invalidIdResponse(id);
	if (invalid) return invalid;
	try {
		const auth = await authorizeFileQcRequest(req);
		if (!auth.ok) return auth.response;
		const jobs = await auth.ctx.prisma.remediationJob.findMany({
			where: { sourceQcJobId: id },
			select: remediationSelect,
			orderBy: { createdAt: "desc" },
			take: 50,
		});
		return NextResponse.json({ jobs }, { headers: responseHeaders });
	} catch (error) {
		return routeError(error);
	}
}

export async function POST(req: Request, { params }: RouteParams) {
	const { id } = await params;
	const invalid = invalidIdResponse(id);
	if (invalid) return invalid;
	try {
		const auth = await authorizeFileQcRequest(req, "OPERATOR");
		if (!auth.ok) return auth.response;
		const { ctx, tenant } = auth;
		const input = remediationRequestSchema.safeParse(await readJson(req));
		if (!input.success) return validationError(input.error);
		const source = await ctx.prisma.fileQcJob.findUnique({
			where: { id },
			select: {
				bucket: true,
				credentialId: true,
				namespaceId: true,
			},
		});
		if (!source) return jsonError(404, "File QC not found");
		const credential = await ctx.prisma.credential.findUnique({
			where: { id: source.credentialId, organizationId: tenant.organizationId },
			select: { provider: true },
		});
		if (credential?.provider !== "AWS_S3")
			return jsonError(409, protectedCredentialRequired);
		const remediationId = stableRemediationId(
			tenant.organizationId,
			id,
			input.data.requestId,
		);
		const job = await createRemediationJob(ctx.prisma, {
			id: remediationId,
			sourceQcJobId: id,
			recipes: [input.data.recipe],
			destination: {
				credentialId: source.credentialId,
				namespaceId: source.namespaceId,
				bucket: source.bucket,
				key: `bitovp-file-qc-remediation/${remediationId}/output.mov`,
			},
			maxAttempts: 3,
		});
		return NextResponse.json(
			{ id: job.id, status: job.status, outputQcJobId: job.outputQcJobId },
			{ status: 202, headers: responseHeaders },
		);
	} catch (error) {
		if (isFileQcCredentialConflict(error))
			return jsonError(409, protectedCredentialRequired);
		if (error instanceof FileQcRequestConflict) {
			return jsonError(
				409,
				"The remediation request conflicts with an existing request",
			);
		}
		if (error instanceof FileQcInvalidRequest) {
			return jsonError(
				409,
				"The source QC report is not ready for remediation",
			);
		}
		return routeError(error);
	}
}
