import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main, type RunReport } from "./runner";

const scenario = "fixed-bitrate-hls-on-aws-role";
const unrelated = "excluded-delivery";
const migration = "20261204130000_vod_standalone_analysis";

function report(
	outcomes: RunReport["outcomes"] = [
		{ scenario, verdict: "PASS", reason: "verified output" },
		{ scenario: unrelated, verdict: "SKIP", reason: "not selected" },
	],
): RunReport & { evidence: NonNullable<RunReport["evidence"]> } {
	return {
		runId: "release-run",
		startedAt: "2026-12-04T00:00:00.000Z",
		finishedAt: "2026-12-04T00:01:00.000Z",
		fingerprint: {
			commit: "a".repeat(40),
			checkoutLatestMigration: migration,
			dbLatestMigration: migration,
			drift: false,
		},
		preflight: [],
		outcomes,
		counts: {
			PASS: outcomes.filter((entry) => entry.verdict === "PASS").length,
			WARN: outcomes.filter((entry) => entry.verdict === "WARN").length,
			FAIL: outcomes.filter((entry) => entry.verdict === "FAIL").length,
			SKIP: outcomes.filter((entry) => entry.verdict === "SKIP").length,
			INVALID: outcomes.filter((entry) => entry.verdict === "INVALID").length,
		},
		releaseAcceptance: {
			status: "passed",
			requiredScenarios: [scenario],
			issues: [],
		},
		resourceIntents: [
			{
				id: "intent",
				scenario,
				kind: "VOD_JOB",
				verificationKey: "key",
				requestSha256: "b".repeat(64),
				resourceName: null,
				state: "TERMINAL",
				localId: "local-job",
				providerId: "provider-job",
				providerIds: ["provider-job"],
				candidates: null,
				cleanupState: "CLEANED",
				readback: { terminal: true },
				possiblyCreatedKeys: ["one"],
				cleanedResourceKeys: ["one"],
				closureDigest: "c".repeat(64),
				error: null,
				recoveryOwner: null,
				recoveryLeaseUntil: null,
				recoveryGeneration: 0,
			},
		],
		evidence: {
			version: 1,
			algorithm: "HMAC_SHA256",
			keyId: "test-key",
			retentionUntil: "2027-01-01T00:00:00.000Z",
			manifest: {
				version: 1,
				scenarios: [
					{
						scenario,
						planFile: `${scenario}.plan.json`,
						reportFile: `${scenario}.report.json`,
						planSha256: "d".repeat(64),
						reportSha256: "e".repeat(64),
					},
				],
			},
			reportMarkdownSha256: "f".repeat(64),
		},
	};
}

function fixture(result: RunReport) {
	const disconnect = vi.fn(async () => undefined);
	const createPrismaClient = vi.fn(
		() => ({ $disconnect: disconnect }) as never,
	);
	const runVerification = vi.fn(async () => result);
	return { createPrismaClient, runVerification, disconnect };
}

