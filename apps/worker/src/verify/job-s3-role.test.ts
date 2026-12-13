import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { encodingPlanSchema } from "@bitovp/core";
import { buildPlan, DEFAULT_WIZARD_STATE } from "@bitovp/core/wizard";
import { createPrismaClient } from "@bitovp/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as engine from "./engine";
import { exitCodeFor, main, verifyJob } from "./job";

const ports = vi.hoisted(() => ({
	jobs: vi.fn(),
	disconnect: vi.fn(),
	credentials: vi.fn(),
	credential: vi.fn(),
	reveal: vi.fn(),
	browser: vi.fn(),
}));
vi.mock("@bitovp/core", async (importOriginal) => ({
	...(await importOriginal<typeof import("@bitovp/core")>()),
	cipherFromEnv: () => ({}),
}));
vi.mock("@bitovp/db", () => ({
	createPrismaClient: () => ({
		$transaction(run: (tx: unknown) => unknown) {
			return run(this);
		},
		encodingJob: { findMany: ports.jobs },
		$disconnect: ports.disconnect,
	}),
	createCredentialStore: () => ({
		list: ports.credentials,
		get: ports.credential,
		revealVersioned: ports.reveal,
	}),
}));
vi.mock("@bitovp/storage", () => ({
	createBrowserForCredential: ports.browser,
}));
vi.mock("./adapters", async (importOriginal) => ({
	...(await importOriginal<typeof import("./adapters")>()),
	probeFile: async () => ({ durationSec: 9, fps: 30, nbFrames: 270 }),
}));

const updatedAt = new Date("2026-06-01T12:00:00Z");

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	vi.resetAllMocks();
});

