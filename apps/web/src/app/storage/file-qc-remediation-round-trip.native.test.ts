import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import {
	cipherFromEnv,
	FEATURE_FLAGS_KEY,
	verificationRequestSha256,
} from "@bitovp/core";
import {
	createBitmovinAccountStore,
	createCredentialStore,
	createPrismaClient,
	createTenantPrismaClient,
	parseFileQcProfileSnapshot,
} from "@bitovp/db";
import {
	type createBrowserForCredential,
	ObjectCreateConflictError,
	type ObjectStorageBrowser,
	ObjectVersionMismatchError,
} from "@bitovp/storage";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import {
	GET as listRemediations,
	POST as startRemediation,
} from "@/app/api/file-qc/jobs/[id]/remediations/route";
import { POST as startFileQc } from "@/app/api/file-qc/jobs/route";
import type { ServerContext } from "@/lib/server/context";
import { testEnvironment } from "../../../../../scripts/postgres-integration.mjs";

const holder = vi.hoisted(() => ({
	context: null as ServerContext | null,
	createBrowser: vi.fn<typeof createBrowserForCredential>(),
}));
vi.mock("@/lib/server/context", () => ({
	getServerContext: async () => {
		if (!holder.context) throw new Error("Missing authenticated test context");
		return holder.context;
	},
}));
// Both workers and the route use the same storage boundary. The fixture keeps
// the credential classified as AWS S3 without connecting to any object store.
vi.mock("@bitovp/storage", async (importOriginal) => ({
	...(await importOriginal<typeof import("@bitovp/storage")>()),
	createBrowserForCredential: holder.createBrowser,
}));

const bucket = "file-qc-remediation-fixture";
const sourceKey = "source.mov";
const spawnFile = promisify(execFile);
const shouldRun = process.env.BITOVP_FILE_QC_ROUND_TRIP_TEST === "1";
const loudnessReport = z.object({
	completed: z.literal(true),
	audio: z.tuple([
		z.object({
			loudness: z.object({
				integratedCentiLufs: z.int(),
				truePeakCentiDbTp: z.int(),
			}),
		}),
	]),
});
type RunningWorker = { tick(): Promise<void>; stop(): void };

function sha256(bytes: Buffer) {
	return createHash("sha256").update(bytes).digest("hex");
}

function fixtureObject(bytes: Buffer, versionId: string) {
	const digest = sha256(bytes);
	return {
		bytes,
		digest,
		identity: {
			size: bytes.length,
			etag: `"${digest.slice(0, 32)}"`,
			versionId,
		},
	};
}

function request(path: string, data?: object) {
	return new Request(`http://localhost/api/file-qc/jobs${path}`, {
		method: data ? "POST" : "GET",
		headers: data ? { "Content-Type": "application/json" } : undefined,
		body: data ? JSON.stringify(data) : undefined,
	});
}

