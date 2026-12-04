import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { createPrismaClient } from "@bitovp/db";
import { z } from "zod";
import { validateRunId } from "./harness-rails";
import {
	isReleaseSelection,
	releaseAcceptancePasses,
} from "./release-acceptance";
import {
	normalizeReleaseRuntime,
	readReleaseRuntime,
	releaseFlags,
	releaseOrigin,
	requireRecentRuntime,
} from "./release-runtime";
import {
	loadResumeEvidence,
	prismaResumeEvidenceStore,
	sealKeyringFromEnv,
} from "./resume-evidence";

export { normalizeReleaseRuntime } from "./release-runtime";

const commitSha = z.string().regex(/^[a-f0-9]{40}$/);
const scopeSchema = z.strictObject({
	repository: z
		.string()
		.regex(/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/),
	tag: z.string().regex(/^v\d+\.\d+\.\d+(?:-[a-zA-Z0-9][a-zA-Z0-9.-]*)?$/),
	revision: commitSha,
	origin: releaseOrigin,
	flags: releaseFlags,
	requiredScenarios: z.array(z.string()).refine(isReleaseSelection),
});
type ReleaseScope = z.infer<typeof scopeSchema>;

type ObservedReport = Parameters<typeof releaseAcceptancePasses>[0] & {
	startedAt: string;
	finishedAt: string;
	releaseRuntime?: unknown;
};

function sameFlags(
	left: Record<string, boolean>,
	right: Record<string, boolean>,
) {
	return (
		Object.keys(left).length === Object.keys(right).length &&
		Object.entries(left).every(([name, value]) => right[name] === value)
	);
}

/** The caller must load the report through the durable evidence authority. */
export function checkReleaseCandidate(
	proposed: unknown,
	report: ObservedReport,
	observedAfter: unknown,
	now: Date,
) {
	const scope = scopeSchema.parse(proposed);
	const before = normalizeReleaseRuntime(report.releaseRuntime);
	const after = normalizeReleaseRuntime(observedAfter);
	const started = new Date(report.startedAt);
	const finished = Date.parse(report.finishedAt);
	requireRecentRuntime(before, scope.revision, scope.origin, started);
	requireRecentRuntime(after, scope.revision, scope.origin, now);
	if (
		!Number.isFinite(finished) ||
		finished < started.getTime() ||
		Date.parse(after.observedAt) < finished ||
		before.kind !== after.kind ||
		JSON.stringify(before.web) !== JSON.stringify(after.web) ||
		JSON.stringify(before.worker) !== JSON.stringify(after.worker) ||
		!sameFlags(before.flags, scope.flags) ||
		!sameFlags(after.flags, scope.flags)
	) {
		throw new Error(
			"The verification run is not bracketed by matching installation identities and feature settings.",
		);
	}
	if (
		report.fingerprint.commit !== scope.revision ||
		!releaseAcceptancePasses(report, scope.requiredScenarios)
	) {
		throw new Error(
			"The sealed provider result does not pass the approved scope for this revision.",
		);
	}
	return scope;
}

const draftSchema = z.object({
	isDraft: z.boolean(),
	targetCommitish: z.string(),
	tagName: z.string(),
});
const rulesSchema = z.array(z.looseObject({ type: z.string() }));
const checksRuleSchema = z.object({
	parameters: z.object({
		required_status_checks: z.array(
			z.object({
				context: z.string().min(1),
				integration_id: z.number().int().optional(),
			}),
		),
	}),
});
const runsSchema = z.array(
	z.object({
		check_runs: z.array(
			z.object({
				name: z.string(),
				app: z.object({ id: z.number().int() }).nullable(),
				status: z.string(),
				conclusion: z.string().nullable(),
				head_sha: z.string(),
			}),
		),
	}),
);
type Github = (args: string[]) => Promise<unknown>;

