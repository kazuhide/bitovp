import "server-only";
import {
	configuredInputCaptureGatewayOrigin,
	type EncodingPlan,
	type IntakeQcLookup,
	type IntakeQcSource,
	intakeQcSource,
} from "@bitovp/core";
import { readIntakeQc, tenantOrganizationId } from "@bitovp/db";
import { roleAtLeast } from "@/lib/auth/roles";
import type { ServerContext } from "./context";
import { fileQcBrowserForCredentialId } from "./storage";

/** The browser never receives a namespace, credential material or storage selector. */
export async function inspectEncodingInput(
	ctx: ServerContext,
	source: IntakeQcSource,
	plan?: EncodingPlan,
): Promise<IntakeQcLookup> {
	const tenant = ctx.tenant;
	if (
		!tenant ||
		tenant.isImpersonating ||
		!roleAtLeast(tenant.role, "OPERATOR") ||
		tenant.organizationId !== tenantOrganizationId(ctx.prisma)
	)
		return { status: "UNAVAILABLE" };
	if (!configuredInputCaptureGatewayOrigin(process.env))
		return { status: "GATEWAY_UNAVAILABLE" };
	const result = await readIntakeQc(ctx.prisma, source, plan);
	if (result.status !== "PASSED") return result;
	const { binding, reportId, selection } = result;
	const { credentialId, bucket, key, size, expect } = binding.storage;
	const resolved = await fileQcBrowserForCredentialId(ctx, credentialId, {
		provider: binding.provider,
		namespaceId: binding.namespaceId,
		bucket,
		key,
	});
	if (!resolved) return { status: "CHANGED", reportId };
	try {
		const head = await resolved.browser.headObject?.({ bucket, key });
		if (
			!head ||
			head.generation ||
			head.size !== size ||
			head.versionId !== expect.versionId ||
			head.etag !== expect.etag ||
			resolved.provider !== binding.provider ||
			resolved.namespaceId !== binding.namespaceId
		)
			return { status: "CHANGED", reportId };
		return { status: "PASSED", reportId, selection };
	} finally {
		resolved.browser.dispose?.();
	}
}

export async function validateIntakeQc(ctx: ServerContext, plan: EncodingPlan) {
	const source = intakeQcSource(plan);
	return (
		!!source &&
		(await inspectEncodingInput(ctx, source, plan)).status === "PASSED"
	);
}
