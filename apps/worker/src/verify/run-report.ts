import { randomBytes } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { recordableError } from "./run-record";
import type { RunReport } from "./runner-contracts";

/**
 * Stage the three local exports under non-canonical names, run the DB's
 * read-only seal gate, then atomically commit DB SEALED with the exact report
 * bytes before publishing any canonical file. The DB is the sole release
 * authority; report.json/report.md/report.seal are recoverable exports. This
 * ordering has no file-only green crash window. A DB refusal removes staging
 * and fails the run. A later filesystem failure leaves no newly-published seal
 * receipt and retains this invocation's remaining unique pending bytes; it
 * never deletes canonical bytes that a concurrent repair may have completed.
 */
type SealedRunReportExportInput = {
	runDir: string;
	reportJson: string;
	reportMarkdown: string;
	seal: string;
	/** Injection seam for deterministic filesystem-failure tests. */
	publishFile?: (pending: string, published: string) => Promise<void>;
};

const sealedRunReportFiles = (input: SealedRunReportExportInput) => {
	// A recovery may overlap the original publisher or another recovery. Fixed
	// pending names let one invocation rename/delete another invocation's bytes.
	// Per-invocation names make identical DB-authoritative repairs idempotent.
	const nonce = randomBytes(12).toString("hex");
	return [
		{
			pending: join(input.runDir, `report.json.pending.${nonce}`),
			published: join(input.runDir, "report.json"),
			contents: input.reportJson,
		},
		{
			pending: join(input.runDir, `report.md.pending.${nonce}`),
			published: join(input.runDir, "report.md"),
			contents: input.reportMarkdown,
		},
		{
			pending: join(input.runDir, `report.seal.pending.${nonce}`),
			published: join(input.runDir, "report.seal"),
			contents: `${input.seal}\n`,
		},
	];
};

async function stageSealedRunReportExports(
	files: ReturnType<typeof sealedRunReportFiles>,
): Promise<void> {
	await Promise.all(
		files.map((file) => writeFile(file.pending, file.contents)),
	);
}

async function publishStagedRunReportExports(
	files: ReturnType<typeof sealedRunReportFiles>,
	publishFile: (pending: string, published: string) => Promise<void>,
): Promise<{ exported: boolean; error?: string }> {
	try {
		// The array order is the export protocol: the local seal is never visible
		// before both report representations. It is still only an export receipt;
		// the DB row owns release authority.
		for (const file of files) {
			await publishFile(file.pending, file.published);
		}
		return { exported: true };
	} catch (publishError) {
		// Never delete canonical paths here: a concurrent repair may already have
		// published the same validated DB-authoritative bytes. If that happened, this repair
		// is successful too. Otherwise the seal-last protocol means a partial write
		// is not a local release receipt, and this invocation's remaining unique
		// pending files are safe material for diagnosis/retry.
		const canonicalMatches = await Promise.all(
			files.map(
				async (file) =>
					(await readFile(file.published, "utf8").catch(() => null)) ===
					file.contents,
			),
		);
		if (canonicalMatches.every(Boolean)) {
			await Promise.all(files.map((file) => rm(file.pending, { force: true })));
			return { exported: true };
		}
		return { exported: false, error: recordableError(publishError) };
	}
}

/** Rebuild local exports from a self-contained SEALED database row. */
export async function restoreSealedRunReportExports(
	input: SealedRunReportExportInput,
): Promise<{ exported: boolean; error?: string }> {
	const files = sealedRunReportFiles(input);
	await stageSealedRunReportExports(files);
	return publishStagedRunReportExports(files, input.publishFile ?? rename);
}

export async function publishSealedRunReport(
	input: SealedRunReportExportInput & {
		validateDurably: () => Promise<void>;
		sealDurably: () => Promise<void>;
	},
): Promise<{ exported: boolean; error?: string }> {
	const files = sealedRunReportFiles(input);
	await stageSealedRunReportExports(files);
	try {
		await input.validateDurably();
		// SEALED is truthful here because this callback stores reportJson,
		// reportMarkdown, digest, seal and evidence in the same DB row update.
		await input.sealDurably();
	} catch (err) {
		await Promise.all(files.map((file) => rm(file.pending, { force: true })));
		throw err;
	}
	return publishStagedRunReportExports(files, input.publishFile ?? rename);
}

