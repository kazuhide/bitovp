import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isEntryPoint } from "./gate-report.mjs";
import { sourceRevision } from "./source-revision.mjs";

const repo = "kazuhide/bitovp";
const workflowPath = ".github/workflows/prebuilt-images.yml";
const workflow = `${repo}/${workflowPath}`;
const invocationPrefix = `https://github.com/${repo}/actions/runs/`;
const commandOptions = {
	encoding: "utf8",
	timeout: 90_000,
	stdio: ["ignore", "pipe", "inherit"],
};

// The signed SLSA statement identifies an attempt, including when a digest
// was signed again. Never borrow an invocation from another subject.
function verifiedAttempts(results, image, digest) {
	const attempts = new Set();
	if (!Array.isArray(results)) return attempts;
	for (const result of results) {
		const statement = result?.verificationResult?.statement;
		const subjects = statement?.subject;
		const invocation = statement?.predicate?.runDetails?.metadata?.invocationId;
		if (
			!Array.isArray(subjects) ||
			subjects.length !== 1 ||
			subjects[0]?.name !== image ||
			subjects[0]?.digest?.sha256 !== digest.slice(7) ||
			typeof invocation !== "string" ||
			!invocation.startsWith(invocationPrefix)
		)
			continue;
		const attempt = invocation.slice(invocationPrefix.length);
		if (/^[1-9]\d*\/attempts\/[1-9]\d*$/.test(attempt)) attempts.add(attempt);
	}
	return attempts;
}

function successfulPublication(execute, attempt, revision, version) {
	const run = JSON.parse(
		execute(
			"gh",
			[
				"api",
				"--hostname",
				"github.com",
				`repos/${repo}/actions/runs/${attempt}`,
			],
			commandOptions,
		),
	);
	return (
		run?.repository?.full_name === repo &&
		Number.isSafeInteger(run.id) &&
		Number.isSafeInteger(run.run_attempt) &&
		`${run.id}/attempts/${run.run_attempt}` === attempt &&
		[
			workflowPath,
			`${workflowPath}@v${version}`,
			`${workflowPath}@refs/tags/v${version}`,
		].includes(run.path) &&
		run.event === "workflow_dispatch" &&
		run.head_sha === revision &&
		run.status === "completed" &&
		run.conclusion === "success"
	);
}

// The publisher builds a single runnable image for each role and platform.
// BuildKit may wrap that image and provenance descriptors in an OCI index.
function verifyPlatform(execute, { reference, digest }, platform) {
	const { manifest, image } = JSON.parse(
		execute(
			"docker",
			[
				"buildx",
				"imagetools",
				"inspect",
				"--format",
				'{"manifest":{{json .Manifest}},"image":{{json .Image}}}',
				reference,
			],
			commandOptions,
		),
	);
	const [os, architecture] = platform.split("/");
	const matches = (value) =>
		value?.os === os && value?.architecture === architecture;
	if (
		manifest?.digest !== digest ||
		!matches(image) ||
		(manifest.platform !== undefined && !matches(manifest.platform))
	)
		throw new Error(`Expected ${reference} to target ${platform}.`);
	if (manifest.manifests !== undefined) {
		const runnable = manifest.manifests.filter(
			(entry) =>
				entry?.annotations?.["vnd.docker.reference.type"] !==
				"attestation-manifest",
		);
		if (runnable.length !== 1 || !matches(runnable[0]?.platform))
			throw new Error(`Expected a single ${platform} image in ${reference}.`);
	}
}

// Emit a complete Compose override only after both manifests pass verification.
export function verifiedImages(
	{ version, revision, digests },
	execute = execFileSync,
) {
	if (!/^\d+\.\d+\.\d+$/.test(version) || !/^[a-f0-9]{40}$/.test(revision))
		throw new Error(
			"An exact release version and source revision are required.",
		);
	if (
		digests.length !== 2 ||
		new Set(digests).size !== 2 ||
		digests.some((digest) => !/^sha256:[0-9a-f]{64}$/.test(digest))
	)
		throw new Error(
			"Supply the web and worker manifest SHA-256 digests, in that order.",
		);
	function verify(role, digest) {
		const image = `ghcr.io/${repo}-${role}`;
		const reference = `${image}@${digest}`;
		const results = JSON.parse(
			execute(
				"gh",
				[
					"attestation",
					"verify",
					`oci://${reference}`,
					"--repo",
					repo,
					"--signer-workflow",
					workflow,
					"--source-digest",
					revision,
					"--source-ref",
					`refs/tags/v${version}`,
					"--deny-self-hosted-runners",
					"--predicate-type",
					"https://slsa.dev/provenance/v1",
					"--format",
					"json",
				],
				commandOptions,
			),
		);
		const attempts = verifiedAttempts(results, image, digest);
		if (!attempts.size)
			throw new Error(`Missing verified provenance for ${role}.`);
		return { reference, digest, attempts };
	}
	const web = verify("web", digests[0]);
	const worker = verify("worker", digests[1]);
	const published = [...web.attempts].some(
		(attempt) =>
			worker.attempts.has(attempt) &&
			successfulPublication(execute, attempt, revision, version),
	);
	if (!published)
		throw new Error(
			"Images must come from the same successful publication attempt.",
		);
	const platform = execute(
		"docker",
		["version", "--format", "{{.Server.Os}}/{{.Server.Arch}}"],
		commandOptions,
	).trim();
	if (!["linux/amd64", "linux/arm64"].includes(platform))
		throw new Error("The target Docker daemon must run Linux amd64 or arm64.");
	verifyPlatform(execute, web, platform);
	verifyPlatform(execute, worker, platform);
	return (
		"services:\n" +
		Object.entries({ web, worker, migrate: worker })
			.map(
				([service, { reference }]) =>
					`  ${service}:\n    build: !reset null\n    platform: ${platform}\n    image: ${reference}\n`,
			)
			.join("")
	);
}

if (isEntryPoint(import.meta.url)) {
	const root = resolve(import.meta.dirname, "..");
	const { version } = JSON.parse(
		readFileSync(resolve(root, "package.json"), "utf8"),
	);
	process.stdout.write(
		verifiedImages({
			version,
			revision: sourceRevision(root),
			digests: process.argv.slice(2),
		}),
	);
}
