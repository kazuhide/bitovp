import assert from "node:assert/strict";
import test from "node:test";
import { selectPreviousCorpus } from "./history.js";

const repository = "owner/BitOVP";
const currentRun = { id: 70, number: 20 };
const creation = { id: 70, run_number: 20, created_at: "2026-12-03T03:00:00Z" };
const run = (id: number, created_at: string, overrides = {}) => ({
	id,
	run_number: id - 50,
	created_at,
	updated_at: created_at,
	conclusion: "success",
	event: "schedule",
	head_branch: "main",
	head_repository: { full_name: repository },
	run_attempt: 2,
	...overrides,
});
const artifact = (id: number, overrides = {}) => ({
	name: `wizard-fuzz-${id}-2`,
	expired: false,
	size_in_bytes: 64_000,
	created_at: "2026-12-02T20:00:00Z",
	...overrides,
});

function history(
	scheduled: unknown[],
	dispatched: unknown[],
	listings: Record<number, unknown[]>,
) {
	const artifactsRead: number[] = [];
	const request = async (path: string) => {
		const url = new URL(path, "https://api.github.com");
		if (url.pathname.endsWith("/runs/70")) return creation;
		if (url.pathname.endsWith("/wizard-fuzz.yml/runs")) {
			assert.equal(url.searchParams.get("branch"), "main");
			assert.equal(url.searchParams.get("status"), "success");
			assert.equal(url.searchParams.get("created"), "<=2026-12-03T03:00:00Z");
			return {
				workflow_runs:
					url.searchParams.get("event") === "schedule" ? scheduled : dispatched,
			};
		}
		const id = Number(/\/runs\/(\d+)\/artifacts$/.exec(url.pathname)?.[1]);
		artifactsRead.push(id);
		return { artifacts: listings[id] ?? [] };
	};
	return {
		artifactsRead,
		select: () => selectPreviousCorpus(request, repository, currentRun),
	};
}

test("selects only a prior successful main campaign with a bounded, current-attempt artifact", async () => {
	const caseData = history(
		[
			run(71, "2026-12-03T04:00:00Z"),
			run(70, "2026-12-03T03:00:00Z"),
			run(69, "2026-12-03T02:00:00Z", {
				head_repository: { full_name: "fork/BitOVP" },
			}),
			run(68, "2026-12-03T01:00:00Z", { head_branch: "experiment" }),
			run(67, "2026-12-03T00:00:00Z", { event: "pull_request" }),
			run(66, "2026-12-02T23:00:00Z", { conclusion: "failure" }),
			run(65, "2026-12-02T22:00:00Z"),
			run(64, "2026-12-02T21:00:00Z"),
		],
		[run(63, "2026-12-02T22:30:00Z", { event: "workflow_dispatch" })],
		{
			71: [artifact(71)],
			63: [artifact(63, { expired: true })],
			65: [
				artifact(65, { name: "wizard-fuzz-65-1" }),
				artifact(65, { size_in_bytes: 50_000_000 }),
			],
			64: [artifact(64)],
		},
	);
	assert.deepEqual(await caseData.select(), {
		runId: 64,
		name: "wizard-fuzz-64-2",
	});
	assert.deepEqual(caseData.artifactsRead, [63, 65, 64]);
});

test("starts without importing a corpus when no retained eligible artifact exists", async () => {
	const data = history([run(59, "2026-11-29T22:00:00Z")], [], {});
	assert.equal(await data.select(), undefined);
	assert.deepEqual(data.artifactsRead, [59]);
});

test("excludes a late successful retry and an artifact published after the current run began", async () => {
	const data = history(
		[
			run(69, "2026-12-03T02:10:00Z", {
				updated_at: "2026-12-03T03:15:00Z",
			}),
			run(68, "2026-12-03T02:00:00Z", {
				updated_at: "2026-12-03T02:59:00Z",
			}),
			run(67, "2026-12-03T01:30:00Z", {
				updated_at: "2026-12-03T02:49:00Z",
			}),
		],
		[],
		{
			69: [artifact(69, { created_at: "2026-12-03T02:59:00Z" })],
			68: [artifact(68, { created_at: "2026-12-03T03:02:00Z" })],
			67: [artifact(67, { created_at: "2026-12-03T02:48:00Z" })],
		},
	);
	assert.deepEqual(await data.select(), {
		runId: 67,
		name: "wizard-fuzz-67-2",
	});
	assert.deepEqual(data.artifactsRead, [68, 67]);
});

test("fails on a malformed run listing instead of reporting an empty history", async () => {
	await assert.rejects(
		selectPreviousCorpus(
			async (path) =>
				path.endsWith("/runs/70") ? creation : { workflow_runs: null },
			repository,
			currentRun,
		),
		/run listing/,
	);
});

test("refuses a current run identity that differs from the workflow environment", async () => {
	const requested: string[] = [];
	await assert.rejects(
		selectPreviousCorpus(
			async (path) => {
				requested.push(path);
				return { ...creation, run_number: creation.run_number + 1 };
			},
			repository,
			currentRun,
		),
		/current wizard fuzz run identity/,
	);
	assert.deepEqual(requested, ["/repos/owner/BitOVP/actions/runs/70"]);
});
