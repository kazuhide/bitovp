import { z } from "zod";
import {
	type FileQcPublicationAdmission,
	fileQcPublicationAdmissionSchema,
} from "../file-qc/publication-fence";
import { localGpuAllowsMeasurement } from "../local-gpu";
import { applyAccountDefaultsToPlan } from "./account-defaults";
import { compilePlan } from "./compiler";
import {
	checkDeliverySpec,
	DELIVERY_SPECS,
	deliverySpec,
} from "./delivery-presets";
import { compileFileQcStagingOperations } from "./file-qc-staging";
import { isInternalHevcV2Account } from "./internal-hevc-v2";
import { deliverySpecMetaSchema } from "./preset-schemas";
import { FILE_QC_UNAVAILABLE_MESSAGE } from "./qc-gate";
import {
	type EncodingPlan,
	encodingPlanSchema,
	planRequestsFileQc,
} from "./schema";
import { initStepLog, type StepLogEntry } from "./steplog";
import {
	type PlanIssue,
	type PlanValidationOptions,
	planHasErrors,
	validatePlan,
} from "./validate";

/**
 * THE job-submission pipeline  — one implementation, three
 * callers: POST /api/encoding-jobs, reRunJob, and the watch-folder sweep
 * (PR2). Extracted because the route and the re-run helper had already
 * drifted into two near-copies, and a third caller was the tipping point
 * (design §4).
 *
 * Core owns the LOGIC (parse → validate → inject account defaults →
 * compile → init step log); the caller owns the IO through `deps` —
 * persistence, queue, egress audit — so web and worker satisfy it without
 * core importing either. MASTER_KEY fail-fast stays with callers (the
 * route does it before invoking; so does the re-run route).
 *
 * Sequencing is the ROUTE's (its order is the API contract): validation
 * errors refuse BEFORE the egress record is filed, and a plan without an
 * account id refuses before it too. reRunJob previously filed the egress
 * record before its account-id check — for a validated plan missing an
 * account id it wrote one row this pipeline no longer writes; recorded
 * here rather than silently changed.
 *
 * An ordinary enqueue failure marks the row ERROR and rethrows so /retry
 * can recover it. File QC publication retains its queued admission and
 * returns the job ID for durable queue recovery.
 */

export type SubmitRefusal = {
	ok: false;
	code:
		| "PARSE"
		| "VALIDATION"
		| "DELIVERY_DEVIATION"
		| "NO_ACCOUNT_ID"
		| "ACCOUNT_MISSING"
		| "INTERNAL_FEATURE_DISABLED"
		| "LOCAL_GPU_DISABLED"
		| "QC_DISABLED"
		| "FILE_QC_UNAVAILABLE"
		| "QC_CLOUD_UNAVAILABLE"
		| "QC_CLOUD_PROFILE_INVALID"
		| "INTAKE_QC_REQUIRED"
		| "INPUT_PREPARATION_INVALID";
	message: string;
	details?: unknown;
	issues?: PlanIssue[];
};

export type SubmitSuccess = {
	ok: true;
	id: string;
	plan: EncodingPlan;
	issues: PlanIssue[];
	/** A durable job exists, but its producer did not receive a queue acknowledgement. */
	enqueueConfirmed?: false;
};

export type SubmitOutcome = SubmitSuccess | SubmitRefusal;

/** The exact create payload — pinned by the cross-pinning test. */
export type EncodingJobCreateData = {
	name: string;
	status: "QUEUED";
	plan: EncodingPlan;
	stepLog: StepLogEntry[];
	bitmovinAccountId: string;
	region: string | null;
	/**
	 * Row-level copy of plan.bitmovin.labels. Before this pipeline existed
	 * NOTHING wrote the column at create — the jobs list's Labels column and
	 * ?label= filter ran over a field that stayed [] (latent gap, found while
	 * wiring watch:<rule> labels, ). One write site now.
	 */
	labels: string[];
	/** Optional submission evidence, stored with the job and available on replay. */
	deliveryWarnings?: PlanIssue[];
	totalSteps: number;
	doneSteps: 0;
	/**
	 * Template provenance : a COPY record, not a live reference —
	 * the plan was snapshotted at launch and nothing reads through these at
	 * runtime. Null for non-template submissions. Both-or-neither.
	 */
	presetId: string | null;
	presetRevision: number | null;
};

