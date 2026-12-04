import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { createPrismaClient } from "@bitovp/db";
import { z } from "zod";
import { validateRunId } from "./harness-rails";
import { releaseAcceptancePasses } from "./release-acceptance";
import {
	artifactDigest,
	commitSha,
	digestReleaseScope,
	normalizeReleaseRuntime,
	normalizeReleaseScope,
	type ReleaseScope,
	readReleaseRuntime,
	readReleaseScope,
	requireScopedRuntime,
} from "./release-runtime";
import {
	loadResumeEvidence,
	prismaResumeEvidenceStore,
	sealKeyringFromEnv,
} from "./resume-evidence";

export { normalizeReleaseRuntime } from "./release-runtime";

type ObservedReport = Parameters<typeof releaseAcceptancePasses>[0] & {
	startedAt: string;
	finishedAt: string;
	releaseRuntime?: unknown;
	releaseScopeSha256?: unknown;
};

/** The report comes from the durable authority, which also supplies its seal time. */
export function checkReleaseCandidate(
	proposed: unknown,
	report: ObservedReport,
	observedAfter: unknown,
	now: Date,
	sealedAt: string,
) {
	const scope = normalizeReleaseScope(proposed);
	const before = normalizeReleaseRuntime(report.releaseRuntime);
	const after = normalizeReleaseRuntime(observedAfter);
	requireScopedRuntime(before, scope, scope.origin, new Date(report.startedAt));
	requireScopedRuntime(after, scope, scope.origin, now);
	const finished = Date.parse(report.finishedAt);
	const sealed = Date.parse(sealedAt);
	if (
		!Number.isFinite(finished) ||
		!Number.isFinite(sealed) ||
		finished < Date.parse(report.startedAt) ||
		sealed < finished ||
		Date.parse(after.beganAt) < sealed
	)
		throw new Error(
			"Collect the later runtime observation after durable sealing.",
		);
	if (
		digestReleaseScope(scope) !== report.releaseScopeSha256 ||
		report.fingerprint.commit !== scope.revision ||
		!releaseAcceptancePasses(report, scope.requiredScenarios)
	)
		throw new Error(
			"The sealed provider result does not pass the approved scope for this revision.",
		);
	return scope;
}

const positiveId = z.number().int().positive();
const checkContext = z.string().min(1);
const checkApp = z
	.number()
	.int()
	.refine((value) => value > 0 || value === -1)
	.transform((value) => (value === -1 ? null : value))
	.nullish();
const requiredRule = z.object({
	parameters: z.object({
		required_status_checks: z.array(
			z.object({ context: checkContext, integration_id: checkApp }),
		),
	}),
});
const classic = z
	.object({
		contexts: z.array(checkContext),
		checks: z
			.array(z.object({ context: checkContext, app_id: checkApp }))
			.optional(),
	})
	.nullable();
const runs = z.array(
	z.object({
		check_runs: z.array(
			z.object({
				name: z.string(),
				app: z.object({ id: positiveId }).nullable(),
				status: z.string(),
				conclusion: z.string().nullable(),
				head_sha: z.string(),
			}),
		),
	}),
);
const statuses = z.array(
	z.object({
		sha: commitSha,
		statuses: z.array(z.object({ context: checkContext, state: z.string() })),
	}),
);
const draft = z.object({
	id: positiveId,
	draft: z.boolean(),
	tag_name: z.string(),
	target_commitish: z.string(),
	assets: z.array(
		z.object({
			name: z.string(),
			digest: artifactDigest.nullish(),
			state: z.string(),
		}),
	),
});
const activeTagPolicy = z.object({
	target: z.literal("tag"),
	enforcement: z.literal("active"),
	bypass_actors: z.array(z.unknown()).length(0),
	conditions: z.object({
		ref_name: z.object({
			include: z.array(z.string()),
			exclude: z.array(z.string()).length(0),
		}),
	}),
	rules: z.array(z.object({ type: z.string() })),
});
type Github = (
	args: string[],
	allowNoClassicProtection?: boolean,
) => Promise<unknown>;

