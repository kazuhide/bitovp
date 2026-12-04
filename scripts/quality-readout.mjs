import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

const exec = promisify(execFile);
const time = (value) =>
	typeof value === "string" ? Date.parse(value) : Number.NaN;
const elapsed = (start, end) =>
	Number.isFinite(start) && Number.isFinite(end) && end >= start
		? Math.round((end - start) / 1000)
		: null;

export function finalRunFor(pr, runs) {
	return runs
		.filter(
			(run) =>
				run.head_sha === pr.headRefOid &&
				run.head_branch === pr.headRefName &&
				run.head_repository?.full_name === pr.headRepository?.nameWithOwner &&
				time(run.created_at) >= time(pr.createdAt) &&
				time(run.updated_at) <= time(pr.mergedAt) &&
				(run.pull_requests.length === 0 ||
					run.pull_requests.some(({ number }) => number === pr.number)),
		)
		.sort((a, b) => time(b.created_at) - time(a.created_at) || b.id - a.id)[0];
}

export function validateQualityEvents(events) {
	const ids = new Set();
	const attempts = new Set();
	if (!Array.isArray(events))
		throw new Error("Expected an array of quality observations.");
	for (const event of events) {
		const key = `${event?.runId}/${event?.attempt}`;
		if (
			typeof event?.id !== "string" ||
			!/^[a-z0-9][a-z0-9-]{1,100}$/.test(event.id) ||
			ids.has(event.id) ||
			!Number.isFinite(time(event.at)) ||
			typeof event.reason !== "string" ||
			!event.reason.trim() ||
			typeof event.evidence !== "string" ||
			!event.evidence.startsWith("https://")
		)
			throw new Error(
				"Every quality observation needs a unique ID, date, reason, and HTTPS evidence URL.",
			);
		ids.add(event.id);
		switch (event.kind) {
			case "rerun":
				if (
					!Number.isSafeInteger(event.runId) ||
					event.runId < 1 ||
					!Number.isSafeInteger(event.attempt) ||
					event.attempt < 2 ||
					attempts.has(key)
				)
					throw new Error(
						"A rerun observation must name a unique GitHub run and attempt.",
					);
				attempts.add(key);
				break;
			case "ci-defect":
				if (!Number.isSafeInteger(event.pr) || event.pr < 1)
					throw new Error(
						"A CI defect observation requires a pull request number.",
					);
				break;
			case "escaped-regression":
				if (
					typeof event.release !== "string" ||
					!/^v\d+\.\d+\.\d+$/.test(event.release)
				)
					throw new Error(
						"A regression observation requires a published version.",
					);
				break;
			default:
				throw new Error("Unsupported quality observation.");
		}
	}
	return events;
}

function timing(samples, key) {
	const values = samples
		.map((sample) => sample[key])
		.filter(Number.isFinite)
		.sort((a, b) => a - b);
	const lower = values[Math.floor((values.length - 1) / 2)];
	const upper = values[Math.floor(values.length / 2)];
	return {
		samples: values.length,
		median: values.length ? (lower + upper) / 2 : null,
		p90: values[Math.ceil(values.length * 0.9) - 1] ?? null,
	};
}

function firstJobStart(jobs) {
	return Math.min(
		...jobs.map((job) => time(job.started_at)).filter(Number.isFinite),
	);
}