export type StoredDeliveryPreset = { id: string; name: string; spec: unknown };

const deliveryPresetLinkSchema = z.object({
	delivery: z.object({ specId: z.uuid() }),
});

export function storedDeliveryPresetId(plan: unknown): string | undefined {
	const result = deliveryPresetLinkSchema.safeParse(plan);
	return result.success ? result.data.delivery.specId.toLowerCase() : undefined;
}

const fileQcUnavailable: SubmitRefusal = {
	ok: false,
	code: "FILE_QC_UNAVAILABLE",
	message: FILE_QC_UNAVAILABLE_MESSAGE,
};

/** Only automatic local measurements require GPU selection. A dormant setting
 * on a plan with no requested measurement does not block submission. */
export function planLocalGpuDisabledIssue(
	{ qc }: Pick<EncodingPlan, "qc">,
	localGpuEnabled = true,
) {
	if (
		(qc?.vmaf || qc?.psnr || qc?.banding) &&
		!localGpuAllowsMeasurement(qc.execution, localGpuEnabled)
	) {
		return {
			ok: false,
			code: "LOCAL_GPU_DISABLED",
			message: "LOCAL_GPU_DISABLED",
		} as const;
	}
	return null;
}

export type SubmitEncodingJobDeps = {
	/** Absent preserves the existing GPU-enabled submission contract. */
	localGpuEnabled?: boolean;
	/** Prepared inputs are admitted only after an owned, current storage receipt is checked. */
	/** Missing verifier refuses gated plans on any submission path. */
	validateIntakeQc?: (plan: EncodingPlan) => Promise<boolean>;
	validateInputPreparation?: (plan: EncodingPlan) => Promise<void>;
	validationOptions: PlanValidationOptions;
	/** Absent means disabled, including replay/watch/copy submission paths. */
	internalHevcV2AccountId?: string;
	/**
	 * , review-265 131-A2: the QC/VMAF feature gate, asked HERE
	 * rather than at one route.
	 *
	 * The first cut refused a qc-bearing plan in `POST /api/encoding-jobs`
	 * only — and four other doors reach this same function with a plan they
	 * did not author: re-run-as-new, bulk-re-run, the watch-folder sweep (a
	 * 30-second unattended loop) and re-arm. With QC off, each of them minted
	 * jobs that park at AWAITING_QC forever. The population is submissions,
	 * so the rule belongs where they converge.
	 *
	 * Absent ⇒ no gate (the corpus runner and the fixtures submit plans with
	 * no app-settings row behind them).
	 */
	qcVmafEnabled?: () => Promise<boolean>;
	/** Cloud selection must resolve an enabled tenant profile before creating any job.
	 * Absence or lookup failure refuses cloud work; legacy/LOCAL skips this IO. */
	cloudVmafProfileAvailable?: (profileId: string) => Promise<boolean>;
	/** Resolve a delivery preset UUID in the submitting organization. */
	loadDeliveryPreset?: (
		presetId: string,
	) => Promise<StoredDeliveryPreset | null>;
	/**
	 * Re-run only: do not re-litigate a delivery commitment recorded when the
	 * job was first submitted (the spec may have been tightened since).
	 */
	skipDeliveryCommitment?: boolean;
	/** C22 POLICY row — filed once the plan is ACCEPTED, before persisting. */
	recordEgress(issues: PlanIssue[], bitmovinAccountId: string): Promise<void>;
	/** null ⇒ the account does not exist (refusal, not throw). */
	loadAccountDefaults(accountId: string): Promise<{ defaults: unknown } | null>;
	createJob(data: EncodingJobCreateData): Promise<{ id: string }>;
	/**
	 * Template provenance to stamp on the row  — the launcher and
	 * the watch sweep pass the template they instantiated; ad-hoc submissions
	 * omit it. Per-request data riding deps, like skipDeliveryCommitment.
	 */
	provenance?: { presetId: string; presetRevision: number };
	enqueue(jobId: string): Promise<void>;
	/** Mark a failed handoff, then rethrow. A caller tracking the created job
	 * can retain its ID when the consumer or a later attempt already owns it. */
	markEnqueueFailed(
		jobId: string,
	): Promise<void> | Promise<"retained" | undefined>;
};