it.runIf(shouldRun)(
	"recovers a create-only loudness correction after a lost upload receipt and verifies it under a separate lease",
	async () => {
		const {
			BITOVP_TENANT_TEST_ADMIN_URL: adminUrl,
			BITOVP_TENANT_TEST_APP_URL: appUrl,
		} = testEnvironment(process.env);
		const root = await mkdtemp(
			join(tmpdir(), "bitovp-remediation-round-trip-"),
		);
		const ffmpegPath = process.env.FFMPEG_PATH ?? "ffmpeg";
		const ffprobePath = process.env.FFPROBE_PATH ?? "ffprobe";
		const mediaInfoPath = process.env.MEDIAINFO_PATH ?? "mediainfo";
		const fileSizeLimiterPath = process.env.BITOVP_FILE_QC_TEST_PRLIMIT_PATH;
		const organizationId = randomUUID();
		const admin = createPrismaClient(adminUrl);
		const app = createPrismaClient(appUrl);
		const prisma = createTenantPrismaClient(app, organizationId);
		vi.stubEnv("MASTER_KEY", Buffer.alloc(32, 19).toString("base64"));
		let qcWorker: RunningWorker | undefined;
		let remediationWorker: RunningWorker | undefined;
		try {
			const versionOptions = {
				timeout: 10_000,
				killSignal: "SIGKILL",
			} as const;
			const [{ stdout: ffmpegBanner }, { stdout: ffprobeBanner }] =
				await Promise.all([
					spawnFile(ffmpegPath, ["-version"], versionOptions),
					spawnFile(ffprobePath, ["-version"], versionOptions),
				]);
			const ffmpegVersion = /^ffmpeg version (\S+)/u.exec(ffmpegBanner)?.[1];
			const ffprobeVersion = /^ffprobe version (\S+)/u.exec(ffprobeBanner)?.[1];
			expect(ffmpegVersion).toMatch(/-fileqc[1-9]\d*-lgpl[1-9]\d*$/u);
			expect(ffprobeVersion).toBe(ffmpegVersion);
			const input = join(root, sourceKey);
			await spawnFile(
				ffmpegPath,
				[
					"-nostdin",
					"-hide_banner",
					"-loglevel",
					"error",
					"-f",
					"lavfi",
					"-i",
					// This seeded progressive signal gives idet decisive
					// progressive evidence and avoids an unrelated freeze.
					"color=c=blue:s=160x96:r=25:d=2,noise=alls=6:allf=t+u:all_seed=900",
					"-f",
					"lavfi",
					"-i",
					"sine=frequency=440:sample_rate=48000:duration=2",
					"-map",
					"0:v",
					"-map",
					"1:a",
					"-af",
					"volume=-12dB",
					"-c:v",
					"libx264",
					"-pix_fmt",
					"yuv420p",
					"-c:a",
					"pcm_s16le",
					"-threads",
					"1",
					input,
				],
				{ timeout: 15_000, killSignal: "SIGKILL" },
			);
			const source = fixtureObject(await readFile(input), "source-v1");
			const objects = new Map([[sourceKey, source]]);
			const reads: Array<{ key: string; nativeS3: boolean }> = [];
			const creates: string[] = [];
			holder.createBrowser.mockImplementation((credential, options) => {
				expect(credential.provider).toBe("AWS_S3");
				const nativeS3 = options?.requireNativeS3 === true;
				function lookup(address: { bucket: string; key: string }) {
					expect(address.bucket).toBe(bucket);
					const object = objects.get(address.key);
					if (!object) throw new Error("Missing fixture object");
					return object;
				}
				return {
					async listBuckets() {
						throw new Error("Fixture only supports object requests");
					},
					async listObjects() {
						throw new Error("Fixture only supports object requests");
					},
					async headObject(address) {
						return lookup(address).identity;
					},
					async getObject(address) {
						const { bytes, identity } = lookup(address);
						if (
							address.expect?.etag !== identity.etag ||
							address.expect?.versionId !== identity.versionId
						) {
							throw new ObjectVersionMismatchError(
								address.bucket,
								address.key,
								address.expect ?? {},
							);
						}
						expect(address.expectSize).toBe(identity.size);
						expect(address.range).toBeUndefined();
						reads.push({ key: address.key, nativeS3 });
						return Readable.from([bytes]);
					},
					async putObjectIfAbsent(address) {
						expect(nativeS3).toBe(true);
						expect(address.bucket).toBe(bucket);
						expect(address.signal?.aborted).toBe(false);
						expect(address.key).not.toBe(sourceKey);
						const output = fixtureObject(
							await readFile(address.filePath),
							"destination-v1",
						);
						// Observe the committed digest and active lease at the storage
						// boundary, before any rendered bytes become visible there.
						const inFlight = await prisma.remediationJob.findFirstOrThrow({
							where: { dstKey: address.key },
						});
						expect(inFlight).toMatchObject({
							status: "RUNNING",
							dstSha256: output.digest,
							outputQcJobId: null,
							leaseToken: expect.any(String),
							leaseUntil: expect.any(Date),
						});
						if (objects.has(address.key)) throw new ObjectCreateConflictError();
						objects.set(address.key, output);
						creates.push(address.key);
						throw new Error(
							"Fixture lost the upload response after storing the object",
						);
					},
				} satisfies ObjectStorageBrowser;
			});

			await admin.organization.create({
				data: {
					id: organizationId,
					name: "QC remediation fixture",
					slug: `qc-remediation-${organizationId}`,
				},
			});
			await prisma.appSetting.create({
				data: { key: FEATURE_FLAGS_KEY, value: { qcVmaf: true } },
			});
			const cipher = cipherFromEnv();
			const credentials = createCredentialStore(prisma, cipher);
			holder.context = {
				prisma,
				cipher,
				credentials,
				bitmovinAccounts: createBitmovinAccountStore(prisma, cipher),
				tenant: {
					organizationId,
					actorUserId: null,
					effectiveUserId: null,
					role: "OPERATOR",
					actorRole: "OPERATOR",
					platformOwner: false,
					isImpersonating: false,
					organizationName: "QC remediation fixture",
					targetDisplayName: null,
					actor: "file-qc-remediation-round-trip",
				},
			};
			const credential = await credentials.create({
				label: "QC remediation fixture",
				provider: "AWS_S3",
				config: { region: "us-east-1" },
				secret: JSON.stringify({
					accessKeyId: "fixture",
					secretAccessKey: "fixture",
				}),
			});
			const { createLocalVmafResources } = await vi.importActual<{
				createLocalVmafResources(): {
					runCpuWork<T>(
						bytes: number,
						signal: AbortSignal,
						run: (
							signal: AbortSignal,
							assertOwned: () => Promise<void>,
						) => Promise<T>,
					): Promise<T>;
				};
			}>(resolve("../worker/src/vmaf/local-resources.ts"));
			const admitQualityWork = vi.fn(createLocalVmafResources().runCpuWork);
			const probeBytes = 512 * 1024 ** 2;
			const workerOptions = {
				qualityWork: { run: admitQualityWork },
				prisma,
				allowNewWork: async () => true,
				scratchRoot: join(root, "scratch"),
				evidenceRoot: join(root, "evidence"),
				ffmpegPath,
				ffprobePath,
				mediaInfoPath,
				fileSizeLimiterPath,
				resolveCredential: async (id: string) => {
					const row = await credentials.get(id);
					if (!row) throw new Error("Missing fixture credential");
					return {
						provider: row.provider,
						config: row.config as Record<string, unknown>,
						secret: JSON.parse(await credentials.revealSecret(id)),
					};
				},
			};
			// Load the worker at runtime, as in the storage File QC round trip,
			// so that Web's Next.js type augmentation stays local to Web.
			const { createFileQcWorker } = await vi.importActual<{
				createFileQcWorker(options: typeof workerOptions): RunningWorker;
			}>(resolve("../worker/src/file-qc/worker.ts"));
			const { createRemediationWorker } = await vi.importActual<{
				createRemediationWorker(options: typeof workerOptions): RunningWorker;
			}>(resolve("../worker/src/file-qc/remediation-worker.ts"));
			qcWorker = createFileQcWorker(workerOptions);
			remediationWorker = createRemediationWorker(workerOptions);

			const accepted = await startFileQc(
				request("", {
					credentialId: credential.id,
					bucket,
					objectKey: sourceKey,
					direction: "INTAKE",
					standardProfile: "STANDARD_FULL_GUARD",
				}),
			);
			const acceptedBody = await accepted.json();
			expect(accepted.status, JSON.stringify(acceptedBody)).toBe(201);
			const sourceQcJobId = z.uuid().parse(acceptedBody.id);
			await qcWorker.tick();
			expect(admitQualityWork).toHaveBeenCalledTimes(2);
			expect(admitQualityWork.mock.calls[0]?.[0]).toBe(probeBytes);
			const original = await prisma.fileQcJob.findUniqueOrThrow({
				where: { id: sourceQcJobId },
			});
			expect(original.status, JSON.stringify(original.error)).toBe("FINISHED");
			expect(original).toMatchObject({
				direction: "INTAKE",
				verdict: "PASS_WITH_WARNINGS",
				targetSha256: source.digest,
				targetBytes: BigInt(source.identity.size),
				sourceIdentity: source.identity,
				leaseToken: null,
			});
			const before = loudnessReport.parse(original.signalSummary).audio[0]
				.loudness;
			expect(Math.abs(before.integratedCentiLufs + 3300)).toBeLessThan(100);

			const remediationPath = `/${sourceQcJobId}/remediations`;
			const params = { params: Promise.resolve({ id: sourceQcJobId }) };
			const posted = await startRemediation(
				request(remediationPath, {
					recipe: {
						kind: "LOUDNESS_2PASS_NORMALIZE",
						targetLufs: -24,
						truePeakDbtp: -2,
					},
				}),
				params,
			);
			const postedBody = await posted.json();
			expect(posted.status, JSON.stringify(postedBody)).toBe(202);
			expect(postedBody).toMatchObject({
				status: "PENDING",
				outputQcJobId: null,
			});
			const id = z.uuid().parse(postedBody.id);
			await remediationWorker.tick();
			expect(admitQualityWork).toHaveBeenCalledTimes(4);
			expect(admitQualityWork.mock.calls[2]?.[0]).toBe(probeBytes);
			const unconfirmed = await prisma.remediationJob.findUniqueOrThrow({
				where: { id },
			});
			expect(unconfirmed.status, JSON.stringify(unconfirmed.error)).toBe(
				"PENDING",
			);
			expect(unconfirmed).toMatchObject({
				attempts: 1,
				recoveryAttempts: 0,
				outputQcJobId: null,
			});
			await remediationWorker.tick();
			expect(admitQualityWork).toHaveBeenCalledTimes(4);
			const verifying = await prisma.remediationJob.findUniqueOrThrow({
				where: { id },
			});
			expect(verifying.status, JSON.stringify(verifying.error)).toBe(
				"VERIFYING",
			);
			const destinationKey = `bitovp-file-qc-remediation/${id}/output.mov`;
			const destination = objects.get(destinationKey);
			if (!destination) throw new Error("Missing rendered fixture object");
			expect(creates).toEqual([destinationKey]);
			expect(objects.get(sourceKey)).toBe(source);
			expect(sha256(source.bytes)).toBe(original.targetSha256);
			expect(destination.digest).not.toBe(source.digest);
			expect(verifying).toMatchObject({
				srcSha256: source.digest,
				dstKey: destinationKey,
				dstSha256: destination.digest,
				pass1Stats: {
					loudnessTargets: [
						{ audioOrdinal: 0, targetCentiLufs: -2400, maximumCentiDbTp: -200 },
					],
				},
				leaseToken: null,
			});
			const pass1Stats = z
				.object({ measurements: z.tuple([z.object({ inputI: z.number() })]) })
				.parse(verifying.pass1Stats);
			expect(Math.abs(pass1Stats.measurements[0].inputI + 33)).toBeLessThan(1);
			const outputQcJobId = z.uuid().parse(verifying.outputQcJobId);
			const pending = await prisma.fileQcJob.findUniqueOrThrow({
				where: { id: outputQcJobId },
			});
			expect(pending).toMatchObject({
				status: "PENDING",
				organizationId,
				direction: "OUTPUT",
				objectKey: destinationKey,
				sourceIdentity: destination.identity,
				profileSnapshot: original.profileSnapshot,
				triggerKey: `remediation-validation:${id}`,
				targetSha256: null,
			});

			await remediationWorker.tick();
			const beforeOutputQc = await prisma.remediationJob.findUniqueOrThrow({
				where: { id },
			});
			expect(beforeOutputQc.status).toBe("VERIFYING");
			await qcWorker.tick();
			expect(admitQualityWork).toHaveBeenCalledTimes(6);
			expect(admitQualityWork.mock.calls[4]?.[0]).toBe(probeBytes);
			const verified = await prisma.fileQcJob.findUniqueOrThrow({
				where: { id: outputQcJobId },
			});
			expect(verified.status, JSON.stringify(verified.error)).toBe("FINISHED");
			const verificationFindings = await prisma.fileQcFinding.findMany({
				where: { qcJobId: outputQcJobId },
				select: { ruleId: true, severity: true, measured: true },
			});
			expect(verified.verdict, JSON.stringify(verificationFindings)).toBe(
				"PASS",
			);
			expect(verified).toMatchObject({
				direction: "OUTPUT",
				targetSha256: sha256(destination.bytes),
				targetBytes: BigInt(destination.identity.size),
				leaseToken: null,
				provenance: {
					target: {
						orgId: organizationId,
						credentialId: credential.id,
						namespaceId: "s3:aws",
						bucket,
						key: destinationKey,
						objectVersion: verificationRequestSha256(destination.identity),
						sha256: destination.digest,
						profileDigest: parseFileQcProfileSnapshot(original.profileSnapshot)
							.profileDigest,
						algorithmVersion: "file-qc-v2",
					},
					runtime: {
						ffmpegVersion,
						ffprobeVersion,
						mediaInfoAvailable: true,
					},
				},
			});
			const after = loudnessReport.parse(verified.signalSummary).audio[0]
				.loudness;
			expect(Math.abs(after.integratedCentiLufs + 2400)).toBeLessThanOrEqual(
				50,
			);
			expect(after.truePeakCentiDbTp).toBeLessThanOrEqual(-200);

			await remediationWorker.tick();
			const list = await listRemediations(request(remediationPath), params);
			expect(list.status).toBe(200);
			expect(await list.json()).toMatchObject({
				jobs: [
					{
						id,
						dstKey: destinationKey,
						outputQcJobId,
						status: "FINISHED",
						error: null,
						finishedAt: expect.any(String),
					},
				],
			});
			const finished = await prisma.remediationJob.findUniqueOrThrow({
				where: { id },
			});
			expect(finished).toMatchObject({
				status: "FINISHED",
				dstSha256: verified.targetSha256,
				leaseToken: null,
				leaseUntil: null,
				attempts: 1,
				recoveryAttempts: 1,
			});
			expect(creates).toEqual([destinationKey]);
			expect(reads).toEqual([
				{ key: sourceKey, nativeS3: false },
				{ key: sourceKey, nativeS3: false },
				{ key: destinationKey, nativeS3: true },
				{ key: destinationKey, nativeS3: false },
			]);
			const evidencePath = process.env.BITOVP_FILE_QC_REMEDIATION_EVIDENCE_PATH;
			if (evidencePath) {
				const evidence = {
					inputLufs: before.integratedCentiLufs / 100,
					pass1Lufs: pass1Stats.measurements[0].inputI,
					outputLufs: after.integratedCentiLufs / 100,
					outputDbTp: after.truePeakCentiDbTp / 100,
					sourceSha256: source.digest,
					outputSha256: destination.digest,
					sourceVerdict: original.verdict,
					verifierVerdict: verified.verdict,
					remediationStatus: finished.status,
					creates: creates.length,
					versionPinnedReads: reads.length,
				};
				await writeFile(evidencePath, JSON.stringify(evidence), {
					flag: "wx",
					mode: 0o600,
				});
			}
		} finally {
			qcWorker?.stop();
			remediationWorker?.stop();
			holder.context = null;
			holder.createBrowser.mockReset();
			vi.unstubAllEnvs();
			await Promise.all([app.$disconnect(), admin.$disconnect()]);
			await rm(root, { force: true, recursive: true });
		}
	},
	60_000,
);
