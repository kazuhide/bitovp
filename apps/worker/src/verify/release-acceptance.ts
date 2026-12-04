export type ReleaseAcceptance = {
	status: "passed" | "blocked";
	requiredScenarios: readonly string[];
	issues: readonly string[];
};

type ReleaseFingerprint = {
	commit: string;
	checkoutLatestMigration: string;
	dbLatestMigration: string;
	drift: boolean;
};

type ReleaseEvidence = {
	algorithm: string;
	keyId: string | null;
	manifest: { scenarios: readonly { scenario: string }[] };
};

type ReleaseReport = {
	fingerprint: ReleaseFingerprint;
	outcomes: readonly {
		scenario: string;
		verdict: string;
		resumedFromRunId?: unknown;
	}[];
	resourceIntents?: readonly {
		scenario: string;
		state: string;
		cleanupState: string;
		localId: string | null;
		providerIds: readonly string[];
	}[];
};

export function isSafeScenario(value: string): boolean {
	return (
		/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) && !value.includes("..")
	);
}

export function isReleaseSelection(value: unknown): value is string[] {
	return (
		Array.isArray(value) &&
		value.length > 0 &&
		value.every((name) => typeof name === "string" && isSafeScenario(name)) &&
		new Set(value).size === value.length
	);
}

export function releaseFingerprintIssue(fingerprint: ReleaseFingerprint) {
	if (!/^[a-f0-9]{40}$/.test(fingerprint.commit)) {
		return "The verifier build needs an identifiable full Git revision.";
	}
	const migrationName = /^\d{14}_[A-Za-z0-9_-]+$/;
	if (
		!migrationName.test(fingerprint.checkoutLatestMigration) ||
		!migrationName.test(fingerprint.dbLatestMigration)
	) {
		return "The verifier and database migration names must be known.";
	}
	if (
		fingerprint.drift ||
		fingerprint.checkoutLatestMigration !== fingerprint.dbLatestMigration
	) {
		return "The verifier and database migrations differ.";
	}
}

export function assessReleaseAcceptance(
	report: ReleaseReport,
	requiredScenarios: readonly string[],
	evidence: ReleaseEvidence | undefined,
): ReleaseAcceptance {
	const issues: string[] = [];
	if (!isReleaseSelection(requiredScenarios)) {
		issues.push("Release acceptance needs a nonempty, unique scenario scope.");
	}
	const fingerprint = releaseFingerprintIssue(report.fingerprint);
	if (fingerprint) issues.push(fingerprint);
	if (evidence?.algorithm !== "HMAC_SHA256" || !evidence.keyId) {
		issues.push("Required release evidence has no named HMAC authority.");
	}
	if (
		report.outcomes.some(
			(outcome) => outcome.verdict === "FAIL" || outcome.verdict === "INVALID",
		)
	) {
		issues.push("The run contains a product failure or an invalid result.");
	}
	for (const scenario of requiredScenarios) {
		const outcomes = report.outcomes.filter(
			(outcome) => outcome.scenario === scenario,
		);
		const [outcome] = outcomes;
		if (!outcome || outcomes.length !== 1) {
			issues.push(
				`${scenario}: expected one outcome, found ${outcomes.length}.`,
			);
			continue;
		}
		if (outcome.verdict !== "PASS" || outcome.resumedFromRunId !== undefined) {
			issues.push(
				`${scenario}: a fresh PASS is required (observed ${outcome.resumedFromRunId !== undefined ? "reused evidence" : outcome.verdict}).`,
			);
			continue;
		}
		const intents =
			report.resourceIntents?.filter(
				(intent) => intent.scenario === scenario,
			) ?? [];
		const [intent] = intents;
		if (
			!intent ||
			intents.length !== 1 ||
			intent.state !== "TERMINAL" ||
			intent.cleanupState !== "CLEANED" ||
			!intent.localId ||
			intent.providerIds.length === 0
		) {
			issues.push(
				`${scenario}: missing an exact terminal, cleaned paid-resource intent.`,
			);
		}
		if (
			evidence?.manifest.scenarios.filter(
				(entry) => entry.scenario === scenario,
			).length !== 1
		) {
			issues.push(`${scenario}: expected one retained plan and report pair.`);
		}
	}
	return {
		status: issues.length === 0 ? "passed" : "blocked",
		requiredScenarios,
		issues,
	};
}

/** Called only after the runner has durably sealed the report in the database. */
export function releaseAcceptancePasses(
	report: ReleaseReport & {
		evidence?: ReleaseEvidence;
		releaseAcceptance?: ReleaseAcceptance;
	},
	requiredScenarios: readonly string[],
): boolean {
	const recorded = report.releaseAcceptance;
	return (
		recorded?.status === "passed" &&
		recorded.issues.length === 0 &&
		JSON.stringify(recorded.requiredScenarios) ===
			JSON.stringify(requiredScenarios) &&
		assessReleaseAcceptance(report, requiredScenarios, report.evidence)
			.status === "passed"
	);
}