export type SubmitFileQcEncodingJobDeps = Omit<
	SubmitEncodingJobDeps,
	"createJob" | "markEnqueueFailed" | "skipDeliveryCommitment"
> & {
	/** Commit the queued job and its validated File QC context together. */
	createAdmittedJob(
		data: EncodingJobCreateData,
		admission: FileQcPublicationAdmission,
	): Promise<{ id: string } | null>;
};

type SubmissionPersistence =
	| {
			kind: "ordinary";
			create: SubmitEncodingJobDeps["createJob"];
			markEnqueueFailed: SubmitEncodingJobDeps["markEnqueueFailed"];
	  }
	| {
			kind: "fileQc";
			admission: FileQcPublicationAdmission;
			create: SubmitFileQcEncodingJobDeps["createAdmittedJob"];
	  };

/**
 * : enforce a plan's delivery commitment HERE, at the submit
 * boundary — not in `validatePlan`.
 *
 * validatePlan is dual-purpose: the wizard runs it live on every keystroke
 * and the server runs it as a gate. A policy commitment does not belong in
 * the client's structural rail (review-210 I3) — it made a delivery-carrying
 * plan unopenable in the wizard form and made the PRESET-SAVE route refuse a
 * spec-seeded template, contradicting `importDeliveryPreset`'s own policy
 * that a self-deviation does not reject an import.
 *
 * The refusal carries deviations in `issues` so consumers can render a
 * bounded summary for unattended submissions.
 *
 * `onDeviation: "WARN"` makes plan deviations and unresolved built-in IDs
 * advisory. An unavailable or invalid organization preset cannot authorize
 * submission, since it may carry artifact requirements.
 */
