import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import { verifiedImages } from "./verified-images.mjs";

const candidate = {
	version: "2.3.4",
	revision: "b".repeat(40),
	digests: ["1", "2"].map((value) => `sha256:${value.repeat(64)}`),
};
const images = ["web", "worker"].map(
	(role) => `ghcr.io/kazuhide/bitovp-${role}`,
);
const receipt = (role, index) =>
	JSON.stringify([
		{
			verificationResult: {
				statement: {
					subject: [
						{
							name: images[role],
							digest: { sha256: candidate.digests[index].slice(7) },
						},
					],
				},
			},
		},
	]);

test("only two verified immutable manifests from this source can replace local builds", () => {
	let calls = 0;
	const override = verifiedImages(candidate, (command, args) => {
		assert.equal(command, "gh");
		const index = calls++;
		assert.deepEqual(args, [
			"attestation",
			"verify",
			`oci://${images[index]}@${candidate.digests[index]}`,
			"--repo",
			"kazuhide/bitovp",
			"--signer-workflow",
			"kazuhide/bitovp/.github/workflows/prebuilt-images.yml",
			"--source-digest",
			candidate.revision,
			"--source-ref",
			"refs/tags/v2.3.4",
			"--deny-self-hosted-runners",
			"--predicate-type",
			"https://slsa.dev/provenance/v1",
			"--format",
			"json",
		]);
		return receipt(index, index);
	});
	assert.equal(calls, 2);
	assert.equal(override.match(/build: !reset null/g).length, 3);
	const service = (i) => ({
		build: null,
		image: `${images[i]}@${candidate.digests[i]}`,
	});
	assert.deepEqual(parse(override.replaceAll("!reset ", "")), {
		services: { web: service(0), worker: service(1), migrate: service(1) },
	});
});

test("invalid source or image input, failed verification and mismatched role or digest fail closed", () => {
	for (const bad of [
		{ version: "1.2.3-rc" },
		{ revision: "main" },
		{ digests: ["latest", candidate.digests[1]] },
		{ digests: candidate.digests.slice(1) },
		{ digests: Array(2).fill(candidate.digests[0]) },
	])
		assert.throws(
			() => verifiedImages({ ...candidate, ...bad }, () => assert.fail()),
			/release version|manifest SHA/,
		);
	for (const bad of ["[]", "{}", receipt(0, 1), receipt(1, 0)]) {
		let i = 0;
		assert.throws(
			() => verifiedImages(candidate, () => (i++ === 0 ? receipt(0, 0) : bad)),
			/provenance for worker/,
		);
	}
	assert.throws(
		() =>
			verifiedImages(candidate, () => {
				throw new Error("unsigned");
			}),
		/unsigned/,
	);
});

test("registry writes only follow explicit dispatch for a published release", () => {
	const workflow = parse(
		readFileSync(
			new URL("../.github/workflows/prebuilt-images.yml", import.meta.url),
			"utf8",
		),
	);
	assert.deepEqual(workflow.on, { workflow_dispatch: null });
	assert.deepEqual(workflow.permissions, {});
	const { release, publish } = workflow.jobs;
	assert.deepEqual(release.permissions, { contents: "read" });
	assert.match(
		release.if,
		/github.repository == 'kazuhide\/bitovp'.*github.ref_type == 'tag'/,
	);
	assert.match(
		release.steps.at(-1).run,
		/\.target_commitish == \$sha.*\n.*\.draft == false and \.prerelease == false/,
	);
	assert.equal(publish.needs, "release");
	assert.deepEqual(publish.strategy.matrix.role, ["web", "worker"]);
	assert.deepEqual(publish.strategy.matrix.arch, ["amd64", "arm64"]);
	const sign = publish.steps.find((s) => s.uses?.startsWith("actions/attest@"));
	assert.match(sign.uses, /^actions\/attest@[a-f0-9]{40}$/);
	assert.equal(
		sign.with["subject-digest"],
		`\${{ steps.publish.outputs.digest }}`,
	);
	assert.equal(sign.with["push-to-registry"], true);
});
