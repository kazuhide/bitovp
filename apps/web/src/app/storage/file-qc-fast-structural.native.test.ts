import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { cipherFromEnv, FEATURE_FLAGS_KEY } from "@bitovp/core";
import {
	createBitmovinAccountStore,
	createCredentialStore,
	createPrismaClient,
	createTenantPrismaClient,
	parseFileQcFastStructuralAcquisition,
} from "@bitovp/db";
import { expect, it, vi } from "vitest";
import { GET as exportReport } from "@/app/api/file-qc/jobs/[id]/report/route";
import { GET as getFileQcJob } from "@/app/api/file-qc/jobs/[id]/route";
import { POST as startFileQc } from "@/app/api/file-qc/jobs/route";
import type { ServerContext } from "@/lib/server/context";
import { testEnvironment } from "../../../../../scripts/postgres-integration.mjs";

const holder = vi.hoisted(() => ({ context: null as ServerContext | null }));
vi.mock("@/lib/server/context", () => ({
	getServerContext: async () => {
		if (!holder.context) throw new Error("Missing authenticated test context");
		return holder.context;
	},
}));

const spawnFile = promisify(execFile);
const run = process.env.BITOVP_FILE_QC_ROUND_TRIP_TEST === "1";
const bucket = "file-qc-structural-fixture";
const key = "inspection.mov";
const etag = '"synthetic-structural-v1"';
const versionId = "fixture-version-v1";
const accessKeyId = "structuralfixture";
const mib = 1024 ** 2;

async function makeNonFaststartFixture(root: string, ffmpegPath: string) {
	const input = join(root, "encoded.mov");
	await spawnFile(
		ffmpegPath,
		[
			"-nostdin",
			"-v",
			"error",
			"-f",
			"lavfi",
			"-i",
			"testsrc2=s=320x180:r=25:d=4",
			"-f",
			"lavfi",
			"-i",
			"sine=frequency=440:sample_rate=48000:duration=4",
			"-c:v",
			"libx264",
			"-pix_fmt",
			"yuv420p",
			"-threads:v",
			"1",
			"-c:a",
			"pcm_s24le",
			"-timecode",
			"01:00:00:00",
			"-write_tmcd",
			"1",
			input,
		],
		{ timeout: 15_000, killSignal: "SIGKILL" },
	);
	const encoded = await readFile(input);
	let moov = 0;
	let hasMediaData = false;
	for (let offset = 0; offset + 8 <= encoded.length; ) {
		const length = encoded.readUInt32BE(offset);
		if (length < 8 || offset + length > encoded.length)
			throw new Error("Invalid synthetic MOV box");
		const box = encoded.toString("ascii", offset + 4, offset + 8);
		if (box === "mdat") hasMediaData = true;
		if (box === "moov") {
			moov = offset;
			break;
		}
		offset += length;
	}
	if (!moov || !hasMediaData)
		throw new Error("Synthetic MOV must have a trailing moov box");

	// QTFF free space after mdat moves moov to the tail without changing
	// any media chunk offset. The hole keeps the fixture small on disk.
	const freeSize = 64 * mib;
	const header = Buffer.alloc(8);
	header.writeUInt32BE(freeSize, 0);
	header.write("free", 4, "ascii");
	const path = join(root, key);
	const output = await open(path, "wx");
	try {
		await output.writeFile(encoded.subarray(0, moov));
		expect(
			(await output.write(header, 0, header.length, moov)).bytesWritten,
		).toBe(header.length);
		const tail = encoded.subarray(moov);
		expect(
			(await output.write(tail, 0, tail.length, moov + freeSize)).bytesWritten,
		).toBe(tail.length);
	} finally {
		await output.close();
	}
	return { path, size: encoded.length + freeSize, moovOffset: moov + freeSize };
}