export function checkDeliveryCommitment(
	plan: EncodingPlan,
	preset?: StoredDeliveryPreset | null,
): {
	refusal?: SubmitRefusal;
	warnings?: PlanIssue[];
	artifactQcRequired?: true;
} {
	const commitment = plan.delivery;
	if (!commitment) {
		return {};
	}
	const warnOnly = commitment.onDeviation === "WARN";
	const builtIn = deliverySpec(commitment.specId);
	const meta =
		!builtIn && preset && preset.id === storedDeliveryPresetId(plan)
			? deliverySpecMetaSchema.safeParse(preset.spec)
			: undefined;
	if (meta && !meta.success) {
		const message =
			"The saved delivery preset has invalid specification metadata";
		return {
			refusal: {
				ok: false,
				code: "DELIVERY_DEVIATION",
				message,
				issues: [
					{
						code: "PLAN_DELIVERY_SPEC_INVALID",
						level: "error",
						message,
						path: "delivery.specId",
					},
				],
			},
		};
	}
	const spec =
		builtIn ??
		(meta?.success && preset
			? { name: preset.name, constraints: meta.data.constraints }
			: undefined);
	if (!spec) {
		const advisory = warnOnly && storedDeliveryPresetId(plan) === undefined;
		const issue: PlanIssue = {
			code: "PLAN_DELIVERY_SPEC_UNKNOWN",
			level: advisory ? "warning" : "error",
			message: advisory
				? "Delivery specification was not found"
				: `unknown delivery spec "${commitment.specId}"`,
			path: "delivery.specId",
		};
		if (advisory) {
			// WARN RECORDS (review-210 I2): the first cut returned silently, so a
			// WARN commitment was byte-identical to no commitment for the one
			// submitter this feature exists for.
			return { warnings: [issue] };
		}
		return {
			refusal: {
				ok: false,
				code: "DELIVERY_DEVIATION",
				message: `plan.delivery.specId "${commitment.specId}" is not a known delivery spec (${DELIVERY_SPECS.map((s) => s.id).join(", ")})`,
				issues: [issue],
			},
		};
	}
	const artifactQc =
		meta?.success && meta.data.formatVersion === 2
			? { artifactQcRequired: true as const }
			: {};
	const deviations = checkDeliverySpec(plan, spec);
	if (deviations.length === 0) {
		return artifactQc;
	}
	// Saved policies can compare any plan field, including signed source URLs.
	// Keep audit and response messages free of authored text and compared values.
	if (warnOnly || !builtIn) {
		const issues: PlanIssue[] = deviations.map((deviation) => {
			const path =
				deviation.path.length <= 200 && /^[A-Za-z0-9_.-]+$/.test(deviation.path)
					? deviation.path
					: "delivery.specId";
			return {
				code: "PLAN_DELIVERY_DEVIATION",
				level: warnOnly ? "warning" : "error",
				message: `Delivery requirement at ${path} was not satisfied`,
				path,
			};
		});
		if (warnOnly) return { ...artifactQc, warnings: issues };
		return {
			refusal: {
				ok: false,
				code: "DELIVERY_DEVIATION",
				message: "Plan does not meet the saved delivery specification",
				issues,
			},
		};
	}
	const lines = deviations.map((d) => {
		const bound =
			d.expected.eq !== undefined
				? `= ${JSON.stringify(d.expected.eq)}`
				: d.expected.oneOf !== undefined
					? `one of ${JSON.stringify(d.expected.oneOf)}`
					: [
							d.expected.gte !== undefined ? `>= ${d.expected.gte}` : "",
							d.expected.lte !== undefined ? `<= ${d.expected.lte}` : "",
						]
							.filter(Boolean)
							.join(" and ") || "(no bound expressed)";
		return `${d.requirement} — ${d.path} expected ${bound}, plan has ${JSON.stringify(d.actual)}`;
	});
	const issues: PlanIssue[] = deviations.map((d, index) => ({
		code: "PLAN_DELIVERY_DEVIATION",
		level: "error",
		message: lines[index] as string,
		path: d.path,
	}));
	return {
		refusal: {
			ok: false,
			code: "DELIVERY_DEVIATION",
			// A HEADLINE, not the whole list (review-210 I1): the sweep appends
			// the issues to the message it persists, so spelling them here
			// printed every deviation twice with a mangled separator.
			message: `Plan does not meet ${spec.name} (${deviations.length} deviation${deviations.length === 1 ? "" : "s"})`,
			issues,
		},
	};
}

export function submitEncodingJob(
	rawPlanInput: unknown,
	deps: SubmitEncodingJobDeps,
): Promise<SubmitOutcome> {
	return submitEncodingJobWithPersistence(rawPlanInput, deps, {
		kind: "ordinary",
		create: (data) => deps.createJob(data),
		markEnqueueFailed: (jobId) => deps.markEnqueueFailed(jobId),
	});
}

/** Internal entry for a caller that has qualified the versioned storage and its scope. */
export async function submitFileQcEncodingJob(
	rawPlanInput: unknown,
	admission: FileQcPublicationAdmission,
	deps: SubmitFileQcEncodingJobDeps,
): Promise<SubmitOutcome> {
	const parsed = fileQcPublicationAdmissionSchema.safeParse(admission);
	if (!parsed.success) return fileQcUnavailable;
	return submitEncodingJobWithPersistence(rawPlanInput, deps, {
		kind: "fileQc",
		admission: parsed.data,
		create: (data, context) => deps.createAdmittedJob(data, context),
	});
}

