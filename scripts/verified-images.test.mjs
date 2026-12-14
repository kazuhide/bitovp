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
const invocation =
	"https://github.com/kazuhide/bitovp/actions/runs/42/attempts/2";
const receipt = (role, index, invocationId = invocation) =>
	JSON.stringify([
		{
			verificationResult: {
				statement: {
					predicate: { runDetails: { metadata: { invocationId } } },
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

const publication = {
	id: 42,
	run_attempt: 2,
	repository: { full_name: "kazuhide/bitovp" },
	head_sha: candidate.revision,
	path: ".github/workflows/prebuilt-images.yml",
	event: "workflow_dispatch",
	status: "completed",
	conclusion: "success",
};
const amd64 = { os: "linux", architecture: "amd64" };
const arm64 = { os: "linux", architecture: "arm64" };
const inspected = (i, image = amd64) => ({
	manifest: { digest: candidate.digests[i] },
	image,
});
function fixture({
	receipts = [receipt(0, 0), receipt(1, 1)],
	run = publication,
	platform = "linux/amd64",
	inspections = [inspected(0), inspected(1)],
} = {}) {
	const calls = [];
	const execute = (command, args) => {
		calls.push([command, ...args]);
		if (command === "gh" && args[0] === "attestation") {
			const index = calls.length - 1;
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
			return receipts[index];
		}
		if (command === "gh") {
			assert.deepEqual(args, [
				"api",
				"--hostname",
				"github.com",
				"repos/kazuhide/bitovp/actions/runs/42/attempts/2",
			]);
			return JSON.stringify(run);
		}
		assert.equal(command, "docker");
		if (args[0] === "version") {
			assert.deepEqual(args, [
				"version",
				"--format",
				"{{.Server.Os}}/{{.Server.Arch}}",
			]);
			return `${platform}\n`;
		}
		const index = calls.length - 5;
		assert.deepEqual(args, [
			"buildx",
			"imagetools",
			"inspect",
			"--format",
			'{"manifest":{{json .Manifest}},"image":{{json .Image}}}',
			`${images[index]}@${candidate.digests[index]}`,
		]);
		return JSON.stringify(inspections[index]);
	};
	return { calls, verify: () => verifiedImages(candidate, execute) };
}

test("two signed manifests from one successful attempt match the active Docker daemon", () => {
	for (const image of [amd64, arm64]) {
		const platform = `linux/${image.architecture}`;
		const web = inspected(0, image);
		web.manifest.manifests = [
			{ platform: image },
			{
				platform: { os: "unknown", architecture: "unknown" },
				annotations: { "vnd.docker.reference.type": "attestation-manifest" },
			},
		];
		const { calls, verify } = fixture({
			platform,
			inspections: [web, inspected(1, image)],
		});
		const override = verify();
		assert.equal(calls.length, 6);
		assert.equal(override.match(/build: !reset null/g).length, 3);
		const service = (i) => ({
			build: null,
			platform,
			image: `${images[i]}@${candidate.digests[i]}`,
		});
		assert.deepEqual(parse(override.replaceAll("!reset ", "")), {
			services: { web: service(0), worker: service(1), migrate: service(1) },
		});
	}
});

test("a shared release tag cannot join partial runs or different reruns", () => {
	for (const other of [
		invocation.replace("/42/", "/43/"),
		invocation.replace("attempts/2", "attempts/1"),
	]) {
		const { calls, verify } = fixture({
			receipts: [receipt(0, 0), receipt(1, 1, other)],
		});
		assert.throws(verify, /same successful publication/);
		assert.equal(calls.length, 2);
	}
	for (const invalid of [
		null,
		"",
		invocation.replace("kazuhide/", "other/"),
		invocation.replace("/attempts/2", ""),
		`${invocation}/../1`,
	]) {
		assert.throws(
			fixture({ receipts: [receipt(0, 0), receipt(1, 1, invalid)] }).verify,
			/provenance for worker/,
		);
	}
});

test("run identity is taken only from the verified subject and digest, even for re-signed images", () => {
	const other = JSON.parse(receipt(1, 1, invocation.replace("/42/", "/43/")));
	for (const [role, index] of [
		[0, 1],
		[1, 0],
		[1, 1],
	]) {
		const worker = JSON.stringify([
			...other,
			...JSON.parse(receipt(role, index)),
		]);
		const { verify } = fixture({ receipts: [receipt(0, 0), worker] });
		if (role === 1 && index === 1) assert.match(verify(), /services:/);
		else assert.throws(verify, /same successful publication/);
	}
});

test("failed, unfinished or misidentified publication attempts cannot produce a deployment", () => {
	for (const change of [
		{ conclusion: "failure" },
		{ conclusion: "cancelled" },
		{ status: "in_progress" },
		{ id: 41 },
		{ run_attempt: 3 },
		{ head_sha: "a".repeat(40) },
		{ event: "push" },
		{ path: ".github/workflows/ci.yml" },
		{ repository: { full_name: "other/bitovp" } },
	]) {
		const { verify, calls } = fixture({ run: { ...publication, ...change } });
		assert.throws(verify, /same successful publication/);
		assert.equal(calls.length, 3);
	}
});

test("mixed or incompatible platforms, conflicting index entries and substituted digests fail closed", () => {
	for (const [web, worker] of [
		[arm64, amd64],
		[amd64, arm64],
		[arm64, arm64],
		[amd64, { ...amd64, os: "windows" }],
		[null, amd64],
	]) {
		assert.throws(
			fixture({ inspections: [inspected(0, web), inspected(1, worker)] })
				.verify,
			/linux\/amd64/,
		);
	}
	for (const manifest of [
		{ digest: candidate.digests[1] },
		{ platform: arm64 },
		{ manifests: [] },
		{ manifests: [{ platform: arm64 }] },
		{ manifests: [{ platform: amd64 }, { platform: arm64 }] },
	]) {
		const web = inspected(0);
		Object.assign(web.manifest, manifest);
		assert.throws(
			fixture({ inspections: [web, inspected(1)] }).verify,
			/linux\/amd64/,
		);
	}
	assert.throws(
		fixture({ platform: "linux/386" }).verify,
		/target Docker daemon/,
	);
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
	const build = publish.steps.find((step) =>
		step.run?.includes("docker build"),
	);
	assert.match(
		build.run,
		/docker image inspect --format '\{\{\.Os\}\}\/\{\{\.Architecture\}\}'.* = "linux\/\$ARCH"/,
	);
	assert.equal(publish.strategy.matrix.role, undefined);
	assert.deepEqual(publish.strategy.matrix.arch, ["amd64", "arm64"]);
	assert.equal(build.run.match(/--target ffmpeg\b/g)?.length, 1);
	assert(build.run.includes('for image in "$WORKER" "$WEB"'));
	assert(build.run.includes('--build-context "ffmpeg=$dest/usr/local"'));
	assert(build.run.includes('--build-context "worker-tools=$dest"'));
	assert(build.run.includes('test "$actual" = "$expected"'));
	const attestations = publish.steps.filter((s) =>
		s.uses?.startsWith("actions/attest@"),
	);
	assert.equal(attestations.length, 2);
	for (const role of ["worker", "web"]) {
		const sign = attestations.find(
			(s) => s.with["subject-name"] === `\${{ env.${role.toUpperCase()} }}`,
		);
		assert(sign);
		assert.match(sign.uses, /^actions\/attest@[a-f0-9]{40}$/);
		assert.equal(
			sign.with["subject-digest"],
			`\${{ steps.publish.outputs.${role} }}`,
		);
		assert.equal(sign.with["push-to-registry"], true);
	}
});