function rangeOnlyObject(path: string, size: number) {
	const ranges: Array<{ start: number; end: number }> = [];
	const violations: string[] = [];
	let head = 0;
	const headers = {
		"Content-Type": "video/quicktime",
		"Accept-Ranges": "bytes",
		ETag: etag,
		"x-amz-version-id": versionId,
	};
	const server = createServer((request, response) => {
		const reject = (status: number, reason: string) => {
			violations.push(reason);
			response.writeHead(status).end();
		};
		const name = new URL(request.url ?? "/", "http://127.0.0.1");
		if (
			name.pathname !== `/${bucket}/${key}` ||
			!request.headers.authorization?.includes(`Credential=${accessKeyId}/`)
		)
			return reject(403, "Unexpected object or signing identity");
		if (request.method === "HEAD") {
			head++;
			response.writeHead(200, { ...headers, "Content-Length": size }).end();
			return;
		}
		if (request.method !== "GET")
			return reject(405, "Unexpected object operation");
		const range = /^bytes=(\d+)-(\d+)$/u.exec(request.headers.range ?? "");
		if (!range) return reject(416, "An unbounded object GET was attempted");
		if (
			request.headers["if-match"] !== etag ||
			name.searchParams.get("versionId") !== versionId
		)
			return reject(412, "The range omitted its exact version preconditions");
		const start = Number(range[1]);
		const end = Number(range[2]);
		const length = end - start + 1;
		if (
			!Number.isSafeInteger(start) ||
			!Number.isSafeInteger(end) ||
			start > end ||
			end >= size ||
			length > 4 * mib
		)
			return reject(416, "The object range exceeds the acquisition bounds");
		ranges.push({ start, end });
		response.writeHead(206, {
			...headers,
			"Content-Length": length,
			"Content-Range": `bytes ${start}-${end}/${size}`,
		});
		void pipeline(createReadStream(path, { start, end }), response).catch(
			(error: NodeJS.ErrnoException) => {
				// ffprobe may close a range when it seeks to another offset.
				if (
					error.code !== "ERR_STREAM_PREMATURE_CLOSE" &&
					error.code !== "ECONNRESET"
				)
					violations.push("A valid fixture range could not be streamed");
			},
		);
	});
	return { server, ranges, violations, headCount: () => head };
}