export function formatRunReport(report: RunReport): string {
	const fp = report.fingerprint;
	const lines = [
		`# verify run ${report.runId}`,
		"",
		`${report.startedAt} → ${report.finishedAt}`,
		"",
		`commit \`${fp.commit}\` · checkout migration \`${fp.checkoutLatestMigration}\` · DB migration \`${fp.dbLatestMigration}\`${
			fp.drift
				? " · **DRIFT — the DB and the checkout disagree; this run's results describe a hybrid**"
				: ""
		}`,
		"",
	];
	if (report.releaseAcceptance) {
		const { status, requiredScenarios, issues } = report.releaseAcceptance;
		lines.push(
			`Release scenario acceptance: **${status}**`,
			`Required scenarios: ${requiredScenarios.join(", ")}`,
			"Identity scope: verifier build and database schema. Installed Web and Worker images and feature settings require deployment evidence.",
			...issues.map((issue) => `- ${issue}`),
			"",
		);
	}
	lines.push("| scenario | verdict | detail |", "|---|---|---|");
	for (const o of report.outcomes) {
		lines.push(
			`| ${o.scenario} | ${o.verdict} | ${o.reason.replace(/\|/g, "\\|")} |`,
		);
	}
	const c = report.counts;
	lines.push(
		"",
		`PASS ${c.PASS} · WARN ${c.WARN} · FAIL ${c.FAIL} · SKIP ${c.SKIP} · INVALID ${c.INVALID} · total ${report.outcomes.length}`,
		"",
		"Every scenario in the corpus appears above. A SKIP names the resource that",
		"would open it; an INVALID is a harness fault and is never product-green.",
	);
	lines.push(...leastTrustworthyGreens(report));
	lines.push(...liveExecutionReview(report));
	lines.push(...originLatency(report));
	lines.push(...wizardPaths(report));
	return `${lines.join("\n")}\n`;
}

/** Keep operational IDs visible without printing source contents or credentials. */
function liveExecutionReview(report: RunReport): string[] {
	const intents = (report.resourceIntents ?? []).filter(
		(i) => i.kind === "LIVE_CHANNEL",
	);
	const outcomes = report.outcomes.filter((o) => o.liveCleanup);
	if (!intents.length && !outcomes.length) return [];
	const unresolved = new Set(
		intents
			.filter(
				(i) => i.cleanupState === "PENDING" || i.cleanupState === "UNRESOLVED",
			)
			.map((i) => i.scenario),
	);
	const details: string[] = [];
	for (const outcome of outcomes) {
		const {
			scenario,
			liveCleanup: seal,
			liveExecutionReview: review,
		} = outcome;
		if (!seal?.clean) unresolved.add(scenario);
		const proof = seal?.execution;
		const comparison = review
			? `${review.reportVerdict} → ${outcome.verdict} (${review.attribution})`
			: "legacy evidence cannot be re-evaluated";
		details.push(
			`- ${scenario} · ${comparison} · verification ${proof?.verificationId ?? "unknown"} · channel ${seal?.channelId ?? "unknown"} · run ${proof?.target?.runId ?? "unknown"} · encoding ${proof?.target?.encodingId ?? "unknown"}`,
		);
		for (const request of [proof?.feed, proof?.record])
			if (request)
				details.push(
					`  - ${request.operation} ${request.requestId} → ${request.issuedId ?? "pending"}`,
				);
	}
	for (const i of intents)
		if (
			unresolved.has(i.scenario) &&
			!outcomes.some((o) => o.scenario === i.scenario)
		)
			details.push(
				`- ${i.scenario} · verification ${i.id} · ${i.cleanupState}`,
			);
	return [
		"",
		"## Live verification",
		"",
		`Unresolved Live cleanups: ${unresolved.size}`,
		"Report verdict → final verdict (execution evidence)",
		"",
		...details,
		...(unresolved.size
			? [
					"",
					"Look up the original verificationId and requestId via GET /api/live-channels/verification/v1 before any manual cleanup.",
				]
			: []),
	];
}

/**
 * Which of the wizard's two submit paths each scenario used.
 *
 * "Verified" means something different depending on the answer: the FORM path exercises
 * `buildPlan`, i.e. what an operator filling in the wizard produces; the IMPORT path exercises
 * `buildSubmissionPlan`, i.e. what an operator pasting a plan produces. Both are real, and a
 * report that does not distinguish them lets the reader assume the first when it was the second.
 *
 * Only the exceptions are listed. All-form is the expected state and a table of 65 identical
 * rows would bury the two that matter.
 */
