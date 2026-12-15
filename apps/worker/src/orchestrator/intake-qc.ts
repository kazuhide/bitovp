import {
	compilePlan,
	configuredInputCaptureGatewayOrigin,
	type EncodingPlan,
	hashEditingEvidence,
	inputCaptureContentPath,
	intakeQcCaptureMatchesPlan,
	intakeQcSource,
	parseStorageEndpointAllowlist,
	pinnedIntakeQcInputSchema,
	type StepLogEntry,
	verificationRequestSha256,
} from "@bitovp/core";
import {
	type AppPrismaClient,
	readIntakeQc,
	tenantOrganizationId,
} from "@bitovp/db";
import {
	assertGenericS3ObjectEndpointAllowed,
	createBrowserForCredential,
	fileQcStorageNamespace,
} from "@bitovp/storage";
import { qcVmafEnabled } from "../settings/feature-flags";
import type { ResolvedCredential } from "./executor";

const fail = (): never => {
	throw new Error(
		"Input QC no longer matches the source. Check the file and its full report before encoding.",
	);
};

/** Enforce immutable input use even when resuming jobs from a retained journal. */
export function verifyIntakeQcJournal(
	plan: EncodingPlan,
	entries: readonly StepLogEntry[],
) {
	if (!intakeQcSource(plan) || !plan.intakeQc) return fail();
	const expected = compilePlan(plan);
	if (
		entries.length !== expected.length ||
		entries.some((entry, index) => {
			const op = expected[index];
			return (
				!op ||
				entry.kind !== op.kind ||
				entry.step !== op.step ||
				entry.kind.startsWith("CREATE_INPUT_") ||
				verificationRequestSha256(entry.refs) !==
					verificationRequestSha256(op.refs) ||
				(entry.kind === "CREATE_INGEST_INPUT_STREAM" &&
					(entry.payload.requireIntakeQcCapture !== true ||
						entry.refs.inputId !== undefined ||
						verificationRequestSha256(entry.payload) !==
							verificationRequestSha256(op.payload)))
			);
		})
	)
		return fail();
}

type Check = {
	prisma: AppPrismaClient;
	resolveCredential(id: string): Promise<ResolvedCredential>;
	jobId: string;
	organizationId: string;
	plan: EncodingPlan;
	entries: readonly StepLogEntry[];
	beforeStart: boolean;
};

type CaptureJob = Pick<
	Check,
	"prisma" | "jobId" | "organizationId" | "plan" | "entries"
>;

/** Replay the ingest receipt, not a fresh lookup of the latest report. After
 * START only the gateway URL expires. The captured version remains evidence. */
export async function readVerifiedIntakeCapture(
	{ prisma, jobId, organizationId, plan, entries }: CaptureJob,
	use: { kind: "START" } | { kind: "MEASUREMENT"; encodingId: string | null },
) {
	const encoding = entries.find((entry) => entry.kind === "CREATE_ENCODING");
	const encodingId = encoding?.resourceId;
	if (
		!encodingId ||
		encoding?.status !== "DONE" ||
		tenantOrganizationId(prisma) !== organizationId
	)
		return fail();
	if (use.kind === "MEASUREMENT") {
		if (encodingId !== use.encodingId) return fail();
		verifyIntakeQcJournal(plan, entries);
	}
	const receipts = await prisma.libraryEvidenceReceipt.findMany({
		where: { organizationId, jobId, encodingId, kind: "INPUT_CAPTURE" },
		take: 101,
	});
	if (receipts.length !== plan.ingest.length) return fail();
	const planHash = hashEditingEvidence(plan);
	const now = Math.floor(Date.now() / 1000);
	let video: ReturnType<typeof pinnedIntakeQcInputSchema.parse> | undefined;
	for (const entry of entries) {
		if (entry.kind !== "CREATE_INGEST_INPUT_STREAM") continue;
		const request = entry.request;
		const response = entry.response;
		if (
			entry.status !== "DONE" ||
			!entry.resourceId ||
			!response ||
			typeof response !== "object" ||
			!("id" in response) ||
			response.id !== entry.resourceId ||
			!("inputReceiptId" in response) ||
			!("providerInputId" in response) ||
			!response.providerInputId ||
			!request ||
			typeof request !== "object" ||
			!("inputPath" in request) ||
			!("refs" in request) ||
			!request.refs ||
			typeof request.refs !== "object" ||
			!("encodingId" in request.refs) ||
			request.refs.encodingId !== encodingId ||
			!("selectionMode" in request) ||
			request.selectionMode !== entry.payload.selectionMode ||
			!("position" in request) ||
			request.position !== entry.payload.position ||
			!("inputId" in request) ||
			response.providerInputId !== request.inputId
		)
			return fail();
		const row = receipts.find((r) => r.id === response.inputReceiptId);
		const proof = pinnedIntakeQcInputSchema.safeParse(row?.proof).data;
		if (
			!row ||
			!proof ||
			row.proofHash !== hashEditingEvidence(row.proof) ||
			proof.planHash !== planHash ||
			proof.organizationId !== organizationId ||
			proof.jobId !== jobId ||
			proof.encodingId !== encodingId ||
			(use.kind === "START" && proof.expiresAt <= now) ||
			entry.step !== `ingest:${proof.ingestKey}` ||
			request.inputPath !== inputCaptureContentPath(row.id) ||
			!intakeQcCaptureMatchesPlan(plan, proof)
		)
			return fail();
		if (entry.payload.selectionMode === "VIDEO_RELATIVE") video = proof;
	}
	return video ?? fail();
}

export async function verifyEncodingIntake(input: Check) {
	const { prisma, resolveCredential, plan, organizationId, entries } = input;
	try {
		verifyIntakeQcJournal(plan, entries);
		const source = intakeQcSource(plan);
		if (
			!source ||
			tenantOrganizationId(prisma) !== organizationId ||
			!configuredInputCaptureGatewayOrigin(process.env) ||
			!(await qcVmafEnabled(prisma))
		)
			return fail();
		if (input.beforeStart)
			await readVerifiedIntakeCapture(input, { kind: "START" });
		const result = await readIntakeQc(prisma, source, plan);
		if (result.status !== "PASSED") return fail();
		const { storage, provider, namespaceId } = result.binding;
		const resolved = await resolveCredential(storage.credentialId);
		if (
			resolved.provider !== provider ||
			fileQcStorageNamespace({ provider, config: resolved.config }) !==
				namespaceId
		)
			return fail();
		const hosts = process.env.STORAGE_ENDPOINT_ALLOWED_HOSTS;
		const endpointAllowlist =
			hosts === undefined ? undefined : parseStorageEndpointAllowlist(hosts);
		const { bucket, key, size, expect } = storage;
		if (provider === "GENERIC_S3")
			await assertGenericS3ObjectEndpointAllowed(
				resolved.config,
				{ bucket, key },
				endpointAllowlist,
			);
		const browser = createBrowserForCredential(
			{ ...resolved, provider },
			{ readTimeoutMs: 15_000, endpointAllowlist },
		);
		try {
			const head = await browser.headObject?.({ bucket, key });
			if (
				!head ||
				head.generation ||
				head.size !== size ||
				head.etag !== expect.etag ||
				head.versionId !== expect.versionId
			)
				return fail();
		} finally {
			browser.dispose?.();
		}
	} catch {
		// Prevent storage and report locators from reaching generic error logs.
		return fail();
	}
}