it.runIf(run)(
	"records bounded structural evidence from normal admission and a leased native worker",
	async () => {
		const {
			BITOVP_TENANT_TEST_ADMIN_URL: adminUrl,
			BITOVP_TENANT_TEST_APP_URL: appUrl,
		} = testEnvironment(process.env);
		const root = await mkdtemp(
			join(tmpdir(), "bitovp-file-structural-round-trip-"),
		);
		const organizationId = randomUUID();
		const admin = createPrismaClient(adminUrl);
		const app = createPrismaClient(appUrl);
		const prisma = createTenantPrismaClient(app, organizationId);
		const ffmpegPath = process.env.FFMPEG_PATH ?? "ffmpeg";
		let fixture: ReturnType<typeof rangeOnlyObject> | undefined;
		let worker: { tick(): Promise<void>; stop(): void } | undefined;
		vi.stubEnv("MASTER_KEY", Buffer.alloc(32, 23).toString("base64"));
		vi.stubEnv("STORAGE_ENDPOINT_ALLOWED_HOSTS", "127.0.0.1");
		try {
			const media = await makeNonFaststartFixture(root, ffmpegPath);
			fixture = rangeOnlyObject(media.path, media.size);
			const { server, ranges, violations, headCount } = fixture;
			server.listen(0, "127.0.0.1");
			await once(server, "listening");
			const address = server.address();
			if (!address || typeof address === "string")
				throw new Error("Missing fixture port");
			await admin.organization.create({
				data: {
					id: organizationId,
					name: "Structural QC fixture",
					slug: `structural-${organizationId}`,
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
					organizationName: "Structural QC fixture",
					targetDisplayName: null,
					actor: "structural-qc-round-trip",
				},
			};
			const credential = await credentials.create({
				label: "Loopback structural S3",
				provider: "GENERIC_S3",
				config: {
					host: "127.0.0.1",
					port: address.port,
					region: "us-east-1",
					ssl: false,
					accessStyle: "PATH",
				},
				secret: JSON.stringify({ accessKeyId, secretAccessKey: "fixture" }),
			});
			const base = "http://localhost/api/file-qc/jobs";
			const admitted = await startFileQc(
				new Request(base, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						credentialId: credential.id,
						bucket,
						objectKey: key,
						mode: "FAST_STRUCTURAL",
					}),
				}),
			);
			const body = await admitted.json();
			expect(admitted.status, JSON.stringify(body)).toBe(201);
			expect(body).toMatchObject({
				mode: "FAST_STRUCTURAL",
				status: "PENDING",
				acquisition: null,
			});
			const id = body.id as string;
			const sourceIdentity = { size: media.size, etag, versionId };
			expect(
				await prisma.fileQcJob.findUniqueOrThrow({ where: { id } }),
			).toMatchObject({
				organizationId,
				mode: "FAST_STRUCTURAL",
				status: "PENDING",
				sourceIdentity,
			});
			expect(headCount()).toBe(1);
			expect(ranges).toEqual([]);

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
			const admitProbe = vi.fn(createLocalVmafResources().runCpuWork);
			let probingLease:
				| { status: string; leaseToken: string | null; leaseUntil: Date | null }
				| undefined;
			const workerOptions = {
				prisma,
				allowNewWork: async () => true,
				qualityWork: { run: admitProbe },
				scratchRoot: join(root, "scratch"),
				evidenceRoot: join(root, "evidence"),
				ffmpegPath,
				ffprobePath: process.env.FFPROBE_PATH ?? "ffprobe",
				mediaInfoPath: process.env.MEDIAINFO_PATH,
				endpointAllowlist: ["127.0.0.1"],
				resolveCredential: async (credentialId: string) => {
					probingLease = await prisma.fileQcJob.findUniqueOrThrow({
						where: { id },
						select: { status: true, leaseToken: true, leaseUntil: true },
					});
					const row = await credentials.get(credentialId);
					if (!row) throw new Error("Missing fixture credential");
					return {
						provider: row.provider,
						config: row.config as Record<string, unknown>,
						secret: JSON.parse(await credentials.revealSecret(credentialId)),
					};
				},
			};
			const { createFileQcWorker } = await vi.importActual<{
				createFileQcWorker(options: typeof workerOptions): {
					tick(): Promise<void>;
					stop(): void;
				};
			}>(resolve("../worker/src/file-qc/worker.ts"));
			worker = createFileQcWorker(workerOptions);
			await worker.tick();
			expect(violations).toEqual([]);
			const completed = await prisma.fileQcJob.findUniqueOrThrow({
				where: { id },
				include: { findings: true, timeSeries: true },
			});
			const probeFailure = await admitProbe.mock.results[0]?.value?.then(
				() => undefined,
				(error: unknown) =>
					error instanceof Error ? error.message : undefined,
			);
			expect(
				completed.status,
				JSON.stringify({
					error: completed.error,
					probeFailure,
					ranges,
				}),
			).toBe("FINISHED");
			expect(probingLease).toMatchObject({
				status: "PROBING",
				leaseToken: expect.any(String),
				leaseUntil: expect.any(Date),
			});
			expect(admitProbe).toHaveBeenCalledOnce();
			expect(headCount()).toBe(1);
			expect(ranges.length).toBeGreaterThan(1);
			expect(ranges.some(({ end }) => end >= media.moovOffset)).toBe(true);
			const acquisition = parseFileQcFastStructuralAcquisition(
				completed.acquisition,
			);
			if (!acquisition) throw new Error("Missing measured acquisition receipt");
			expect(acquisition.requests).toEqual({ head: 0, range: ranges.length });
			expect(acquisition.bytesTransferred).toBeGreaterThan(0);
			expect(acquisition.bytesTransferred).toBeLessThan(media.size);
			expect(acquisition.bytesTransferred).toBeLessThanOrEqual(32 * mib);
			expect(acquisition.bytesTransferred).toBeLessThanOrEqual(
				ranges.reduce((bytes, { start, end }) => bytes + end - start + 1, 0),
			);
			expect(completed).toMatchObject({
				mode: "FAST_STRUCTURAL",
				attempts: 1,
				sourceIdentity,
				verdict: null,
				targetSha256: null,
				targetBytes: null,
				leaseToken: null,
				leaseUntil: null,
				findings: [],
				timeSeries: [],
				signalSummary: null,
				structuralProbe: {
					tools: { ...acquisition.tools, mediaInfoAvailable: true },
					container: {
						sizeBytes: media.size,
						durationMs: 4000,
						formatProfile: "QuickTime",
					},
					video: [
						expect.objectContaining({
							codec: "h264",
							width: 320,
							height: 180,
							frameRate: { num: 25, den: 1 },
							declaredFrameCount: 100,
						}),
					],
					audio: [
						expect.objectContaining({
							codec: "pcm_s24le",
							format: "PCM",
							sampleRate: 48_000,
							bitDepth: 24,
						}),
					],
					timecode: {
						ffprobeTracks: expect.arrayContaining([
							expect.objectContaining({ first: "01:00:00:00" }),
						]),
						mediaInfoTracks: expect.arrayContaining([
							expect.objectContaining({
								first: "01:00:00:00",
								last: "01:00:03:24",
							}),
						]),
					},
				},
			});
			expect(completed.provenance).not.toHaveProperty("target");

			const params = { params: Promise.resolve({ id }) };
			const detail = await getFileQcJob(new Request(`${base}/${id}`), params);
			expect(detail.status).toBe(200);
			expect(await detail.json()).toMatchObject({
				id,
				mode: "FAST_STRUCTURAL",
				status: "FINISHED",
				sourceIdentity,
				acquisition,
			});
			const exported = await exportReport(
				new Request(`${base}/${id}/report?format=json`),
				params,
			);
			expect(exported.status).toBe(200);
			const report = await exported.json();
			expect(report).toMatchObject({
				reportVersion: 1,
				id,
				mode: "FAST_STRUCTURAL",
				status: "FINISHED",
				verdict: null,
				targetBytes: null,
				acquisition,
				sourceIdentity,
				signalSummary: null,
				findings: [],
				provenance: {
					mode: "FAST_STRUCTURAL",
					source: {
						orgId: organizationId,
						credentialId: credential.id,
						bucket,
						key,
						identity: sourceIdentity,
					},
					runtime: acquisition.tools,
				},
			});
			expect(report.provenance).not.toHaveProperty("target");
			expect(report).not.toHaveProperty("targetSha256");
			const receiptPath = process.env.BITOVP_FILE_QC_FAST_ACCEPTANCE_RECEIPT;
			if (receiptPath) {
				await writeFile(
					receiptPath,
					JSON.stringify({
						mode: report.mode,
						status: report.status,
						verdict: report.verdict,
						wholeFileSha256: completed.targetSha256,
						objectBytes: media.size,
						admissionHeads: headCount(),
						rangeReads: ranges.length,
						bytesTransferred: acquisition.bytesTransferred,
						tools: acquisition.tools,
					}),
					{ flag: "wx", mode: 0o600 },
				);
			}
		} finally {
			worker?.stop();
			holder.context = null;
			vi.unstubAllEnvs();
			const server = fixture?.server;
			if (server) {
				await new Promise<void>((resolve) => {
					server.close(() => resolve());
					server.closeAllConnections();
				});
			}
			await Promise.all([app.$disconnect(), admin.$disconnect()]);
			await rm(root, { force: true, recursive: true });
		}
	},
	60_000,
);