export function buildQualityReadout(rows, observations) {
	const samples = rows.map(
		({ pr, run, jobs, firstJobs = run?.run_attempt === 1 ? jobs : [] }) => {
			const started = firstJobStart(jobs);
			const finished = jobs.every((job) => job.status === "completed")
				? Math.max(...jobs.map((job) => time(job.completed_at)))
				: Number.NaN;
			const reruns = run ? run.run_attempt - 1 : 0;
			const rerunReasons = observations.filter(
				(event) =>
					event.kind === "rerun" &&
					event.runId === run?.id &&
					event.attempt <= run.run_attempt,
			);
			return {
				pr: pr.number,
				head: pr.headRefOid,
				runId: run?.id ?? null,
				conclusion: run?.conclusion ?? null,
				mergeSeconds: elapsed(time(pr.createdAt), time(pr.mergedAt)),
				queueSeconds: elapsed(time(run?.created_at), firstJobStart(firstJobs)),
				feedbackSeconds: elapsed(time(run?.created_at), finished),
				attemptExecutionSeconds: elapsed(started, finished),
				reruns,
				rerunReasons,
				rerunsWithUnknownReason: reruns - rerunReasons.length,
			};
		},
	);
	return {
		summary: {
			prs: samples.length,
			withoutCiSample: samples.filter(
				(sample) => sample.feedbackSeconds === null,
			).length,
			mergeSeconds: timing(samples, "mergeSeconds"),
			queueSeconds: timing(samples, "queueSeconds"),
			feedbackSeconds: timing(samples, "feedbackSeconds"),
			attemptExecutionSeconds: timing(samples, "attemptExecutionSeconds"),
			reruns: samples.reduce((sum, sample) => sum + sample.reruns, 0),
			rerunsWithUnknownReason: samples.reduce(
				(sum, sample) => sum + sample.rerunsWithUnknownReason,
				0,
			),
			recordedCiDefects: observations.filter(
				(event) => event.kind === "ci-defect",
			).length,
			recordedEscapedRegressions: observations.filter(
				(event) => event.kind === "escaped-regression",
			).length,
		},
		samples,
		observations,
	};
}

async function readGithub(args) {
	const { stdout } = await exec("gh", args, {
		timeout: 30_000,
		maxBuffer: 12 * 1024 * 1024,
	});
	return JSON.parse(stdout);
}
function readJobs(repo, run, attempt) {
	return readGithub([
		"api",
		"--paginate",
		"--slurp",
		`repos/${repo}/actions/runs/${run}/attempts/${attempt}/jobs?per_page=100`,
	]).then((pages) => pages.flatMap((page) => page.jobs));
}

async function main(args) {
	const { values } = parseArgs({
		args,
		options: {
			repo: { type: "string", default: "kazuhide/bitovp" },
			limit: { type: "string", default: "12" },
			events: { type: "string" },
		},
	});
	const { repo, events } = values;
	const limit = Number(values.limit);
	if (
		!Number.isSafeInteger(limit) ||
		limit < 1 ||
		limit > 30 ||
		!/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(repo)
	)
		throw new Error("Use --repo owner/repo and --limit from 1 to 30.");
	const [prs, page, observations] = await Promise.all([
		readGithub([
			"pr",
			"list",
			"--repo",
			repo,
			"--state",
			"merged",
			"--base",
			"main",
			"--limit",
			String(limit),
			"--json",
			"number,createdAt,mergedAt,headRefOid,headRefName,headRepository",
		]),
		readGithub([
			"api",
			`repos/${repo}/actions/workflows/ci.yml/runs?event=pull_request&per_page=100`,
		]),
		events || repo === "kazuhide/bitovp"
			? readFile(
					events ??
						new URL(
							"../docs/verification/quality-observations.json",
							import.meta.url,
						),
					"utf8",
				).then((body) => validateQualityEvents(JSON.parse(body)))
			: Promise.resolve([]),
	]);
	const rows = [];
	for (let index = 0; index < prs.length; index += 4) {
		rows.push(
			...(await Promise.all(
				prs.slice(index, index + 4).map(async (pr) => {
					const run = finalRunFor(pr, page.workflow_runs);
					if (!run) return { pr, run: null, jobs: [] };
					const [jobs, firstJobs] = await Promise.all([
						readJobs(repo, run.id, run.run_attempt),
						run.run_attempt > 1 ? readJobs(repo, run.id, 1) : undefined,
					]);
					return { pr, run, jobs, firstJobs };
				}),
			)),
		);
	}
	console.log(
		JSON.stringify(
			{
				repository: repo,
				workflow: "ci.yml",
				observationLedger:
					events || repo === "kazuhide/bitovp" ? "available" : "unavailable",
				...buildQualityReadout(rows, observations),
			},
			null,
			2,
		),
	);
}

if (
	process.argv[1] &&
	resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	try {
		await main(process.argv.slice(2));
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