async function submitEncodingJobWithPersistence(
	rawPlanInput: unknown,
	deps: Omit<SubmitEncodingJobDeps, "createJob" | "markEnqueueFailed">,
	persistence: SubmissionPersistence,
): Promise<SubmitOutcome> {
	const parsed = encodingPlanSchema.safeParse(rawPlanInput);
	if (!parsed.success) {
		return {
			ok: false,
			code: "PARSE",
			message: "Plan failed to parse",
			details: parsed.error,
		};
	}
	const rawPlan = parsed.data;
	const gpuIssue = planLocalGpuDisabledIssue(rawPlan, deps.localGpuEnabled);
	if (gpuIssue) return gpuIssue;
	const skipDeliveryCommitment =
		persistence.kind === "ordinary" && deps.skipDeliveryCommitment;
	if (persistence.kind === "fileQc") {
		if (
			rawPlan.qc?.fileQc?.onFail !== "BLOCK_PUBLISH" ||
			!rawPlan.qc.fileQc.compareWithSource
		)
			return fileQcUnavailable;
	} else if (planRequestsFileQc(rawPlan.qc)) return fileQcUnavailable;
	const copy = rawPlan.renditions.some((r) => r.codec === "AUDIO_PASSTHROUGH");
	if (rawPlan.inputTimelinePreparation || copy) {
		if (persistence.kind === "fileQc") return fileQcUnavailable;
		try {
			if (!deps.validateInputPreparation)
				throw new Error("INPUT_PREPARATION_VALIDATOR_REQUIRED");
			await deps.validateInputPreparation(rawPlan);
		} catch {
			return {
				ok: false,
				code: "INPUT_PREPARATION_INVALID",
				message: copy
					? "Audio copy requires a configured version-pinned input gateway and an inspection of the selected audio track. Inspect the source again."
					: "The prepared timeline is unavailable or changed. Prepare the timeline again before starting a new job.",
			};
		}
	}
	if (
		rawPlan.internal?.hevcV2 &&
		!isInternalHevcV2Account(
			rawPlan.bitmovin.accountId,
			deps.internalHevcV2AccountId,
		)
	) {
		return {
			ok: false,
			code: "INTERNAL_FEATURE_DISABLED",
			message: "Internal HEVC v2 is not enabled for this account",
		};
	}
	// Refused, never stripped: three of the five doors hand us a plan someone
	// else authored (a template, an import, a previous run), and encoding
	// something other than the plan the audit trail keeps is the outcome this
	// refusal exists to prevent.
	if (
		deps.qcVmafEnabled &&
		(rawPlan.qc?.vmaf ||
			rawPlan.qc?.psnr ||
			rawPlan.qc?.banding ||
			rawPlan.qc?.gate ||
			rawPlan.intakeQc ||
			persistence.kind === "fileQc") &&
		!(await deps.qcVmafEnabled())
	) {
		return {
			ok: false,
			code: "QC_DISABLED",
			message:
				"This deployment has QC/VMAF turned off — enable it in Settings, or remove the plan's qc block",
		};
	}
	if (rawPlan.qc?.execution?.backend === "CLOUD") {
		const unavailable: SubmitRefusal = {
			ok: false,
			code: "QC_CLOUD_UNAVAILABLE",
			message: "Cloud compute profiles are unavailable",
		};
		if (!deps.cloudVmafProfileAvailable) return unavailable;
		let available: boolean;
		try {
			available = await deps.cloudVmafProfileAvailable(
				rawPlan.qc.execution.profileId,
			);
		} catch {
			return unavailable;
		}
		if (available !== true) {
			return {
				ok: false,
				code: "QC_CLOUD_PROFILE_INVALID",
				message: "Unknown or disabled cloud compute profile",
			};
		}
	}
	const accountId = rawPlan.bitmovin.accountId;
	if (!accountId) {
		return {
			ok: false,
			code: "NO_ACCOUNT_ID",
			message: "plan.bitmovin.accountId is required to start an encoding",
		};
	}
	const account = await deps.loadAccountDefaults(accountId);
	if (!account) {
		return {
			ok: false,
			code: "ACCOUNT_MISSING",
			message: "Bitmovin account does not exist",
		};
	}
	// Inject the account's submission defaults (fallback regions / scheduling
	// priority / prewarmed pools) BEFORE validation — (e): the
	// first cut validated rawPlan and injected afterwards, so account-default
	// values (fallbackCloudRegions above all) were never validated and the
	// deployment profile could be bypassed by exactly the values nobody
	// typed — the #38 stamping-layer class, one layer up. What compiles and
	// persists below is what got validated, by construction.
	const plan = applyAccountDefaultsToPlan(rawPlan, account.defaults);
	const issues = validatePlan(plan, deps.validationOptions);
	if (planHasErrors(issues)) {
		return {
			ok: false,
			code: "VALIDATION",
			message: "Plan validation failed",
			issues,
		};
	}
	/**
	 * Skippable ONLY for re-run (review-210 C1): a spec is ordinary code, so a
	 * later tightening would retroactively make a FINISHED job un-re-runnable
	 * and there is no in-app way to strip the field. History is not
	 * re-litigated; new submissions are.
	 */
	let deliveryWarnings: PlanIssue[] = [];
	if (!skipDeliveryCommitment) {
		const presetId = storedDeliveryPresetId(plan);
		const preset = presetId
			? await deps.loadDeliveryPreset?.(presetId)
			: undefined;
		const verdict = checkDeliveryCommitment(plan, preset);
		if (verdict.refusal) {
			return verdict.refusal;
		}
		if (verdict.artifactQcRequired && persistence.kind === "ordinary")
			return fileQcUnavailable;
		deliveryWarnings = verdict.warnings ?? [];
	}
	// WARN deviations ride the same observability channel as every other
	// non-blocking issue (review-210 I2): a WARN commitment must not be
	// byte-identical to no commitment.
	if (plan.intakeQc) {
		const unavailable: SubmitRefusal = {
			ok: false,
			code: "INTAKE_QC_REQUIRED",
			message:
				"Input QC has not passed for the current file version. Check the full report and select it again.",
		};
		if (
			!deps.qcVmafEnabled ||
			!deps.validateIntakeQc ||
			persistence.kind !== "ordinary"
		)
			return unavailable;
		try {
			if ((await deps.validateIntakeQc(plan)) !== true) return unavailable;
		} catch {
			return unavailable;
		}
	}
	const submissionIssues = [...issues, ...deliveryWarnings];
	let stagingLog: StepLogEntry[] | undefined;
	if (persistence.kind === "fileQc") {
		const { staging } = persistence.admission;
		try {
			stagingLog = initStepLog(
				compileFileQcStagingOperations(
					plan,
					{
						credentialId: staging.credentialId,
						bucket: staging.object.bucket,
						objectKey: staging.object.key,
					},
					deps.validationOptions,
				),
			);
		} catch {
			return fileQcUnavailable;
		}
	}
	await deps.recordEgress(submissionIssues, accountId);
	const stepLog = stagingLog ?? initStepLog(compilePlan(plan));
	const data: EncodingJobCreateData = {
		name: plan.name,
		status: "QUEUED",
		plan,
		stepLog,
		bitmovinAccountId: accountId,
		region: plan.bitmovin.cloudRegion ?? null,
		labels: plan.bitmovin.labels ?? [],
		...(deliveryWarnings.length > 0 ? { deliveryWarnings } : {}),
		totalSteps: stepLog.length,
		doneSteps: 0,
		presetId: deps.provenance?.presetId ?? null,
		presetRevision: deps.provenance?.presetRevision ?? null,
	};
	const row =
		persistence.kind === "fileQc"
			? await persistence.create(data, persistence.admission)
			: await persistence.create(data);
	if (!row) return fileQcUnavailable;
	const accepted: SubmitSuccess = {
		ok: true,
		id: row.id,
		plan,
		issues: submissionIssues,
	};
	try {
		await deps.enqueue(row.id);
	} catch (enqueueErr) {
		if (
			persistence.kind === "fileQc" ||
			(await persistence.markEnqueueFailed(row.id)) === "retained"
		)
			return { ...accepted, enqueueConfirmed: false };
		throw enqueueErr;
	}
	return accepted;
}