describe("verify job on a saved S3 role-based VOD", () => {
	it.each([
		{ case: "reads from the bound bucket", matchRole: true, matchBucket: true },
		{ case: "rejects another role", matchRole: false, matchBucket: true },
		{ case: "rejects another bucket", matchRole: true, matchBucket: false },
		{
			case: "marks a role mirror incomplete even with a healthy primary",
			matchRole: true,
			matchBucket: true,
			mirror: true,
		},
	])("$case", async ({ matchRole, matchBucket, mirror }) => {
		const plan = JSON.parse(
			readFileSync(
				join(
					import.meta.dirname,
					"../../../../packages/core/src/plan/__fixtures__/fixed-bitrate-hls-on-aws-role.plan.json",
				),
				"utf8",
			),
		);
		const roleId = "00000000-0000-4000-8000-000000000002";
		const otherRoleId = "00000000-0000-4000-8000-000000000009";
		const inputBucket = "verify-input-bucket";
		const outputBucket = "verify-output-bucket";
		const sourceKey = "/fixtures/source?literal%3F.mov";
		for (const ingest of plan.ingest) ingest.inputPath = sourceKey;
		plan.inputs[0].credentialId = roleId;
		plan.inputs[0].bucket = inputBucket;
		plan.outputs[0].credentialId = matchRole ? roleId : otherRoleId;
		plan.outputs[0].bucket = matchBucket ? outputBucket : "other-bucket";
		const jobId = "88888888-8888-4888-8888-888888888888";
		ports.jobs.mockResolvedValue([
			{
				id: jobId,
				name: plan.name,
				status: "FINISHED",
				plan,
				createdAt: new Date(),
			},
		]);
		const observer = {
			id: "00000000-0000-4000-8000-000000000003",
			label: "verify-reader",
			updatedAt,
			provider: "AWS_S3",
			config: { region: "ap-northeast-1" },
		};
		if (mirror) {
			plan.outputs.push({ ...plan.outputs[0], key: "archive" });
			plan.outputs[0].kind = "S3";
			plan.outputs[0].credentialId = observer.id;
			plan.outputs[0].bucket = "primary-bucket";
			plan.deliveryMirrors = [{ outputKey: "archive" }];
			vi.spyOn(engine, "verifyArtefacts").mockImplementation(
				async (expected) => {
					const report = new engine.ReportBuilder();
					report.pass("manifest:hls", "manifest", "primary delivery checked");
					return report.build(expected.planName);
				},
			);
		}
		const role = {
			id: roleId,
			label: "verify-role",
			provider: "AWS_S3_ROLE_BASED",
			config: {
				roleArn: "arn:aws:iam::123456789012:role/verify",
				region: "ap-northeast-1",
			},
		};
		ports.credentials.mockResolvedValue([
			role,
			{ ...role, id: otherRoleId, label: "verify-other-role" },
			{ ...observer, id: "other-reader", label: "verify-reader-other" },
			observer,
		]);
		ports.credential.mockImplementation(async (id) =>
			id === observer.id ? observer : null,
		);
		const secret = { accessKeyId: "test", secretAccessKey: "test" };
		ports.reveal.mockResolvedValue({
			id: observer.id,
			provider: observer.provider,
			updatedAt,
			secret: JSON.stringify(secret),
		});
		const manifestKey = "output/fixed-bitrate-hls-on-aws-role/stream.m3u8";
		const listObjects = vi.fn(async () => ({
			objects: [{ key: manifestKey, size: 60 }],
		}));
		const getObject = vi.fn(async ({ key }: { key: string }) =>
			Readable.from([key === manifestKey ? "#EXTM3U\n" : "reference fixture"]),
		);
		ports.browser.mockReturnValue({ listObjects, getObject });
		vi.stubEnv("VERIFY_S3_ROLE_BASED_LABEL", role.label);
		vi.stubEnv("VERIFY_S3_LABEL", observer.label);
		vi.stubEnv("VERIFY_S3_INPUT_BUCKET", inputBucket);
		vi.stubEnv("VERIFY_S3_OUTPUT_BUCKET", outputBucket);
		vi.stubEnv("VERIFY_SOURCE_OBJECT", "unrelated-corpus-source");
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});

		if (mirror) {
			expect(await main([jobId])).toBe(1);
			expect(log).toHaveBeenCalledWith(
				expect.stringContaining("PASS 1  WARN 0  FAIL 0  SKIP 1"),
			);
			expect(error).toHaveBeenCalledWith(
				expect.stringContaining('S3 role mirror "archive"'),
			);
		} else if (matchRole && matchBucket) {
			await main([jobId]);
		} else {
			await expect(main([jobId])).rejects.toThrow(
				"requires a separate S3 verification observer",
			);
		}

		expect(ports.disconnect).toHaveBeenCalledOnce();
		expect(getObject).toHaveBeenCalledWith({
			bucket: inputBucket,
			key: sourceKey,
		});
		expect(
			ports.credential.mock.calls.every(([id]) => id === observer.id),
		).toBe(true);
		expect(ports.reveal.mock.calls.every(([id]) => id === observer.id)).toBe(
			true,
		);
		expect(ports.browser).toHaveBeenCalledWith({
			provider: "AWS_S3",
			config: observer.config,
			secret,
		});
		if (matchRole && matchBucket && !mirror) {
			expect(listObjects).toHaveBeenCalledWith(
				expect.objectContaining({ bucket: outputBucket }),
			);
			expect(getObject).toHaveBeenCalledWith({
				bucket: outputBucket,
				key: manifestKey,
			});
		} else {
			expect(listObjects).not.toHaveBeenCalled();
		}
	});
});

