import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	compatibleWorkOrderDestinations,
	estimateWorkOrderScenarios,
	workOrderBaseMilliMinutes,
	workOrderBitrateMultiplierPercent,
	workOrderPolicyProblems,
	workOrderAccessAllowed,
} from "../../../packages/core/src/work-order/index";

type Case = {
	publicRead: boolean;
	regions: string[];
	allowed: string[];
	assets: { durationMs: number | null; flagged: boolean }[];
	ms: number;
	weight: number;
	codecPct: number;
	kbps: number;
	passPct: number;
	equalProcessing: boolean;
	sameStorageKind: boolean;
	distinctBucket: boolean;
};

const fixtures: Case[] = [
	0, 1, 99_999, 100_000, 100_001, 200_000, 200_001, 500_000, 500_001,
	1_000_000, 1_000_001, 2_000_000, 2_000_001,
].flatMap((kbps, index) =>
	[1, 9_999, 10_000, 10_001, 60_000, 96_702].map((ms, durationIndex) => ({
		publicRead: Boolean(index & 1),
		regions: [index % 2 ? "OTHER" : "AWS_AP_NORTHEAST_1", durationIndex % 2 ? "AUTO" : "AWS_AP_NORTHEAST_1"],
		allowed: durationIndex % 3 ? ["AWS_AP_NORTHEAST_1", "AUTO"] : [],
		assets: [
			{ durationMs: ms, flagged: Boolean(index & 2) },
			{ durationMs: durationIndex % 2 ? null : 101_000, flagged: Boolean(index & 4) },
		],
		ms,
		weight: durationIndex % 2 ? 4_650 : 1000,
		codecPct: index % 2 ? 100 : 200,
		kbps,
		passPct: [100, 125, 200][durationIndex % 3] as number,
		equalProcessing: Boolean(index & 1),
		sameStorageKind: Boolean(durationIndex & 1),
		distinctBucket: Boolean(index & 2),
	})),
);

test("Lean and TypeScript agree on work order policy, quantity, and bundle boundaries", () => {
	const exe = fileURLToPath(new URL("./.lake/build/bin/bitovp-work-order-oracle", import.meta.url));
	const measured = JSON.parse(execFileSync(exe, { input: JSON.stringify(fixtures), encoding: "utf8" }));
	const expected = fixtures.map((fixture) => {
		const bitratePct = workOrderBitrateMultiplierPercent(fixture.kbps / 1000);
		const scenarios = estimateWorkOrderScenarios(
			fixture.assets.map(({ durationMs, flagged }) => ({
				durationMs: durationMs ?? undefined,
				aisa: flagged,
			})),
			{ aisaBilling: "CONTRACT", monthlyRepeats: 1, paygAisaAllowanceMinutes: 0 },
		);
		return {
			aclChecks: [false,true].flatMap((capable)=>[false,true].flatMap((privateAcl)=>
				[false,true].map((strict)=>workOrderAccessAllowed(capable,privateAcl,strict)))),
			problems: workOrderPolicyProblems(fixture, new Set(fixture.allowed)),
			allMs: scenarios.all.inputMinutes === null ? null : Math.round(scenarios.all.inputMinutes * 60_000),
			flaggedMs: scenarios.flagged.inputMinutes === null ? null : Math.round(scenarios.flagged.inputMinutes * 60_000),
			bitratePct,
			baseMilliMinutes: bitratePct === null
				? null
				: workOrderBaseMilliMinutes(fixture.ms, fixture.weight, fixture.codecPct, bitratePct, fixture.passPct),
			coalesce: compatibleWorkOrderDestinations(fixture.equalProcessing, fixture.sameStorageKind, fixture.distinctBucket),
		};
	});
	assert.equal(expected.length, 78);
	assert.deepEqual(measured, expected);
});
