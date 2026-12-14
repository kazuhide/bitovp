export type Verdict = "PASS" | "WARN" | "FAIL" | "SKIP";

export type Check = {
	/** Stable id so a report diff is readable across runs. */
	id: string;
	area:
		| "muxing"
		| "rendition"
		| "manifest"
		| "drm"
		| "thumbnails"
		| "sprites"
		| "qc"
		| "hygiene";
	verdict: Verdict;
	/** One line, in the form "what was expected vs what was there". */
	detail: string;
};

export type VerificationReport = {
	planName: string;
	checks: Check[];
	counts: Record<Verdict, number>;
	/** FAIL count — the number a caller gates on. Derived; see `appendCheck`. */
	readonly failed: number;
};

/**
 * Append a check to a finished report and keep every derived number honest.
 *
 * `build` used to snapshot `failed: counts.FAIL`, and callers appended checks after the
 * fact by bumping `counts.FAIL` directly. `verify job` returns `report.failed` as its
 * PROCESS EXIT CODE — so a truncated listing printed `FAIL 1` in its own summary and
 * exited 0, which the nightly job reads as green. The comment beside that push described
 * the mechanism it was failing to use (review catch).
 *
 * `failed` is a getter now, so no snapshot can go stale, and this is the only sanctioned
 * way to append: fixing the single call site would have left the trap armed for whoever
 * pushes the next check.
 */
export function appendCheck(report: VerificationReport, check: Check): void {
	report.checks.push(check);
	report.counts[check.verdict] += 1;
}

/**
 * Per-title evidence gaps that forbid a release PASS.
 *
 * A SKIP is normally capability-limited and does not make an otherwise useful
 * report fail. The per-title population is different: it is the authority for
 * which RESULT rungs and output legs existed. If that authority is incomplete,
 * legacy, or cannot be joined to a provider output, another artefact's PASS
 * must not launder the scenario green. Callers map these rows to INVALID while
 * preserving the SKIP/UNVERIFIED classification inside the report.
 */
export function perTitleUnverifiedChecks(
	report: Pick<VerificationReport, "checks">,
): Check[] {
	return report.checks.filter(
		(check) =>
			check.verdict === "SKIP" &&
			(check.id.startsWith("pertitle:") || check.id.startsWith("qc:pertitle:")),
	);
}

export class ReportBuilder {
	readonly checks: Check[] = [];

	add(id: string, area: Check["area"], verdict: Verdict, detail: string): void {
		this.checks.push({ id, area, verdict, detail });
	}

	pass(id: string, area: Check["area"], detail: string): void {
		this.add(id, area, "PASS", detail);
	}
	fail(id: string, area: Check["area"], detail: string): void {
		this.add(id, area, "FAIL", detail);
	}
	warn(id: string, area: Check["area"], detail: string): void {
		this.add(id, area, "WARN", detail);
	}
	skip(id: string, area: Check["area"], detail: string): void {
		this.add(id, area, "SKIP", detail);
	}

	/** `cond ? PASS : FAIL`, so a call site reads as the assertion it is. */
	assert(
		id: string,
		area: Check["area"],
		cond: boolean,
		detail: string,
	): boolean {
		this.add(id, area, cond ? "PASS" : "FAIL", detail);
		return cond;
	}

	build(planName: string): VerificationReport {
		const counts: Record<Verdict, number> = {
			PASS: 0,
			WARN: 0,
			FAIL: 0,
			SKIP: 0,
		};
		for (const c of this.checks) {
			counts[c.verdict] += 1;
		}
		return {
			planName,
			checks: this.checks,
			counts,
			// Derived, never snapshotted: see `appendCheck`.
			get failed() {
				return counts.FAIL;
			},
		};
	}
}

export function deliveryMirrorIncompleteReason(
	report: Pick<VerificationReport, "checks">,
): string | undefined {
	const mirrors = report.checks.filter(
		(check) =>
			check.verdict === "SKIP" &&
			(check.id.startsWith("hygiene:s3-role-mirror:") ||
				check.id.startsWith("hygiene:delivery-mirror:")),
	);
	return mirrors.length > 0
		? mirrors.map((mirror) => mirror.detail).join("; ")
		: undefined;
}