it.each([
	"present",
	"missing",
	"list-error",
	"sftp",
	"deleted-mirror-credential",
	"deleted-primary-credential",
] as const)("reports an unreadable mirror and verifies other AES destinations (%s)", async (copy) => {
	const readerId = "00000000-0000-4000-8000-000000000010";
	const roleId = "00000000-0000-4000-8000-000000000011";
	const plan = encodingPlanSchema.parse(
		buildPlan({
			...DEFAULT_WIZARD_STATE,
			name: "AES mirror verification",
			inputFiles: [
				{
					kind: "S3",
					key: "main",
					inputKey: "main",
					name: "input",
					credentialId: readerId,
					bucket: "input",
					path: "clip.mov",
				},
			],
			output: {
				...DEFAULT_WIZARD_STATE.output,
				credentialId: readerId,
				bucket: "primary",
				basePath: "job",
			},
			videos: [
				{
					height: 360,
					bitrate: 300000,
					muxing: { kind: "TS", muxedAudioKeys: ["a96"] },
				},
			],
			audios: [
				{
					codec: "AAC",
					bitrate: 96000,
					rate: 48000,
					channelLayout: "CL_STEREO",
					muxing: { ownContainer: false },
				},
			],
			manifests: {
				hls: true,
				dash: false,
				hlsOptions: { drmKind: "AES", videoMuxingKind: "TS" },
			},
			drm: [
				{
					kind: "AES",
					method: "AES_128",
					credentialId: readerId,
					keyFileUri: "video.key",
					muxingKey: "v360",
					path: "encrypted",
				},
			],
		}),
	);
	const primary = plan.outputs[0];
	if (primary?.kind !== "S3") throw new Error("Missing S3 fixture");
	const deletedMirror = copy === "deleted-mirror-credential";
	const roleMirror = copy !== "sftp" && !deletedMirror;
	plan.outputs.push(
		{ ...primary, key: "copy", bucket: "copy" },
		copy === "sftp"
			? {
					kind: "SFTP",
					key: "archive",
					credentialId: roleId,
					name: "SFTP archive",
				}
			: {
					...primary,
					kind: deletedMirror ? "S3" : "S3_ROLE_BASED",
					key: "archive",
					bucket: "role",
					credentialId: roleId,
				},
	);
	plan.deliveryMirrors = [{ outputKey: "archive" }, { outputKey: "copy" }];

	const id = "88888888-8888-4888-8888-888888888888";
	ports.jobs.mockResolvedValue([
		{ id, name: plan.name, status: "FINISHED", plan, createdAt: new Date() },
	]);
	ports.credential.mockImplementation(async (candidate: string) =>
		candidate === readerId && copy !== "deleted-primary-credential"
			? {
					id: readerId,
					updatedAt,
					provider: "AWS_S3",
					config: { region: "ap-northeast-1" },
				}
			: null,
	);
	ports.reveal.mockResolvedValue({
		id: readerId,
		provider: "AWS_S3",
		updatedAt,
		secret: JSON.stringify({
			accessKeyId: "fixture",
			secretAccessKey: "fixture",
		}),
	});
	const healthyCopy = copy === "present" || copy === "sftp" || deletedMirror;
	const segmentKey = "job/encrypted/seg_0.ts";
	const objects = new Map([
		[
			"job/stream.m3u8",
			'#EXTM3U\n#EXT-X-VERSION:4\n#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=640x360,CODECS="avc1.64001e,mp4a.40.2",CLOSED-CAPTIONS=NONE\nvideo_300000.m3u8\n',
		],
		[
			"job/video_300000.m3u8",
			'#EXTM3U\n#EXT-X-VERSION:4\n#EXT-X-TARGETDURATION:6\n#EXT-X-KEY:METHOD=AES-128,URI="video.key"\n#EXTINF:6,\nencrypted/seg_0.ts\n#EXT-X-ENDLIST\n',
		],
		[segmentKey, "ciphertext fixture"],
	]);
	const listObjects = vi.fn(
		async ({ bucket, prefix }: { bucket: string; prefix: string }) => {
			if (bucket === "copy" && copy === "list-error")
				throw new Error("Readback failed for the bound mirror");
			const keys =
				bucket === "primary"
					? [...objects.keys()]
					: healthyCopy
						? [segmentKey]
						: [];
			return {
				objects: keys
					.filter((key) => key.startsWith(prefix))
					.map((key) => ({ key, size: objects.get(key)?.length })),
			};
		},
	);
	const getObject = vi.fn(async ({ key }: { key: string }) =>
		Readable.from([objects.get(key) ?? "reference fixture"]),
	);
	ports.browser.mockReturnValue({ listObjects, getObject });

	const result = verifyJob({
		prisma: createPrismaClient(),
		ffprobePath: "ffprobe",
		jobIdPrefix: id,
	});
	if (copy === "list-error") {
		await expect(result).rejects.toThrow(
			"Readback failed for the bound mirror",
		);
		return;
	}
	if (copy === "deleted-primary-credential") {
		await expect(result).rejects.toThrow(
			`credential ${readerId} no longer exists`,
		);
		return;
	}
	const { report } = await result;
	expect(report.checks).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				id: "drm:v360-aes:segments:origin",
				verdict: "PASS",
			}),
			expect.objectContaining({
				id: "drm:v360-aes:segment-bytes:origin",
				verdict: "PASS",
			}),
			expect.objectContaining({
				id: "drm:v360-aes:segments:copy",
				verdict: healthyCopy ? "PASS" : "FAIL",
			}),
			expect.objectContaining({
				id: roleMirror
					? "hygiene:s3-role-mirror:archive"
					: "hygiene:delivery-mirror:archive",
				verdict: "SKIP",
			}),
		]),
	);
	expect(listObjects).not.toHaveBeenCalledWith(
		expect.objectContaining({ bucket: "role" }),
	);
	if (deletedMirror) expect(ports.credential).toHaveBeenCalledWith(roleId);
	else expect(ports.credential).not.toHaveBeenCalledWith(roleId);
	if (healthyCopy) {
		expect(report.counts.FAIL).toBe(0);
		expect(exitCodeFor(report)).toEqual({
			code: 1,
			invalid: expect.stringContaining(
				deletedMirror
					? 'output "archive" no longer has saved verification credentials'
					: copy === "sftp"
						? 'output "archive" is a SFTP location'
						: 'S3 role mirror "archive"',
			),
		});
	} else {
		expect(exitCodeFor(report)).toEqual({ code: 1 });
	}
});

