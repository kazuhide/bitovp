import { describe, expect, it, vi } from "vitest";
import {
	checkReleaseCandidate,
	normalizeReleaseRuntime,
	observeReleaseAfterSeal,
	observeReleaseDraft,
	verifyAfterSeal,
} from "./release-publication";
import {
	digestReleaseScope,
	normalizeReleaseScope,
	requireScopedRuntime,
	verifyReleaseOrganization,
} from "./release-runtime";

const revision = "a".repeat(40);
const other = "b".repeat(40);
const scenario = "fixed-bitrate-hls-on-aws-role";
const tag = "v1.4.2";
const organizationId = "00000000-0000-4000-8000-000000000001";
const otherOrg = "00000000-0000-4000-8000-000000000002";
const image = (value: string) => `sha256:${value.repeat(64)}`;
const at = (seconds: number) =>
	new Date(Date.UTC(2026, 11, 5, 1, 0, seconds)).toISOString();
const runtime = (seconds: number) => ({
	version: 1,
	origin: "http://127.0.0.1:3380",
	organizationId,
	beganAt: at(seconds - 1),
	observedAt: at(seconds),
	web: { revision, image: image("c") },
	worker: { revision, image: image("d") },
	flags: { vodClipping: false },
});
const scope = normalizeReleaseScope({
	repository: "kazuhide/bitovp",
	tag,
	revision,
	origin: runtime(0).origin,
	organizationId,
	runtimeKind: "compose",
	webDigest: image("c"),
	workerDigest: image("d"),
	flags: { vodClipping: false },
	requiredScenarios: [scenario],
	assets: [
		{ name: "bitovp-v1.4.2.tar.gz", digest: image("e") },
		{ name: "SHA256SUMS", digest: image("f") },
	],
});
function sealedReport(approved = scope) {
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
		releaseScopeSha256: digestReleaseScope(approved),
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
const assess = (
	approved = scope,
	report: Parameters<typeof checkReleaseCandidate>[1] = sealedReport(),
	later: unknown = runtime(23),
) => checkReleaseCandidate(approved, report, later, new Date(at(24)), at(21));

describe("bind external workflow acceptance to the observed and approved release", () => {
	it("keeps only the portable recorded observation fields", () => {
		expect(
			normalizeReleaseRuntime({ ...runtime(5), checks: { health: true } }),
		).toEqual(runtime(5));
	});
	it("accepts matching observations that bracket the durable sealed result", () => {
		expect(() => assess()).not.toThrow();
	});
	it("starts the smoke only after reading the committed seal and authenticates the exact later receipt", async () => {
		let commitSeal: () => void = () => {
			throw new Error("missing commit");
		};
		const committed = new Promise<void>((resolve) => {
			commitSeal = resolve;
		});
		const run = {
			runId: "sealed-provider-run",
			reportSha256: "d".repeat(64),
			sealedAt: at(21),
			report: sealedReport(),
			key: "test-release-seal-key",
		};
		const probe = vi.fn(async () => runtime(23));
		const atGate = () => new Date(at(24));
		const pending = observeReleaseAfterSeal(
			scope,
			async () => {
				await committed;
				return run;
			},
			probe,
			atGate,
		);
		await Promise.resolve();
		expect(probe).not.toHaveBeenCalled();
		commitSeal();
		const proof = await pending;
		expect(probe).toHaveBeenCalledOnce();
		expect(verifyAfterSeal(run, proof)).toEqual(runtime(23));
		expect(() => verifyAfterSeal(run, runtime(23))).toThrow();
		expect(() =>
			verifyAfterSeal({ ...run, runId: "another-run" }, proof),
		).toThrow();
		expect(() =>
			verifyAfterSeal({ ...run, reportSha256: "e".repeat(64) }, proof),
		).toThrow();
		expect(() =>
			verifyAfterSeal(run, { ...proof, runtime: runtime(24) }),
		).toThrow();
		await expect(
			observeReleaseAfterSeal(
				scope,
				async () => {
					throw new Error("seal not committed");
				},
				probe,
				atGate,
			),
		).rejects.toThrow("seal not committed");
		expect(probe).toHaveBeenCalledOnce();
	});
	it.each([
		["revision", { web: { revision: other, image: image("c") } }],
		["image", { worker: { revision, image: image("e") } }],
		["flag", { flags: { vodClipping: true } }],
		["organization", { organizationId: otherOrg }],
		["origin", { origin: "https://another-installation.example" }],
		["observation began before durable seal", { beganAt: at(20) }],
	])("blocks mismatched %s", (_name, patch) => {
		expect(() =>
			assess(scope, sealedReport(), { ...runtime(23), ...patch }),
		).toThrow();
	});
	it("blocks a release when the sealed scope changes to a different tag, assets, or scenario", () => {
		expect(() => assess({ ...scope, tag: "v1.4.3" })).toThrow(/sealed/);
		expect(() =>
			assess({
				...scope,
				assets: scope.assets.map((asset) => ({ ...asset, digest: image("0") })),
			}),
		).toThrow(/sealed/);
		expect(() =>
			assess({ ...scope, requiredScenarios: [scenario, "another"] }),
		).toThrow(/sealed/);
	});
	it("blocks a skipped scenario and a report with no installed identity", () => {
		const report = sealedReport();
		expect(() =>
			assess(scope, { ...report, outcomes: [{ scenario, verdict: "SKIP" }] }),
		).toThrow();
		expect(() =>
			checkReleaseCandidate(
				scope,
				{ ...report, releaseRuntime: undefined },
				runtime(23),
				new Date(at(24)),
				at(21),
			),
		).toThrow();
	});
	it("requires the same site root and the actual verifier API organization's settings", async () => {
		expect(() =>
			requireScopedRuntime(
				normalizeReleaseRuntime(runtime(5)),
				scope,
				`${scope.origin}/other`,
				new Date(at(6)),
			),
		).toThrow();
		const response = (org: string, flags: unknown) =>
			vi.fn(async () =>
				Response.json(flags, { headers: { "x-bitovp-organization-id": org } }),
			);
		const correct = response(organizationId, { ...scope.flags, another: true });
		await expect(
			verifyReleaseOrganization(
				scope,
				{ authorization: "Bearer fixture" },
				correct,
			),
		).resolves.toBeUndefined();
		expect(correct).toHaveBeenCalledWith(
			`${scope.origin}/api/settings/features`,
			expect.objectContaining({
				headers: { authorization: "Bearer fixture" },
				redirect: "error",
			}),
		);
		await expect(
			verifyReleaseOrganization(scope, {}, response(otherOrg, scope.flags)),
		).rejects.toThrow(/organization/);
		await expect(
			verifyReleaseOrganization(
				scope,
				{},
				response(organizationId, { vodClipping: true }),
			),
		).rejects.toThrow(/settings/);
	});
	it("binds both native package payload digests to the sealed scope", () => {
		const native = (seconds: number) => ({
			...runtime(seconds),
			kind: "systemd",
			web: { revision, payloadDigest: image("c") },
			worker: { revision, payloadDigest: image("d") },
		});
		const expected = { ...scope, runtimeKind: "systemd" as const };
		const report = { ...sealedReport(expected), releaseRuntime: native(5) };
		expect(() => assess(expected, report, native(23))).not.toThrow();
		expect(() => assess(expected, report, runtime(23))).toThrow();
		expect(() =>
			assess(expected, report, {
				...native(23),
				worker: { revision, payloadDigest: image("e") },
			}),
		).toThrow();
	});
	it("refuses an incomplete or expired observation", () => {
		const report = {
			...sealedReport(),
			releaseRuntime: { ...runtime(15), flags: {} },
		};
		expect(() => assess(scope, report)).toThrow();
		const expired = new Date(Date.parse(at(23)) + 16 * 60 * 1_000);
		expect(() =>
			checkReleaseCandidate(
				scope,
				sealedReport(),
				runtime(23),
				expired,
				at(21),
			),
		).toThrow();
	});
});

describe("read-only draft release gate", () => {
	const assets = scope.assets.map((asset) => ({ ...asset, state: "uploaded" }));
	const readyDraft = {
		id: 123,
		draft: true,
		target_commitish: revision,
		tag_name: tag,
		assets,
	};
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
	const checks = [{ check_runs: [check] }];
	const tagRule = {
		target: "tag",
		enforcement: "active",
		bypass_actors: [],
		conditions: { ref_name: { include: ["refs/tags/v*"], exclude: [] } },
		rules: [{ type: "update" }, { type: "deletion" }],
	};
	type Overrides = {
		draft?: typeof readyDraft;
		runs?: typeof checks;
		tagCommit?: string;
		rules?: unknown;
		classic?: unknown;
		statuses?: unknown;
		policy?: unknown;
	};
	const publication = ({
		draft = readyDraft,
		runs = checks,
		tagCommit = revision,
		rules = readyRules,
		classic = null,
		statuses = [{ sha: revision, statuses: [] }],
		policy = tagRule,
	}: Overrides = {}) =>
		vi.fn(async (args: string[]) => {
			const endpoint = args.find((arg) => arg.startsWith("repos/"));
			if (endpoint?.endsWith("/check-runs?per_page=100&filter=latest"))
				return runs;
			if (endpoint?.endsWith("/status?per_page=100")) return statuses;
			if (endpoint?.includes("/rules/branches/")) return rules;
			if (endpoint?.endsWith("/protection/required_status_checks"))
				return classic;
			if (endpoint?.includes("/rulesets?"))
				return [[{ id: 42, target: "tag", enforcement: "active" }]];
			if (endpoint?.includes("/rulesets/42?")) return policy;
			if (endpoint?.includes("/compare/"))
				return { status: "identical", merge_base_commit: { sha: revision } };
			if (
				endpoint?.endsWith(`/commits/${encodeURIComponent(`refs/tags/${tag}`)}`)
			)
				return { sha: tagCommit };
			if (endpoint?.includes("/releases?")) return [[draft]];
			if (endpoint?.endsWith("/releases/123")) return draft;
			throw new Error("unexpected publication call");
		});

	it("observes the protected draft by ID and uses only GET arguments", async () => {
		const call = publication();
		const fresh = vi.fn();
		await expect(observeReleaseDraft(scope, call, fresh)).resolves.toBe(123);
		expect(fresh).toHaveBeenCalledOnce();
		expect(call).toHaveBeenCalledWith([
			"api",
			"repos/kazuhide/bitovp/releases/123",
		]);
		expect(call.mock.calls.flat().flat()).not.toEqual(
			expect.arrayContaining(["PATCH"]),
		);
	});
	it.each([
		{ draft: { ...readyDraft, target_commitish: "main" } },
		{ draft: { ...readyDraft, draft: false } },
		{ draft: { ...readyDraft, assets: [] } },
		{ tagCommit: other },
		{ runs: [{ check_runs: [] }] },
		{ runs: [{ check_runs: [{ ...check, conclusion: "failure" }] }] },
		{ rules: [] },
		{ classic: { contexts: ["missing-required"] } },
		{
			statuses: [
				{ sha: revision, statuses: [{ context: "quality", state: "failure" }] },
			],
		},
		{
			policy: { ...tagRule, bypass_actors: [{ actor_type: "RepositoryRole" }] },
		},
		{ policy: { ...tagRule, rules: [{ type: "deletion" }] } },
	])("refuses the draft if any publication prerequisite fails", async (patch) => {
		const call = publication(patch);
		await expect(
			observeReleaseDraft(scope, call, () => undefined),
		).rejects.toThrow();
		expect(call.mock.calls.some(([args]) => args.includes("PATCH"))).toBe(
			false,
		);
	});
	it("checks freshness again when the GitHub checks have finished", async () => {
		const call = publication();
		await expect(
			observeReleaseDraft(scope, call, () => {
				throw new Error("observation expired");
			}),
		).rejects.toThrow("expired");
		expect(call.mock.calls.some(([args]) => args.includes("PATCH"))).toBe(
			false,
		);
	});
});
