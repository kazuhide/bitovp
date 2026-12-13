import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isEntryPoint } from "./gate-report.mjs";
import { sourceRevision } from "./source-revision.mjs";

const repo = "kazuhide/bitovp";
const workflow = `${repo}/.github/workflows/prebuilt-images.yml`;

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
				{
					encoding: "utf8",
					timeout: 90_000,
					stdio: ["ignore", "pipe", "inherit"],
				},
			),
		);
		if (
			!Array.isArray(results) ||
			!results.some((result) => {
				const subjects = result?.verificationResult?.statement?.subject;
				return (
					Array.isArray(subjects) &&
					subjects.length === 1 &&
					subjects[0]?.name === image &&
					subjects[0]?.digest?.sha256 === digest.slice(7)
				);
			})
		)
			throw new Error(`Missing verified provenance for ${role}.`);
		return reference;
	}
	const web = verify("web", digests[0]);
	const worker = verify("worker", digests[1]);
	return (
		"services:\n" +
		Object.entries({ web, worker, migrate: worker })
			.map(
				([service, image]) =>
					`  ${service}:\n    build: !reset null\n    image: ${image}\n`,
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
