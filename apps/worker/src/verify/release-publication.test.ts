import { describe, expect, it, vi } from "vitest";
import {
	checkReleaseCandidate,
	normalizeReleaseRuntime,
	promoteRelease,
} from "./release-publication";

const revision = "a".repeat(40);
const other = "b".repeat(40);
const scenario = "fixed-bitrate-hls-on-aws-role";
const tag = "v1.4.2";
const image = (value: string) => `sha256:${value.repeat(64)}`;
const at = (seconds: number) =>
	new Date(Date.UTC(2026, 11, 5, 1, 0, seconds)).toISOString();
const runtime = (seconds: number) => ({
	version: 1,
	origin: "http://127.0.0.1:3380",
	observedAt: at(seconds),
	web: { revision, image: image("c") },
	worker: { revision, image: image("d") },
	flags: { vodClipping: false },
});
const scope = {
	repository: "kazuhide/bitovp",
	tag,
	revision,
	origin: runtime(0).origin,
	flags: { vodClipping: false },
	requiredScenarios: [scenario],
};
function sealedReport() {
	return {
		startedAt: at(10),
		finishedAt: at(20),
		fingerprint: {
			commit: revision,
			checkoutLatestMigration: "20261204130000_vod_standalone_analysis",
			dbLatestMigration: "20261204130000_vod_standalone_analysis",
			drift: false,
		},
		releaseRuntime: runtime(5),
		releaseAcceptance: {
			status: "passed" as const,
			requiredScenarios: [scenario],
			issues: [],
		},
		outcomes: [{ scenario, verdict: "PASS" }],
		resourceIntents: [
			{
				scenario,
				state: "TERMINAL",
				cleanupState: "CLEANED",
				localId: "job",
				providerIds: ["provider-job"],
			},
		],
		evidence: {
			algorithm: "HMAC_SHA256",
			keyId: "operator",
			manifest: { scenarios: [{ scenario }] },
		},
	};
}

describe("bind external workflow acceptance to the observed release candidate", () => {
	it("keeps only the portable observation fields", () => {
		expect(
			normalizeReleaseRuntime({ ...runtime(5), checks: { health: true } }),
		).toEqual(runtime(5));
	});
	it("accepts the matching scope, fresh sealed run, and subsequent runtime", () => {
		expect(() =>
			checkReleaseCandidate(
				scope,
				sealedReport(),
				runtime(21),
				new Date(at(22)),
			),
		).not.toThrow();
	});
	it.each([
		["revision", { web: { revision: other, image: image("c") } }],
		["image", { worker: { revision, image: image("e") } }],
		["flag", { flags: { vodClipping: true } }],
		["origin", { origin: "https://another-installation.example" }],
		["preceding observation", { observedAt: at(19) }],
	])("blocks a changed or stale post-run %s", (_name, patch) => {
		expect(() =>
			checkReleaseCandidate(
				scope,
				sealedReport(),
				{ ...runtime(21), ...patch },
				new Date(at(22)),
			),
		).toThrow();
	});
	it("blocks a run with no runtime observation, wrong scope, or a skipped scenario", () => {
		const noRuntime = { ...sealedReport(), releaseRuntime: undefined };
		expect(() =>
			checkReleaseCandidate(scope, noRuntime, runtime(21), new Date(at(22))),
		).toThrow();
		expect(() =>
			checkReleaseCandidate(
				{ ...scope, requiredScenarios: [scenario, "another"] },
				sealedReport(),
				runtime(21),
				new Date(at(22)),
			),
		).toThrow();
		const skipped = {
			...sealedReport(),
			outcomes: [{ scenario, verdict: "SKIP" }],
		};
		expect(() =>
			checkReleaseCandidate(scope, skipped, runtime(21), new Date(at(22))),
		).toThrow();
	});
	it("binds a native release to both packaged payload digests", () => {
		const native = (seconds: number) => ({
			...runtime(seconds),
			kind: "systemd",
			web: { revision, payloadDigest: image("c") },
			worker: { revision, payloadDigest: image("d") },
		});
		const report = { ...sealedReport(), releaseRuntime: native(5) };
		const afterward = native(21);
		expect(() =>
			checkReleaseCandidate(scope, report, afterward, new Date(at(22))),
		).not.toThrow();
		expect(() =>
			checkReleaseCandidate(scope, report, runtime(21), new Date(at(22))),
		).toThrow();
		afterward.worker.payloadDigest = image("e");
		expect(() =>
			checkReleaseCandidate(scope, report, afterward, new Date(at(22))),
		).toThrow();
	});
	it("blocks an incomplete or old pre-run observation", () => {
		const wrong = {
			...sealedReport(),
			releaseRuntime: { ...runtime(15), flags: {} },
		};
		expect(() =>
			checkReleaseCandidate(scope, wrong, runtime(21), new Date(at(22))),
		).toThrow();
		const expired = new Date(Date.parse(at(21)) + 16 * 60 * 1_000);
		expect(() =>
			checkReleaseCandidate(scope, sealedReport(), runtime(21), expired),
		).toThrow();
	});
});

describe("draft release promotion", () => {
	const readyDraft = { isDraft: true, targetCommitish: revision, tagName: tag };
	const readyRules = [
		{
			type: "required_status_checks",
			parameters: {
				required_status_checks: [{ context: "quality", integration_id: 15368 }],
			},
		},
	];
	const check = {
		name: "quality",
		app: { id: 15368 },
		conclusion: "success",
		head_sha: revision,
		status: "completed",
	};
	const checks = [
		{
			check_runs: [check],
		},
	];

	const publication = ({
		draft = readyDraft,
		runs = checks,
		tagCommit = revision,
		rules = readyRules,
	} = {}) => {
		let promoted = false;
		return vi.fn(async (args: string[]) => {
			const endpoint = args.find((arg) => arg.startsWith("repos/"));
			if (
				endpoint?.includes("/commits/") &&
				endpoint.endsWith("/check-runs?per_page=100&filter=latest")
			)
				return runs;
			if (endpoint?.includes("/rules/branches/")) return rules;
			if (endpoint?.includes("/compare/"))
				return { status: "identical", merge_base_commit: { sha: revision } };
			if (endpoint?.includes("/git/matching-refs/"))
				return [{ ref: `refs/tags/${tag}` }];
			if (
				endpoint?.endsWith(`/commits/${encodeURIComponent(`refs/tags/${tag}`)}`)
			)
				return { sha: tagCommit };
			if (args[1] === "view")
				return promoted ? { ...draft, isDraft: false } : draft;
			if (args[1] === "edit") {
				promoted = true;
				return null;
			}
			throw new Error("unexpected publication call");
		});
	};

	it("promotes a draft with successful required checks for the exact revision", async () => {
		const call = publication();
		await promoteRelease(scope, call);
		expect(call).toHaveBeenCalledWith([
			"release",
			"edit",
			tag,
			"--repo",
			scope.repository,
			"--target",
			revision,
			"--draft=false",
		]);
	});
	it.each([
		{ draft: { ...readyDraft, targetCommitish: "main" } },
		{ draft: { ...readyDraft, isDraft: false } },
		{ tagCommit: other },
		{ runs: [{ check_runs: [] }] },
		{
			runs: [{ check_runs: [{ ...check, conclusion: "failure" }] }],
		},
		{ rules: [] },
	])("keeps the draft when required evidence fails", async (patch) => {
		const call = publication(patch);
		await expect(promoteRelease(scope, call)).rejects.toThrow();
		expect(call.mock.calls.some(([args]) => args[1] === "edit")).toBe(false);
	});
});
