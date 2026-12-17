import { MasterKeyConfigError, SecretDecryptError } from "@bitovp/core";
import { NextResponse } from "next/server";
import { z } from "zod";
import { publicContextError } from "@/lib/auth/public-context-error";
import { AuthContextError } from "@/lib/auth/tenancy";

export function jsonError(status: number, error: string, details?: unknown) {
	return NextResponse.json(
		details === undefined ? { error } : { error, details },
		{ status },
	);
}

export function localGpuDisabledResponse() {
	return jsonError(409, "LOCAL_GPU_DISABLED", { code: "LOCAL_GPU_DISABLED" });
}

export function validationError(error: z.ZodError) {
	return jsonError(400, "Validation failed", z.flattenError(error));
}

export async function readJson(req: Request): Promise<unknown | null> {
	try {
		return await req.json();
	} catch {
		return null;
	}
}

const uuidSchema = z.uuid();

/** Route params come from the URL — reject non-UUIDs before touching the DB. */
export function invalidIdResponse(id: string) {
	return uuidSchema.safeParse(id).success ? null : jsonError(400, "Invalid id");
}

function foreignKeyConstraint(err: unknown): string | undefined {
	const failure = err as {
		code?: string;
		meta?: { constraint?: string; field_name?: string };
	} | null;
	if (failure?.code !== "P2003") return;
	const constraint = failure?.meta?.constraint ?? failure?.meta?.field_name;
	return typeof constraint === "string"
		? constraint.replace(/ \(index\)$/, "")
		: undefined;
}

export function isVodClipOutputCredentialConflict(err: unknown) {
	const constraint = foreignKeyConstraint(err);
	return (
		constraint === "VodClipOperation_outputCredentialId_fkey" ||
		constraint === "VodClipOperation_outputCredentialId_tenant_fkey"
	);
}

export function isFileQcCredentialConflict(err: unknown) {
	const constraint = foreignKeyConstraint(err);
	return (
		constraint === "FileQcJob_activeCredentialId_tenant_fkey" ||
		constraint === "RemediationJob_activeSrcCredentialId_tenant_fkey" ||
		constraint === "RemediationJob_activeDstCredentialId_tenant_fkey" ||
		constraint === "EncodingJob_activeFileQcStagingCredentialId_tenant_fkey" ||
		constraint === "EncodingJob_activeFileQcDestinationCredentialId_tenant_fkey"
	);
}

/** The runtime Prisma driver reports the deferred owner constraint at commit. */
export function isPendingResourceRemovalConflict(err: unknown) {
	const constraint = foreignKeyConstraint(err);
	return (
		constraint === "EncodingResourceRemoval_pendingJob_fkey" ||
		constraint === "EncodingResourceRemoval_pendingRun_fkey"
	);
}

/** Bulk and single deletion expose the same conflict even if a
 * concurrent writer made it visible only at commit. */
export function vmafRetentionConflict(
	err: unknown,
): "VMAF_MEASUREMENT_ACTIVE" | "VMAF_REPORT_REQUIRED" | undefined {
	switch (foreignKeyConstraint(err)) {
		case "VmafJob_activeMeasurement_fkey":
			return "VMAF_MEASUREMENT_ACTIVE";
		case "VmafJob_requiredReport_fkey":
			return "VMAF_REPORT_REQUIRED";
		default:
			return undefined;
	}
}

/** Maps store/crypto/config failures to safe HTTP responses. */
export function routeError(err: unknown) {
	const code = vmafRetentionConflict(err);
	if (code) {
		return jsonError(
			409,
			code === "VMAF_MEASUREMENT_ACTIVE"
				? "Wait for the VMAF measurement to finish before deleting it or its encoding job."
				: "The encoding job still needs this automatic QC report. Check the job before deleting the report.",
			{ code },
		);
	}
	const constraint = foreignKeyConstraint(err);
	if (constraint === "VmafJob_watchReceipt_fkey") {
		return jsonError(
			409,
			"The Watch Folder upload history changed. Check the source and its latest job before starting a measurement.",
			{ code: "WATCH_UPLOAD_CHANGED" },
		);
	}
	if (constraint === "WatchedObject_pendingS3Handoff_fkey") {
		return jsonError(
			409,
			"Wait for the watch-folder job and its QC measurements to finish before deleting the rule or its history.",
			{ code: "WATCH_S3_HANDOFF_PENDING" },
		);
	}
	if (isPendingResourceRemovalConflict(err)) {
		return jsonError(
			409,
			"A provider resource removal is pending. Open Resources for the affected execution and check its removal status.",
			{ code: "RESOURCE_REMOVAL_PENDING" },
		);
	}
	if (err instanceof AuthContextError) {
		const response = publicContextError(err);
		return jsonError(err.status, response.error, { code: response.code });
	}
	if (err instanceof SecretDecryptError) {
		return jsonError(
			500,
			"Secret decryption failed — has MASTER_KEY changed since this record was saved?",
		);
	}
	if (err instanceof MasterKeyConfigError) {
		// Config state stays in server logs; clients get a generic 503.
		console.error("[api] master key configuration error:", err.message);
		return jsonError(503, "Server key configuration error");
	}
	if ((err as { code?: string }).code === "P2025") {
		return jsonError(404, "Not found");
	}
	console.error(
		"[api] unhandled route error:",
		err instanceof Error ? `${err.name}: ${err.message}\n${err.stack}` : err,
	);
	return jsonError(500, "Internal error");
}
