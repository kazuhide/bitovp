import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createPrismaClient } from "@bitovp/db";
import { z } from "zod";
import { sealReport, validateRunId, verifyReportSeal } from "./harness-rails";
import { releaseAcceptancePasses } from "./release-acceptance";
import {
	artifactDigest,
	commitSha,
	digestReleaseScope,
	normalizeReleaseRuntime,
	normalizeReleaseScope,
	type ReleaseRuntime,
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

type CommittedRelease = {
	runId: string;
	reportSha256: string;
	sealedAt: string;
	report: ObservedReport;
	key: string;
};

const boundObservation = z.strictObject({
	runId: z.string(),
	reportSha256: z.string().regex(/^[a-f0-9]{64}$/),
	runtime: z.unknown(),
	seal: z.string().regex(/^hmac-sha256:[a-f0-9]{64}$/),
});

function afterSealStatement(run: CommittedRelease, runtime: ReleaseRuntime) {
	return JSON.stringify([
		"bitovp-release-after-seal-v1",
		run.runId,
		run.reportSha256,
		run.sealedAt,
		runtime,
	]);
}

export async function observeReleaseAfterSeal(
	scope: ReleaseScope,
	readCommitted: () => Promise<CommittedRelease>,
	probe: () => Promise<unknown>,
	now: () => Date = () => new Date(),
) {
	const run = await readCommitted();
	const runtime = normalizeReleaseRuntime(await probe());
	checkReleaseCandidate(scope, run.report, runtime, now(), run.sealedAt);
	return {
		runId: run.runId,
		reportSha256: run.reportSha256,
		runtime,
		seal: sealReport(afterSealStatement(run, runtime), run.key),
	};
}

export function verifyAfterSeal(run: CommittedRelease, observation: unknown) {
	const proof = boundObservation.parse(observation);
	const runtime = normalizeReleaseRuntime(proof.runtime);
	if (
		proof.runId !== run.runId ||
		proof.reportSha256 !== run.reportSha256 ||
		!verifyReportSeal(afterSealStatement(run, runtime), proof.seal, run.key).ok
	)
		throw new Error("The later smoke is not bound to this sealed report.");
	return runtime;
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

export async function observeReleaseDraft(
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
		throw new Error("The pinned draft changed during verification.");
	checkAssets(scope, latest);
	await verifyTag();
	verifyFresh();
	return latest.id;
}

const execute = promisify(execFile);
async function github(args: string[], allowNoClassicProtection = false) {
	try {
		const { stdout } = await execute(
			"gh",
			["api", "--method", "GET", ...args.slice(1)],
			{ timeout: 45_000, maxBuffer: 8 * 1024 * 1024 },
		);
		return JSON.parse(stdout);
	} catch (error) {
		const stderr = (error as { stderr?: string }).stderr;
		if (
			allowNoClassicProtection &&
			stderr?.includes("Branch not protected (HTTP 404)")
		)
			return null;
		throw new Error(
			"GitHub could not confirm the candidate checks, tag or draft identity.",
		);
	}
}

async function runDeploymentSmoke(config: string) {
	const scratch = await mkdtemp(join(tmpdir(), "bitovp-release-smoke-"));
	const output = join(scratch, "runtime.json");
	try {
		const script = fileURLToPath(
			new URL("../../../../scripts/post-deploy-smoke.mjs", import.meta.url),
		);
		await execute(
			process.execPath,
			[script, "--config", config, "--output", output, "--identity-only"],
			{ timeout: 120_000, maxBuffer: 65_536 },
		);
		return await readReleaseRuntime(output);
	} catch {
		throw new Error(
			"The deployment smoke could not verify the running candidate.",
		);
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}

export async function releaseGate(
	args: string[],
	command: "observe-release" | "release-gate" | "release-draft-gate",
) {
	const options = new Map<string, string>();
	const observe = command === "observe-release";
	const names = observe
		? ["--scope", "--run-id", "--smoke-config", "--output"]
		: ["--scope", "--run-id", "--observed-after"];
	for (let index = 0; index < args.length; index += 2) {
		const name = args[index] ?? "";
		const value = args[index + 1];
		if (
			!names.includes(name) ||
			options.has(name) ||
			!value ||
			value.startsWith("--")
		)
			throw new Error(`Supply ${names.join(", ")} once each.`);
		options.set(name, value);
	}
	const scopeFile = options.get("--scope");
	const runId = options.get("--run-id");
	const input = options.get(observe ? "--smoke-config" : "--observed-after");
	const output = options.get("--output");
	if (
		!scopeFile ||
		!isAbsolute(scopeFile) ||
		!input ||
		!isAbsolute(input) ||
		!runId ||
		(observe && (!output || !isAbsolute(output)))
	)
		throw new Error("Use absolute paths and a verification run ID.");
	validateRunId(runId);
	const scope = await readReleaseScope(scopeFile);
	const keyring = sealKeyringFromEnv(process.env);
	const prisma = createPrismaClient(process.env.DATABASE_URL);
	const readCommitted = async (): Promise<CommittedRelease> => {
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
		const { reportSha256, keyId } = result.audit;
		const key =
			keyId && Object.hasOwn(keyring.keys, keyId)
				? keyring.keys[keyId]
				: undefined;
		if (!reportSha256 || !key)
			throw new Error("The committed provider report requires its HMAC key.");
		return {
			runId: result.runId,
			reportSha256,
			key,
			report: result.report,
			sealedAt: result.sealedAt,
		};
	};
	try {
		if (observe && output) {
			const proof = await observeReleaseAfterSeal(scope, readCommitted, () =>
				runDeploymentSmoke(input),
			);
			await writeFile(output, `${JSON.stringify(proof, null, 2)}\n`, {
				flag: "wx",
				mode: 0o600,
			});
			return {
				result: "LATER_RUNTIME_OBSERVED",
				runId,
				reportSha256: proof.reportSha256,
			};
		}
		const run = await readCommitted();
		const after = verifyAfterSeal(
			run,
			JSON.parse(await readFile(input, "utf8")),
		);
		const verifyFresh = () =>
			checkReleaseCandidate(scope, run.report, after, new Date(), run.sealedAt);
		const authorized = verifyFresh();
		const draftId =
			command === "release-draft-gate"
				? await observeReleaseDraft(authorized, github, verifyFresh)
				: undefined;
		return {
			revision: authorized.revision,
			tag: authorized.tag,
			runId,
			scenarios: authorized.requiredScenarios,
			reportSha256: run.reportSha256,
			...(draftId ? { draftId } : {}),
			result: draftId ? "RELEASE_DRAFT_OBSERVED" : "EXTERNAL_OUTCOMES_VERIFIED",
		};
	} finally {
		await prisma.$disconnect();
	}
}
