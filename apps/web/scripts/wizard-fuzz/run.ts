import {
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { captureCoverage, sourceCoverageFiles } from "./coverage";
import {
	digest,
	failureKey,
	type Input,
	MAX_CORPUS_PER_TARGET,
	MAX_INPUT_LENGTH,
	minimize,
	search,
	TARGETS,
	type Target,
} from "./search";

const caseName = /^[a-f0-9]{64}\.json$/u;
const maxArtifactBytes = 6 * MAX_INPUT_LENGTH + 4096;

function readInput(file: string): Input {
	const stat = statSync(file);
	if (!stat.isFile() || stat.size > maxArtifactBytes)
		throw new Error("Replay input must be a bounded regular file");
	const artifact = JSON.parse(readFileSync(file, "utf8"));
	const input = artifact?.input;
	if (
		artifact?.schemaVersion !== 1 ||
		!TARGETS.includes(input?.target as Target) ||
		typeof input?.raw !== "string" ||
		input.raw.length > MAX_INPUT_LENGTH
	)
		throw new Error("Unrecognized wizard fuzz artifact");
	return { target: input.target, raw: input.raw };
}

function readCorpus(directory: string): Input[] {
	const files = readdirSync(directory, { withFileTypes: true })
		.filter((file) => file.isFile() && caseName.test(file.name))
		.map((file) => file.name)
		.sort();
	if (!files.length || files.length > MAX_CORPUS_PER_TARGET * TARGETS.length)
		throw new Error("Invalid wizard fuzz corpus size");
	return files.map((name) => {
		const input = readInput(join(directory, name));
		if (`${digest(input)}.json` !== name)
			throw new Error("Corpus input digest mismatch");
		return input;
	});
}

function positiveOption(
	name: string,
	option: string | undefined,
	fallback: number,
	maximum: number,
) {
	if (option === undefined) return fallback;
	const value = Number(option);
	if (
		!/^\d+$/u.test(option) ||
		!Number.isSafeInteger(value) ||
		value < 1 ||
		value > maximum
	)
		throw new Error(`--${name} requires an integer from 1 to ${maximum}`);
	return value;
}

function writeJson(file: string, value: unknown) {
	writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, {
		flag: "wx",
		mode: 0o600,
	});
}

async function main() {
	const { values } = parseArgs({
		options: {
			seed: { type: "string" },
			runs: { type: "string" },
			"duration-ms": { type: "string" },
			output: { type: "string" },
			corpus: { type: "string" },
			replay: { type: "string" },
		},
	});
	if (values.replay !== undefined) {
		if (Object.keys(values).length !== 1)
			throw new Error("--replay must be used by itself");
		const { verifyInput } = await import("./targets.js");
		const input = readInput(values.replay);
		const failure = failureKey(input, verifyInput);
		if (failure)
			throw new Error(
				`Replay ${input.target} ${digest(input)} failed: ${failure}`,
			);
		console.log(`Replay ${input.target} ${digest(input)} passed`);
		return;
	}
	if (!values.output)
		throw new Error("--output requires a new evidence directory");
	const seed = positiveOption("seed", values.seed, 20_261_203, 0xffffffff);
	const runs = positiveOption("runs", values.runs, 2048, 8192);
	const durationMs = positiveOption(
		"duration-ms",
		values["duration-ms"],
		45_000,
		120_000,
	);
	const initialCorpus = values.corpus ? readCorpus(values.corpus) : [];
	const output = resolve(values.output);
	mkdirSync(output, { mode: 0o700 });
	const started = performance.now();
	const profiler = await captureCoverage(sourceCoverageFiles);
	let result: Awaited<ReturnType<typeof search>>;
	let failure:
		| {
				schemaVersion: number;
				input: Input;
				key: string;
				originalDigest: string;
				originalLength: number;
		  }
		| undefined;
	try {
		// The source modules need to compile after the profiler enables blocks.
		const { seedInputs, verifyInput } = await import("./targets.js");
		const seeds = [...seedInputs(), ...initialCorpus];
		await profiler.take();
		result = await search({
			seeds,
			verify: verifyInput,
			measure: profiler.take,
			seed,
			runs,
			deadline: performance.now() + durationMs,
		});
		if (result.fail) {
			const original = result.fail.input;
			const input = minimize(
				original,
				result.fail.key,
				verifyInput,
				128,
				performance.now() + 5000,
			);
			failure = {
				schemaVersion: 1,
				input,
				key: result.fail.key,
				originalDigest: digest(original),
				originalLength: original.raw.length,
			};
		}
	} finally {
		profiler.close();
	}
	const directory = join(output, "corpus");
	mkdirSync(directory);
	for (const entry of result.corpus) {
		writeJson(join(directory, `${digest(entry.input)}.json`), {
			schemaVersion: 1,
			...entry,
		});
	}
	if (failure) writeJson(join(output, "failure.json"), failure);
	const summary = {
		schemaVersion: 1,
		node: process.version,
		v8: process.versions.v8,
		instrumentedFiles: [...sourceCoverageFiles.values()],
		seed,
		requestedMutations: runs,
		attemptedMutations: result.attemptedMutations,
		maxSearchMs: durationMs,
		elapsedMs: Math.round(performance.now() - started),
		importedCorpusSize: initialCorpus.length,
		targets: result.targets,
		failure: failure && { target: failure.input.target, key: failure.key },
	};
	writeJson(join(output, "summary.json"), summary);
	console.log(JSON.stringify(summary, null, 2));
	if (failure)
		throw new Error(
			`Wizard fuzz failure. Replay with --replay ${join(output, "failure.json")}`,
		);
	for (const target of TARGETS) {
		if (result.targets[target].coveredOffsets === 0)
			throw new Error(`No coverage was measured for ${target}`);
	}
	if (result.attemptedMutations < Math.min(32, runs))
		throw new Error("Coverage search ended before its minimum mutation budget");
}

main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
});