describe("verify job on an account-bound Azure VOD", () => {
	it.each([
		{ target: "input", change: "account" },
		{ target: "input", change: "provider" },
		{ target: "output", change: "account" },
		{ target: "output", change: "provider" },
		{ target: "input", change: "missing" },
		{ target: "output", change: "missing" },
		{ target: "input", change: "rotated-provider" },
		{ target: "input", change: "rotated-version" },
		{ target: "output", change: "rotated-provider" },
		{ target: "output", change: "rotated-version" },
		{ target: "neither", change: "unchanged" },
	])("binds $target to the saved account before opening the browser ($change)", async ({
		target,
		change,
	}) => {
		const plan = JSON.parse(
			readFileSync(
				join(
					import.meta.dirname,
					"../../../../packages/core/src/plan/__fixtures__/mp4-muxed-av-progressive.plan.json",
				),
				"utf8",
			),
		);
		const id = "88888888-8888-4888-8888-888888888888";
		const input = "00000000-0000-4000-8000-000000000003";
		const output = "00000000-0000-4000-8000-000000000004";
		const storage = {
			kind: "AZURE",
			container: "media",
			expectedAccountName: "original",
		};
		plan.inputs = [{ ...storage, key: "main", credentialId: input }];
		plan.outputs = [{ ...storage, key: "origin", credentialId: output }];
		ports.jobs.mockResolvedValue([
			{ id, name: plan.name, status: "FINISHED", plan, createdAt: new Date() },
		]);
		const mismatch =
			target === "input" ? input : target === "output" ? output : undefined;
		ports.credential.mockImplementation(async (key: string) =>
			key === mismatch && change === "missing"
				? null
				: {
						id: key,
						updatedAt,
						provider:
							key === mismatch && change === "provider"
								? "AWS_S3"
								: "AZURE_BLOB",
						config: {
							accountName:
								key === mismatch && change === "account" ? "other" : "original",
						},
					},
		);
		ports.reveal.mockImplementation(async (key: string) => ({
			id: key,
			provider:
				key === mismatch && change === "rotated-provider"
					? "AWS_S3"
					: "AZURE_BLOB",
			updatedAt:
				key === mismatch && change === "rotated-version"
					? new Date(updatedAt.getTime() + 1)
					: updatedAt,
			secret: "{}",
		}));
		const read = vi.fn(async () => Readable.from(["fixture"]));
		ports.browser.mockReturnValue({ getObject: read });
		const inspect = vi
			.spyOn(engine, "verifyArtefacts")
			.mockImplementation(async (expected) =>
				new engine.ReportBuilder().build(expected.planName),
			);
		const result = verifyJob({
			prisma: createPrismaClient(),
			ffprobePath: "ffprobe",
			jobIdPrefix: id,
		});
		if (mismatch) {
			if (change.startsWith("rotated-")) {
				await expect(result).rejects.toThrow(
					"Storage credential changed during lookup",
				);
				expect(ports.reveal).toHaveBeenCalledWith(mismatch);
			} else {
				await expect(result).rejects.toThrow("Azure verification account");
				expect(ports.reveal).not.toHaveBeenCalledWith(mismatch);
			}
			expect(ports.browser).toHaveBeenCalledTimes(target === "input" ? 1 : 0);
			expect(read).not.toHaveBeenCalled();
			expect(inspect).not.toHaveBeenCalled();
		} else {
			await expect(result).resolves.toMatchObject({ jobId: id });
			expect(ports.browser).toHaveBeenCalledTimes(2);
			expect(read).toHaveBeenCalledTimes(1);
			expect(inspect).toHaveBeenCalledTimes(1);
		}
	});
});
