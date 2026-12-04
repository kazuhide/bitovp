import assert from "node:assert/strict";
import test from "node:test";
import {
	buildQualityReadout,
	finalRunFor,
	validateQualityEvents,
} from "./quality-readout.mjs";

const time = (seconds) =>
	new Date(Date.UTC(2026, 11, 4, 1, 0, seconds)).toISOString();
const pr = {
	number: 245,
	createdAt: time(0),
	mergedAt: time(50),
	headRefOid: "a".repeat(40),
	headRefName: "current",
	headRepository: { nameWithOwner: "kazuhide/bitovp" },
};
const exact = {
	id: 871,
	head_sha: pr.headRefOid,
	head_branch: pr.headRefName,
	head_repository: { full_name: "kazuhide/bitovp" },
	pull_requests: [],
	created_at: time(3),
	updated_at: time(31),
	run_attempt: 2,
	conclusion: "success",
};
const completed = {
	started_at: time(12),
	completed_at: time(30),
	status: "completed",
	conclusion: "success",
};
const event = {
	id: "released-clip-blocked",
	at: time(41),
	kind: "escaped-regression",
	release: "v1.4.0",
	reason: "Accepted clipping did not produce a result.",
	evidence: "https://github.com/kazuhide/bitovp/pull/243",
};

test("uses the final current head before merge when Actions has no PR linkage", () => {
	assert.equal(
		finalRunFor(pr, [
			{ ...exact, id: 882, head_sha: "b".repeat(40) },
			{ ...exact, id: 883, head_repository: { full_name: "fork/bitovp" } },
			{ ...exact, id: 884, pull_requests: [{ number: 244 }] },
			{ ...exact, id: 885, updated_at: time(51) },
			exact,
		]),
		exact,
	);
});

test("includes successful checks, queue wait, merge delay and reruns for the same attempt", () => {
	const output = buildQualityReadout(
		[
			{
				pr,
				run: exact,
				jobs: [
					completed,
					{ ...completed, started_at: time(10), completed_at: time(25) },
				],
			},
		],
		[event],
	);
	assert.equal(output.samples[0].queueSeconds, null);
	assert.equal(output.samples[0].feedbackSeconds, 27);
	assert.equal(output.samples[0].attemptExecutionSeconds, 20);
	assert.equal(output.summary.mergeSeconds.median, 50);
	assert.equal(output.summary.feedbackSeconds.p90, 27);
	assert.equal(output.summary.reruns, 1);
	assert.equal(output.summary.rerunsWithUnknownReason, 1);
	assert.deepEqual(output.observations, [event]);
});

test("uses the first attempt's actual job start for queue, and retains a missing sample", () => {
	const output = buildQualityReadout(
		[
			{
				pr,
				run: exact,
				jobs: [completed],
				firstJobs: [{ ...completed, started_at: time(6) }],
			},
			{ pr: { ...pr, number: 244 }, run: null, jobs: [] },
		],
		[],
	);
	assert.equal(output.samples[0].queueSeconds, 3);
	assert.equal(output.samples[1].feedbackSeconds, null);
	assert.equal(output.summary.feedbackSeconds.samples, 1);
	assert.equal(output.summary.withoutCiSample, 1);
});

test("needs a human-confirmed event with source and one unique identity", () => {
	assert.deepEqual(validateQualityEvents([event]), [event]);
	assert.throws(() => validateQualityEvents([event, event]));
	assert.throws(() => validateQualityEvents([{ ...event, evidence: "" }]));
	assert.throws(() => validateQualityEvents([{ ...event, release: "next" }]));
	assert.throws(() =>
		validateQualityEvents([{ ...event, kind: "deliberate-fault" }]),
	);
});

test("counts only observed rerun reasons and keeps evidence for an incomplete check", () => {
	const rerun = {
		id: "suite-retry",
		at: time(18),
		kind: "rerun",
		runId: 871,
		attempt: 2,
		reason: "Runner interrupted",
		evidence: "https://github.com/kazuhide/bitovp/actions/runs/871/attempts/1",
	};
	const output = buildQualityReadout(
		[{ pr, run: exact, jobs: [{ ...completed, status: "in_progress" }] }],
		validateQualityEvents([rerun]),
	);
	assert.equal(output.summary.rerunsWithUnknownReason, 0);
	assert.equal(output.samples[0].feedbackSeconds, null);
	assert.equal(output.summary.withoutCiSample, 1);
});