function wizardPaths(report: RunReport): string[] {
	const viaImport = report.outcomes.filter(
		(o) => o.submittedVia === "wizard-import",
	);
	if (viaImport.length === 0) {
		return [];
	}
	const out = [
		"",
		"## Submitted through the wizard's IMPORT path, not the form",
		"",
		"These scenarios exercise `buildSubmissionPlan` (paste-a-plan), not `buildPlan`",
		"(fill-in-the-form), because the form cannot author them. The reason names the field.",
		"",
		"| scenario | what the form cannot author |",
		"|---|---|",
	];
	for (const o of viaImport) {
		out.push(
			`| ${o.scenario} | ${(o.wizardDivergence ?? "a different wizard (live channels have their own form)").replace(/\|/g, "\\|")} |`,
		);
	}
	return out;
}

/**
 * What the real origin measured, printed next to the constant it justifies.
 *
 * `MIN_SAMPLE_GAP_SEC = 10` decides whether the live movement checks can mean anything, and it
 * was a reasoned guess. A reviewer asked for a measurement, so the runner takes one — and it is
 * printed HERE rather than only in report.json, because a measurement nobody reads cannot
 * justify anything. Nothing branches on it: a slow origin must not become a FAIL.
 */
function originLatency(report: RunReport): string[] {
	const measured = report.outcomes.filter(
		(o) => o.firstPublishNote !== undefined,
	);
	if (measured.length === 0) {
		return [];
	}
	const out = [
		"",
		"## Origin publish latency (live)",
		"",
		"Time from the feed being up to the first playable segment appearing in the media",
		"playlist. Recorded, never gated on. Compare with MIN_SAMPLE_GAP_SEC in engine-live.ts:",
		"a sample gap below this cannot show movement.",
		"",
		"| channel | first segment after | note |",
		"|---|---|---|",
	];
	for (const o of measured) {
		out.push(
			`| ${o.scenario} | ${o.firstPublishMs !== undefined ? `${(o.firstPublishMs / 1000).toFixed(1)}s` : "not observed"} | ${(o.firstPublishNote ?? "").replace(/\|/g, "\\|")} |`,
		);
	}
	return out;
}

/**
 * The greens that verified the least, worst first — because a PASS is not a quantity.
 *
 * A scenario whose checks came back `PASS 2 · SKIP 30` is reported in exactly the same word as
 * one that came back `PASS 34 · SKIP 0`, and the first has barely touched the product. Every
 * "green over a population it could not reach" defect this harness has shipped would have shown
 * up here as a skew, so the skew is now printed next to the verdict instead of being derivable
 * only by opening report.json.
 *
 * Ranked by skipped ÷ evaluated rather than by skip count, so a big scenario with a few
 * legitimate SKIPs does not crowd out a small one that verified almost nothing.
 */
function leastTrustworthyGreens(report: RunReport): string[] {
	const ranked = report.outcomes
		.filter((o) => o.verdict === "PASS" || o.verdict === "WARN")
		.flatMap((o) => {
			const k = o.checks;
			if (!k) {
				return [];
			}
			const evaluated = k.PASS + k.WARN + k.FAIL;
			const skipped = k.SKIP;
			/**
			 * The guard is for `0 / 0`, and only that.
			 *
			 * I first wrote that dividing by zero "produces NaN" — it does not: `12 / 0` is
			 * `Infinity`, which already sorts first and already prints as ∞, so a mutation to
			 * plain division survived the test I wrote to catch it. The case that genuinely needs
			 * this is a green carrying check counts that are ALL zero — nothing evaluated and
			 * nothing skipped, which `live:measured-something` exists because the engine has
			 * really produced. `0 / 0` is NaN, a NaN comparator leaves the array in whatever order
			 * it was already in, and the most worthless green in the run lands wherever chance
			 * put it.
			 */
			const ratio =
				evaluated === 0 ? Number.POSITIVE_INFINITY : skipped / evaluated;
			return [{ scenario: o.scenario, evaluated, skipped, ratio }];
		})
		.sort((a, b) => b.ratio - a.ratio)
		.slice(0, 10);
	if (ranked.length === 0) {
		return [];
	}
	const out = [
		"",
		"## Greens that verified the least",
		"",
		"Ranked by skipped ÷ evaluated. A PASS high on this list is a scenario the harness",
		"could barely see — treat it as unverified rather than as working.",
		"",
		"| scenario | evaluated | skipped | skipped/evaluated |",
		"|---|---|---|---|",
	];
	for (const r of ranked) {
		out.push(
			`| ${r.scenario} | ${r.evaluated} | ${r.skipped} | ${r.ratio === Number.POSITIVE_INFINITY ? "∞ (nothing evaluated)" : r.ratio.toFixed(2)} |`,
		);
	}
	return out;
}