/** Run only after checkReleaseCandidate succeeds. The draft is explicitly pinned. */
export async function promoteRelease(scope: ReleaseScope, gh: Github) {
	const { repository, revision, tag } = scope;
	const remote = `repos/${repository}`;
	const [rulesPayload, runPayload, ancestryPayload] = await Promise.all([
		gh(["api", `${remote}/rules/branches/main`]),
		gh([
			"api",
			"--paginate",
			"--slurp",
			`${remote}/commits/${revision}/check-runs?per_page=100&filter=latest`,
		]),
		gh(["api", `${remote}/compare/${revision}...main`]),
	]);
	const ancestry = z
		.object({
			status: z.enum(["identical", "ahead"]),
			merge_base_commit: z.object({ sha: commitSha }),
		})
		.safeParse(ancestryPayload);
	if (!ancestry.success || ancestry.data.merge_base_commit.sha !== revision) {
		throw new Error("The candidate is not a commit on main.");
	}
	const required = rulesSchema
		.parse(rulesPayload)
		.filter((rule) => rule.type === "required_status_checks")
		.flatMap(
			(rule) => checksRuleSchema.parse(rule).parameters.required_status_checks,
		);
	const runs = runsSchema.parse(runPayload).flatMap((page) => page.check_runs);
	if (!required.length)
		throw new Error("GitHub returned no required checks for main.");
	for (const { context, integration_id } of required) {
		const matching = runs.filter(
			(run) =>
				run.name === context &&
				run.head_sha === revision &&
				(integration_id === undefined || run.app?.id === integration_id),
		);
		if (
			matching.length !== 1 ||
			matching[0]?.status !== "completed" ||
			matching[0]?.conclusion !== "success"
		) {
			throw new Error(
				`Required GitHub check is not successful for the candidate: ${context}.`,
			);
		}
	}
	const draft = draftSchema.parse(
		await gh([
			"release",
			"view",
			tag,
			"--repo",
			repository,
			"--json",
			"isDraft,targetCommitish,tagName",
		]),
	);
	if (
		!draft.isDraft ||
		draft.targetCommitish !== revision ||
		draft.tagName !== tag
	) {
		throw new Error("Use a draft pinned to the candidate commit and tag.");
	}
	const refs = z
		.array(z.object({ ref: z.string() }))
		.parse(await gh(["api", `${remote}/git/matching-refs/tags/${tag}`]));
	const tagRef = `refs/tags/${tag}`;
	if (refs.some((ref) => ref.ref === tagRef)) {
		const resolved = z
			.object({ sha: commitSha })
			.parse(
				await gh(["api", `${remote}/commits/${encodeURIComponent(tagRef)}`]),
			);
		if (resolved.sha !== revision)
			throw new Error("The existing tag names a different commit.");
	}
	await gh([
		"release",
		"edit",
		tag,
		"--repo",
		repository,
		"--target",
		revision,
		"--draft=false",
	]);
	const [published, commit] = await Promise.all([
		gh([
			"release",
			"view",
			tag,
			"--repo",
			repository,
			"--json",
			"isDraft,targetCommitish,tagName",
		]),
		gh(["api", `${remote}/commits/${encodeURIComponent(tagRef)}`]),
	]);
	const current = draftSchema.parse(published);
	if (
		current.isDraft ||
		current.tagName !== tag ||
		z.object({ sha: commitSha }).parse(commit).sha !== revision
	) {
		throw new Error(
			"GitHub did not confirm the published release at the candidate commit.",
		);
	}
}

const ghExec = promisify(execFile);
async function github(args: string[]) {
	try {
		const { stdout } = await ghExec("gh", args, {
			timeout: 45_000,
			maxBuffer: 4 * 1024 * 1024,
		});
		return args[1] === "edit" ? undefined : JSON.parse(stdout);
	} catch {
		throw new Error(
			args[1] === "edit"
				? "Publication did not return successfully. Read the release status before retrying."
				: "GitHub could not confirm the candidate checks or draft identity.",
		);
	}
}

export async function releasePublication(args: string[], publish: boolean) {
	const options = new Map<string, string>();
	const names = new Set(["--scope", "--run-id", "--observed-after"]);
	for (let index = 0; index < args.length; index += 2) {
		const name = args[index] ?? "";
		const value = args[index + 1];
		if (
			!names.has(name) ||
			options.has(name) ||
			!value ||
			value.startsWith("--")
		) {
			throw new Error(
				"Provide --scope, --run-id and --observed-after once each.",
			);
		}
		options.set(name, value);
	}
	const scopeFile = options.get("--scope");
	const afterFile = options.get("--observed-after");
	const runId = options.get("--run-id");
	if (
		!scopeFile ||
		!isAbsolute(scopeFile) ||
		!afterFile ||
		!isAbsolute(afterFile) ||
		!runId
	) {
		throw new Error(
			"Use absolute scope/observation paths and a verification run ID.",
		);
	}
	validateRunId(runId);
	const [scope, after] = await Promise.all([
		readFile(scopeFile, "utf8").then((raw) =>
			scopeSchema.parse(JSON.parse(raw)),
		),
		readReleaseRuntime(afterFile),
	]);
	requireRecentRuntime(after, scope.revision, scope.origin, new Date());
	const keyring = sealKeyringFromEnv(process.env);
	const prisma = createPrismaClient(process.env.DATABASE_URL);
	try {
		const result = await loadResumeEvidence({
			runId,
			reportPath: join(
				process.env.VERIFY_RUN_ROOT ?? "verify-runs",
				runId,
				"report.json",
			),
			releaseMode: true,
			keyring,
			store: prismaResumeEvidenceStore(prisma),
			readText: (path) => readFile(path, "utf8"),
		});
		if (!result.ok)
			throw new Error(`Release evidence refused (${result.code}).`);
		const authorized = checkReleaseCandidate(
			scope,
			result.report,
			after,
			new Date(),
		);
		if (publish) await promoteRelease(authorized, github);
		return {
			revision: authorized.revision,
			tag: authorized.tag,
			runId,
			scenarios: authorized.requiredScenarios,
			reportSha256: result.audit.reportSha256,
			result: publish ? "PUBLISHED" : "EXTERNAL_OUTCOMES_VERIFIED",
		};
	} finally {
		await prisma.$disconnect();
	}
}