describe("verify run release acceptance", () => {
	beforeEach(() => {
		vi.stubEnv("VERIFY_BASE_URL", "http://127.0.0.1:3100");
		vi.stubEnv("VERIFY_RELEASE_MODE", "");
		vi.stubEnv("VERIFY_SEAL_KEY_ID", "test-key");
		vi.stubEnv("VERIFY_SEAL_KEY", "test-signing-key-only-for-fixtures");
		vi.stubEnv("VERIFY_SEAL_KEYS", "");
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	it.each([
		["--live-feed-once"],
		["--live-feed-once", "--live-feed-seconds"],
		["--live-feed-once", "--live-feed-seconds", "14"],
		["--live-feed-once", "--live-feed-seconds", "45", "--live-feed-once"],
		["--live-feed-once=false", "--live-feed-seconds", "45"],
		["--live-feed-once", "false", "--live-feed-seconds", "45"],
		[
			"--live-feed-once",
			"--live-feed-seconds",
			"45",
			"--live-feed-seconds",
			"60",
		],
		["--live-feed-once", "--live-feed-seconds", "45", "--only", scenario],
		["--live-feed-once", "--live-feed-seconds", "45", "--only=live-rtmp-hd"],
	])("rejects invalid single-pass options before opening the DB (case %#)", async (...args) => {
		const deps = fixture(report());
		expect(await main(args, deps)).toBe(2);
		expect(deps.createPrismaClient).not.toHaveBeenCalled();
	});

	it.each([
		false,
		true,
	])("keeps the release selection and budget with liveFeedOnce=%s", async (once) => {
		const deps = fixture(report());
		const names = [scenario, "live-rtmp-hd"];
		const code = await main(
			[
				"--release",
				"--only",
				names.join(","),
				"--max-submits",
				"2",
				"--live-feed-seconds",
				"45",
				...(once ? ["--live-feed-once"] : []),
			],
			deps,
		);
		// The mock returns only a VOD PASS. The selected Live leg must still block release.
		expect(code).toBe(1);
		expect(deps.runVerification).toHaveBeenCalledWith(
			expect.objectContaining({
				only: names,
				liveFeedSeconds: 45,
				maxSubmits: 2,
				releaseMode: true,
				...(once ? { liveFeedOnce: true } : {}),
			}),
		);
		if (!once)
			expect(deps.runVerification).not.toHaveBeenCalledWith(
				expect.objectContaining({ liveFeedOnce: true }),
			);
	});

	it.each([
		["missing scope", []],
		["empty scope", ["--only", ""]],
		["blank entry", ["--only", `${scenario},`]],
		["duplicate scenario", ["--only", `${scenario},${scenario}`]],
		["duplicate flag", ["--only", scenario, "--only", scenario]],
		["unsafe scenario", ["--only", "unknown/scenario"]],
		["unknown scenario", ["--only", "unknown-release-scenario"]],
		["dry run", ["--only", scenario, "--dry-run"]],
		["resume", ["--only", scenario, "--resume-from", "report.json"]],
		["resume without an argument", ["--only", scenario, "--resume-from"]],
		[
			"unbound observation",
			["--only", scenario, "--release-runtime", "before.json"],
		],
		[
			"unobserved publication scope",
			["--only", scenario, "--release-scope", "scope.json"],
		],
	])("refuses %s before opening the database", async (_name, args) => {
		const deps = fixture(report());
		expect(await main(["--release", ...args], deps)).toBe(2);
		expect(deps.createPrismaClient).not.toHaveBeenCalled();
		expect(deps.runVerification).not.toHaveBeenCalled();
	});

	it("refuses missing release seal authority before opening the database", async () => {
		vi.stubEnv("VERIFY_SEAL_KEY", "");
		const deps = fixture(report());
		expect(await main(["--release", "--only", scenario], deps)).toBe(2);
		expect(deps.createPrismaClient).not.toHaveBeenCalled();
	});

	it.each([
		"SKIP",
		"WARN",
	] as const)("fails a release when all required outcomes are %s", async (verdict) => {
		const deps = fixture(report([{ scenario, verdict, reason: "incomplete" }]));
		expect(await main(["--release", "--only", scenario], deps)).toBe(1);
		expect(deps.disconnect).toHaveBeenCalledOnce();
	});

	it("fails a release without any outcomes", async () => {
		const deps = fixture(report([]));
		expect(await main(["--release", "--only", scenario], deps)).toBe(1);
	});

	it("fails a release when the required scenario is absent despite a PASS", async () => {
		const deps = fixture(
			report([
				{ scenario: unrelated, verdict: "PASS", reason: "different output" },
			]),
		);
		expect(await main(["--release", "--only", scenario], deps)).toBe(1);
	});

	it("fails a release with duplicate required outcomes", async () => {
		const outcome = {
			scenario,
			verdict: "PASS",
			reason: "verified output",
		} as const;
		const deps = fixture(report([outcome, outcome]));
		expect(await main(["--release", "--only", scenario], deps)).toBe(1);
	});

	it("fails a release if a required PASS came from a prior run", async () => {
		const deps = fixture(
			report([
				{
					scenario,
					verdict: "PASS",
					reason: "cached",
					resumedFromRunId: "prior-run",
				},
			]),
		);
		expect(await main(["--release", "--only", scenario], deps)).toBe(1);
	});

	it("fails a release without a cleaned paid-resource intent for the PASS", async () => {
		const deps = fixture({ ...report(), resourceIntents: [] });
		expect(await main(["--release", "--only", scenario], deps)).toBe(1);
	});

	it("fails a release without HMAC outcome authority", async () => {
		const result = report();
		const deps = fixture({
			...result,
			evidence: { ...result.evidence, algorithm: "SHA256", keyId: null },
		});
		expect(await main(["--release", "--only", scenario], deps)).toBe(1);
	});

	it("fails a release without the required retained plan and report", async () => {
		const result = report();
		const deps = fixture({
			...result,
			evidence: {
				...result.evidence,
				manifest: { version: 1, scenarios: [] },
			},
		});
		expect(await main(["--release", "--only", scenario], deps)).toBe(1);
	});

	it("fails release acceptance for an unknown verifier build or migration drift", async () => {
		const result = report();
		for (const fingerprint of [
			{ ...result.fingerprint, commit: "unknown" },
			{ ...result.fingerprint, dbLatestMigration: "unknown" },
			{ ...result.fingerprint, dbLatestMigration: "20261103130000_older" },
		]) {
			const deps = fixture({ ...result, fingerprint });
			expect(await main(["--release", "--only", scenario], deps)).toBe(1);
		}
	});

	it("allows the exact verified release scope while another scenario was skipped", async () => {
		const result: RunReport = {
			...report(),
			releaseAcceptance: {
				status: "passed",
				requiredScenarios: [scenario],
				issues: [],
			},
		};
		const deps = fixture(result);
		expect(await main(["--release", "--only", scenario], deps)).toBe(0);
		expect(deps.runVerification).toHaveBeenCalledWith(
			expect.objectContaining({ only: [scenario], releaseMode: true }),
		);
	});

	it("fails a release even with PASS outcomes when the signed verdict is absent", async () => {
		const result = report();
		delete result.releaseAcceptance;
		const deps = fixture(result);
		expect(await main(["--release", "--only", scenario], deps)).toBe(1);
	});

	it("fails a release when the signed acceptance covers different scenarios", async () => {
		const result = report();
		result.releaseAcceptance = {
			status: "passed",
			requiredScenarios: [unrelated],
			issues: [],
		};
		const deps = fixture(result);
		expect(await main(["--release", "--only", scenario], deps)).toBe(1);
	});

	it("preserves normal completion for selective WARN and SKIP results", async () => {
		const deps = fixture(
			report([
				{ scenario, verdict: "WARN", reason: "partial output" },
				{ scenario: unrelated, verdict: "SKIP", reason: "not selected" },
			]),
		);
		expect(await main(["--only", scenario], deps)).toBe(0);
	});
});