async function verifyCandidateChecks(scope: ReleaseScope, gh: Github) {
	const { repository, revision } = scope;
	const remote = `repos/${repository}`;
	const [
		rulesPayload,
		classicPayload,
		runPayload,
		statusPayload,
		ancestryPayload,
	] = await Promise.all([
		gh(["api", `${remote}/rules/branches/main`]),
		gh(
			["api", `${remote}/branches/main/protection/required_status_checks`],
			true,
		),
		gh([
			"api",
			"--paginate",
			"--slurp",
			`${remote}/commits/${revision}/check-runs?per_page=100&filter=latest`,
		]),
		gh([
			"api",
			"--paginate",
			"--slurp",
			`${remote}/commits/${revision}/status?per_page=100`,
		]),
		gh(["api", `${remote}/compare/${revision}...main`]),
	]);
	const ancestry = z
		.object({
			status: z.enum(["identical", "ahead"]),
			merge_base_commit: z.object({ sha: commitSha }),
		})
		.safeParse(ancestryPayload);
	if (!ancestry.success || ancestry.data.merge_base_commit.sha !== revision)
		throw new Error("The candidate is not a commit on main.");
	const required = z
		.array(z.looseObject({ type: z.string() }))
		.parse(rulesPayload)
		.filter((rule) => rule.type === "required_status_checks")
		.flatMap(
			(rule) => requiredRule.parse(rule).parameters.required_status_checks,
		);
	const protection = classic.parse(classicPayload);
	for (const check of protection?.checks ?? [])
		required.push({ context: check.context, integration_id: check.app_id });
	for (const name of protection?.contexts ?? []) {
		if (!protection?.checks?.some((check) => check.context === name))
			required.push({ context: name });
	}
	if (!required.length)
		throw new Error("GitHub returned no required checks for main.");
	const checkRuns = runs.parse(runPayload).flatMap((page) => page.check_runs);
	const statusPages = statuses.parse(statusPayload);
	if (!statusPages.length || statusPages.some((page) => page.sha !== revision))
		throw new Error("GitHub did not return commit statuses for the candidate.");
	const commitStatuses = statusPages.flatMap((page) => page.statuses);
	for (const { context, integration_id } of required) {
		const matching = checkRuns.filter(
			(check) =>
				check.name === context &&
				check.head_sha === revision &&
				(integration_id == null || check.app?.id === integration_id),
		);
		const status = commitStatuses.find(
			(candidate) => candidate.context === context,
		);
		if (
			(matching.length === 0 && (!status || integration_id != null)) ||
			matching.some(
				(check) =>
					check.status !== "completed" || check.conclusion !== "success",
			) ||
			(status && status.state !== "success")
		)
			throw new Error(
				`Required GitHub check is not successful for the candidate: ${context}.`,
			);
	}
}

async function verifyProtectedTag(scope: ReleaseScope, gh: Github) {
	const remote = `repos/${scope.repository}`;
	const exactTag = `refs/tags/${scope.tag}`;
	const sets = z
		.array(
			z.array(
				z.object({
					id: positiveId,
					target: z.string(),
					enforcement: z.string(),
				}),
			),
		)
		.parse(
			await gh([
				"api",
				"--paginate",
				"--slurp",
				`${remote}/rulesets?includes_parents=true&per_page=100`,
			]),
		);
	for (const rule of sets
		.flat()
		.filter((item) => item.target === "tag" && item.enforcement === "active")) {
		const result = activeTagPolicy.safeParse(
			await gh(["api", `${remote}/rulesets/${rule.id}?includes_parents=true`]),
		);
		if (
			result.success &&
			result.data.conditions.ref_name.include.some((item) =>
				[exactTag, "refs/tags/v*", "~ALL"].includes(item),
			) &&
			result.data.rules.some((item) => item.type === "update") &&
			result.data.rules.some((item) => item.type === "deletion")
		) {
			return `${remote}/commits/${encodeURIComponent(exactTag)}`;
		}
	}
	throw new Error(
		"Protect the release tag against updates and deletion without bypass actors before promotion.",
	);
}