/**
 * Counts → verdict for a VOD scenario report. The twin of the zero-PASS branch
 * in `outcomeFromLiveResult`, and out here for the same stated reason: buried
 * inside `runVerification` it needed a real encoding to reach, so nothing tested
 * it — and the rule the live arm and `exitCodeFor` both apply never arrived.
 *
 * What that cost: the VOD arm scored FAIL=0, WARN=0 as PASS without ever asking
 * whether anything had PASSed. A scenario whose every check SKIPped (credentials
 * absent, or an output that could not be opened at all) therefore read green;
 * the top-level exit sums only FAIL and INVALID, so the process exited 0 and
 * `verify-nightly.sh` printed "all scenarios green" over a corpus that verified
 * nothing. A report with no PASS verified nothing whatever its FAIL count says
 * (design §5) — INVALID keeps a harness or credential problem from reading as
 * an encoder pass, and INVALID is never product-green.
 */
export function vodVerdictForCounts(counts: {
	PASS: number;
	WARN: number;
	FAIL: number;
}): "PASS" | "WARN" | "FAIL" | "INVALID" {
	if (counts.PASS === 0) {
		return "INVALID";
	}
	if (counts.FAIL > 0) {
		return "FAIL";
	}
	if (counts.WARN > 0) {
		return "WARN";
	}
	return "PASS";
}

/**
 * The VOD scenario's verdict AND its reason, together.
 *
 * Extracted for the reason `outcomeFromLiveResult` was: a decision that only a
 * real encoding can reach is a decision nothing can test. The first cut of this
 * fix extracted the RULE and left the wiring inline — and review-298 showed
 * that was not enough. Reverting the single call site to the pre-fix ternary
 * re-introduced the whole defect (all-SKIP scenarios scoring PASS, the nightly
 * printing "all scenarios green") with the entire worker suite still green,
 * because no test invokes `runVerification` at all.
 *
 * Returning the whole outcome leaves the call site a spread with nothing to get
 * wrong. It also removes a second copy of the rule: the old `reason` re-derived
 * `verdict === "INVALID"` beside the verdict that already knew.
 */
export function vodOutcomeForReport(
	report: VerificationReport,
	scenarioName: string,
	releaseRequired = false,
): {
	verdict: "PASS" | "WARN" | "FAIL" | "INVALID";
	reason: string;
} {
	const counts = report.counts;
	const verdict = vodVerdictForCounts(counts);
	if (verdict === "INVALID") {
		return {
			verdict,
			reason: `no check PASSed for ${scenarioName} — this report verified nothing, which is not a pass`,
		};
	}
	if (counts.FAIL > 0) {
		return {
			verdict,
			reason: report.checks
				.filter((c) => c.verdict === "FAIL")
				.slice(0, 2)
				.map((c) => `${c.id}: ${c.detail}`)
				.join(" | "),
		};
	}
	const mirrorReason = deliveryMirrorIncompleteReason(report);
	if (mirrorReason) {
		return { verdict: "INVALID", reason: mirrorReason };
	}
	const unverified = perTitleUnverifiedChecks(report);
	if (unverified.length > 0) {
		return {
			verdict: "INVALID",
			reason: `per-title evidence is UNVERIFIED for ${scenarioName} — ${unverified
				.map((check) => `${check.id}: ${check.detail}`)
				.join("; ")}`,
		};
	}
	// A release that claims this scenario needs evidence for its configured
	// protection as well as the rest of its output. Other skips stay diagnostic.
	const unverifiedDrm =
		releaseRequired &&
		report.checks.find(
			(check) => check.area === "drm" && check.verdict === "SKIP",
		);
	if (unverifiedDrm) {
		return {
			verdict: "INVALID",
			reason: `Configured DRM evidence is incomplete for ${scenarioName} — ${unverifiedDrm.id}: ${unverifiedDrm.detail}`,
		};
	}
	return { verdict, reason: `${counts.PASS} check(s) passed` };
}
