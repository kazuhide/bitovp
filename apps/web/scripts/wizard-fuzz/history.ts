import { appendFileSync } from "node:fs";
import { z } from "zod";

const events = ["schedule", "workflow_dispatch"] as const;
const recentRuns = 8;
const maxArchiveBytes = 16 * 1024 * 1024;
const runIdentity = z.object({
	id: z.int().positive(),
	run_number: z.int().positive(),
	created_at: z.iso.datetime(),
});
const runListing = z.object({
	workflow_runs: z.array(
		runIdentity.extend({
			run_attempt: z.int().positive(),
			event: z.string(),
			conclusion: z.string().nullable(),
			head_branch: z.string().nullable(),
			head_repository: z.object({ full_name: z.string() }).nullable(),
			updated_at: z.iso.datetime(),
		}),
	),
});
const artifactListing = z.object({
	artifacts: z.array(
		z.object({
			name: z.string(),
			expired: z.boolean(),
			size_in_bytes: z.int().nonnegative(),
			created_at: z.iso.datetime(),
		}),
	),
});

export async function selectPreviousCorpus(
	request: (path: string) => Promise<unknown>,
	repository: string,
	current: { id: number; number: number },
) {
	const actions = `/repos/${repository}/actions`;
	const startingRun = runIdentity.safeParse(
		await request(`${actions}/runs/${current.id}`),
	);
	if (
		!startingRun.success ||
		startingRun.data.id !== current.id ||
		startingRun.data.run_number !== current.number
	)
		throw new Error("Invalid current wizard fuzz run identity");
	const cutoff = startingRun.data.created_at;
	const cutoffTime = Date.parse(cutoff);
	const results = await Promise.all(
		events.map(async (event) => {
			const query = new URLSearchParams({
				status: "success",
				branch: "main",
				event,
				created: `<=${cutoff}`,
				per_page: String(recentRuns),
			});
			const parsed = runListing.safeParse(
				await request(`${actions}/workflows/wizard-fuzz.yml/runs?${query}`),
			);
			if (!parsed.success) throw new Error("Invalid wizard fuzz run listing");
			return parsed.data.workflow_runs.filter(
				(run) =>
					run.id !== current.id &&
					run.run_number < current.number &&
					Date.parse(run.created_at) <= cutoffTime &&
					Date.parse(run.updated_at) < cutoffTime &&
					run.event === event &&
					run.conclusion === "success" &&
					run.head_branch === "main" &&
					run.head_repository?.full_name === repository,
			);
		}),
	);
	const candidates = results
		.flat()
		.sort((a, b) => b.created_at.localeCompare(a.created_at));
	for (const run of candidates.slice(0, recentRuns)) {
		const name = `wizard-fuzz-${run.id}-${run.run_attempt}`;
		const query = new URLSearchParams({ name, per_page: "10" });
		const parsed = artifactListing.safeParse(
			await request(`${actions}/runs/${run.id}/artifacts?${query}`),
		);
		if (!parsed.success)
			throw new Error("Invalid wizard fuzz artifact listing");
		const corpus = parsed.data.artifacts.find(
			(artifact) =>
				artifact.name === name &&
				!artifact.expired &&
				Date.parse(artifact.created_at) < cutoffTime &&
				artifact.size_in_bytes > 0 &&
				artifact.size_in_bytes <= maxArchiveBytes,
		);
		if (corpus) return { runId: run.id, name };
	}
	return undefined;
}

async function main() {
	const repository = process.env.GITHUB_REPOSITORY ?? "";
	const currentRun = Number(process.env.GITHUB_RUN_ID);
	const currentNumber = Number(process.env.GITHUB_RUN_NUMBER);
	const event = process.env.GITHUB_EVENT_NAME;
	const token = process.env.GH_TOKEN;
	const output = process.env.GITHUB_OUTPUT;
	if (
		process.env.GITHUB_REF !== "refs/heads/main" ||
		(event !== "schedule" && event !== "workflow_dispatch") ||
		!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) ||
		!Number.isSafeInteger(currentRun) ||
		currentRun <= 0 ||
		!Number.isSafeInteger(currentNumber) ||
		currentNumber <= 0 ||
		!token ||
		!output
	)
		throw new Error(
			"Previous corpus selection requires a main-branch discovery job",
		);

	const selected = await selectPreviousCorpus(
		async (path) => {
			const response = await fetch(`https://api.github.com${path}`, {
				headers: {
					accept: "application/vnd.github+json",
					authorization: `Bearer ${token}`,
				},
				redirect: "error",
				signal: AbortSignal.timeout(8_000),
			});
			if (!response.ok)
				throw new Error(
					`Could not read wizard fuzz history (HTTP ${response.status})`,
				);
			return response.json();
		},
		repository,
		{ id: currentRun, number: currentNumber },
	);
	if (selected) {
		appendFileSync(output, `run-id=${selected.runId}\nname=${selected.name}\n`);
		console.log(
			`Reusing wizard corpus from the successful main run ${selected.runId}`,
		);
	} else
		console.log("No retained main corpus found. Starting from built-in seeds.");
}

if (require.main === module) {
	main().catch((error: unknown) => {
		console.error(
			error instanceof Error ? error.message : "Could not select prior corpus",
		);
		process.exitCode = 1;
	});
}