function checkAssets(scope: ReleaseScope, result: z.infer<typeof draft>) {
	if (
		result.assets.length !== scope.assets.length ||
		!scope.assets.every((asset) =>
			result.assets.some(
				(entry) =>
					entry.name === asset.name &&
					entry.digest === asset.digest &&
					entry.state === "uploaded",
			),
		)
	)
		throw new Error("The draft assets do not match the frozen checksums.");
}

export async function promoteRelease(
	scope: ReleaseScope,
	gh: Github,
	verifyFresh: () => void,
) {
	await verifyCandidateChecks(scope, gh);
	const tagCommitEndpoint = await verifyProtectedTag(scope, gh);
	const remote = `repos/${scope.repository}`;
	const drafts = z
		.array(z.array(draft))
		.parse(
			await gh([
				"api",
				"--paginate",
				"--slurp",
				`${remote}/releases?per_page=30`,
			]),
		)
		.flat()
		.filter((release) => release.tag_name === scope.tag && release.draft);
	const [candidate] = drafts;
	if (
		!candidate ||
		drafts.length !== 1 ||
		candidate.target_commitish !== scope.revision
	)
		throw new Error("Use one draft pinned to the candidate commit and tag.");
	const verifyTag = async () => {
		const value = z
			.object({ sha: commitSha })
			.parse(await gh(["api", tagCommitEndpoint]));
		if (value.sha !== scope.revision)
			throw new Error("The protected tag names a different commit.");
	};
	await verifyTag();
	const latest = draft.parse(
		await gh(["api", `${remote}/releases/${candidate.id}`]),
	);
	if (
		!latest.draft ||
		latest.id !== candidate.id ||
		latest.target_commitish !== scope.revision ||
		latest.tag_name !== scope.tag
	)
		throw new Error("The pinned draft changed before promotion.");
	checkAssets(scope, latest);
	verifyFresh();
	const published = draft.parse(
		await gh([
			"api",
			"-X",
			"PATCH",
			`${remote}/releases/${candidate.id}`,
			"-f",
			`tag_name=${scope.tag}`,
			"-f",
			`target_commitish=${scope.revision}`,
			"-F",
			"draft=false",
		]),
	);
	if (
		published.draft ||
		published.tag_name !== scope.tag ||
		published.id !== candidate.id
	)
		throw new Error(
			"GitHub did not confirm the published release at the candidate commit.",
		);
	checkAssets(scope, published);
	await verifyTag();
}

const ghExec = promisify(execFile);
async function github(args: string[], allowNoClassicProtection = false) {
	try {
		const { stdout } = await ghExec("gh", args, {
			timeout: 45_000,
			maxBuffer: 8 * 1024 * 1024,
		});
		return JSON.parse(stdout);
	} catch (error) {
		const stderr = (error as { stderr?: string }).stderr;
		if (
			allowNoClassicProtection &&
			stderr?.includes("Branch not protected (HTTP 404)")
		)
			return null;
		if (args.includes("PATCH"))
			throw new Error(
				"Publication did not return successfully. Read the release status before retrying.",
			);
		throw new Error(
			"GitHub could not confirm the candidate checks, tag or draft identity.",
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
		)
			throw new Error(
				"Provide --scope, --run-id and --observed-after once each.",
			);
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
	)
		throw new Error(
			"Use absolute scope/observation paths and a verification run ID.",
		);
	validateRunId(runId);
	const [scope, after] = await Promise.all([
		readReleaseScope(scopeFile),
		readReleaseRuntime(afterFile),
	]);
	requireScopedRuntime(after, scope, scope.origin, new Date());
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
		const verifyFresh = () =>
			checkReleaseCandidate(
				scope,
				result.report,
				after,
				new Date(),
				result.sealedAt,
			);
		const authorized = verifyFresh();
		if (publish) await promoteRelease(authorized, github, verifyFresh);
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
