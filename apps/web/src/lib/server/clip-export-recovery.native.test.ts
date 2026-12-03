import { execFile, fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
	type ContentDetail,
	editingObjectSchema,
	toCompositionDocument,
} from "@bitovp/core";
import {
	type AppPrismaClient,
	createPrismaClient,
	createTenantPrismaClient,
} from "@bitovp/db";
import { expect, it, vi } from "vitest";
import { GET as libraryContent } from "@/app/api/library/[id]/route";
import { GET as librarySourceMedia } from "@/app/api/library/sources/[id]/media/route";
import { EXPECTED_ORGANIZATION_QUERY } from "@/lib/passive-request";
import {
	clipFixtureBucket,
	clipFixtureEtag,
	clipFixtureSource,
	clipStorageBrowser,
	openClipStorage,
} from "./clip-export-recovery-storage.test-fixture";
import { getServerContext, type ServerContext } from "./context";
import { browserForCredentialId } from "./storage";

vi.mock("./context", () => ({ getServerContext: vi.fn() }));
vi.mock("./storage", async (original) => ({
	...(await original<typeof import("./storage")>()),
	browserForCredentialId: vi.fn(),
}));

const runNative = promisify(execFile);
const workerPath = resolve(
	import.meta.dirname,
	"../../../../worker/src/testing/clip-export-recovery-worker.ts",
);
const outputFrames = 12;
const timeout = 35_000;
const x264Bt709 = "colorprim=bt709:transfer=bt709:colormatrix=bt709";
const sha256 = (data: Buffer) =>
	createHash("sha256").update(data).digest("hex");
const ffmpeg = (...args: string[]) =>
	runNative("ffmpeg", ["-hide_banner", "-loglevel", "error", ...args], {
		timeout,
	});
async function probe(path: string) {
	const { stdout } = await runNative(
		"ffprobe",
		[
			"-v",
			"error",
			"-count_frames",
			"-show_streams",
			"-show_format",
			"-of",
			"json",
			path,
		],
		{ timeout },
	);
	return JSON.parse(stdout) as {
		streams: {
			codec_type: string;
			width?: number;
			height?: number;
			nb_read_frames?: string;
		}[];
	};
}

function requireFixtureDatabases() {
	const admin = new URL(process.env.BITOVP_TENANT_TEST_ADMIN_URL ?? "");
	const runtime = new URL(process.env.BITOVP_TENANT_TEST_APP_URL ?? "");
	expect(admin).toMatchObject({
		protocol: "postgresql:",
		hostname: "127.0.0.1",
	});
	expect(admin.pathname).toMatch(/^\/bitovp_integration_[a-f0-9]{32}$/);
	expect(runtime.host).toBe(admin.host);
	expect(runtime.pathname).toBe(admin.pathname);
	expect(runtime.username).not.toBe(admin.username);
	return { admin: admin.href, runtime: runtime.href };
}

async function enqueue(
	db: AppPrismaClient,
	fixture: {
		credentialId: string;
		prepared: Buffer;
		sourceProbe: Awaited<ReturnType<typeof probe>>;
	},
) {
	const { credentialId, prepared, sourceProbe } = fixture;
	const content = await db.content.create({
		data: { registrationKey: randomUUID(), title: "Original", locale: "ja" },
	});
	const source = await db.librarySource.create({
		data: {
			sourceKey: randomUUID(),
			originalJobId: randomUUID(),
			encodingId: randomUUID(),
			accountId: randomUUID(),
			state: "READY",
			snapshot: {
				schemaVersion: 1,
				kind: "VOD_JOB",
				name: "Original",
				planHash: sha256(prepared),
				identity: "UNVERIFIED",
				inputs: [],
				playbackLinks: [],
				qcVerdict: null,
				qcOverriddenAt: null,
			},
			locales: [],
		},
	});
	const mediaId = randomUUID();
	const timeMap = {
		id: mediaId,
		mediaVersionId: mediaId,
		kind: "CFR",
		sourceStartUs: 0,
		sourceEndUs: 600_000,
		editingStartFrame: 0,
		editingEndFrame: 18,
		fps: { num: 30, den: 1 },
	};
	const sourceLocation = {
		credentialId,
		bucket: clipFixtureBucket,
		key: clipFixtureSource,
	};
	await db.libraryMediaVersion.create({
		data: {
			id: mediaId,
			sourceId: source.id,
			credentialId,
			outputCredentialId: credentialId,
			state: "READY",
			sha256: sha256(prepared),
			width: 320,
			height: 180,
			durationUs: 600_000n,
			fpsNum: 30,
			fpsDen: 1,
			timeMap,
			probe: sourceProbe,
			storage: {
				source: sourceLocation,
				prepared: {
					...sourceLocation,
					size: prepared.length,
					expect: { etag: clipFixtureEtag(prepared) },
				},
				output: { credentialId, bucket: clipFixtureBucket, prefix: "clips" },
			},
		},
	});
	const document = toCompositionDocument({
		schemaVersion: 1,
		mediaVersionId: mediaId,
		timeMapId: mediaId,
		analysisRevisionId: null,
		locale: "ja",
		sourceTimeDomain: "ORIGINAL_PRESENTATION_US",
		canvas: { width: 1920, height: 1080 },
		fps: { num: 30, den: 1 },
		clips: [
			{
				id: randomUUID(),
				sourceInUs: 100_000,
				durationFrames: outputFrames,
				timelineStartFrame: 0,
				framing: [
					{
						fromFrame: 0,
						toFrame: outputFrames,
						mode: "FIT",
						origin: "MANUAL",
					},
				],
				audio: { mode: "SOURCE" },
			},
		],
	});
	const project = await db.editProject.create({
		data: {
			mediaVersionId: mediaId,
			contentId: content.id,
			title: "Recovered export",
			variant: "LANDSCAPE",
			draft: document,
		},
	});
	const revision = await db.editRevision.create({
		data: { projectId: project.id, revision: 1, document },
	});
	const derivative = await db.contentDerivation.create({
		data: {
			projectId: project.id,
			variant: project.variant,
			desiredGeneration: 1,
		},
	});
	const run = await db.renderRun.create({
		data: {
			projectId: project.id,
			revisionId: revision.id,
			profile: { kind: "EXPORT" },
			generation: 1,
			requestKey: randomUUID(),
			requestHash: createHash("sha256")
				.update(JSON.stringify(document))
				.digest("hex"),
			outputCredentialId: credentialId,
			outputBucket: clipFixtureBucket,
			outputPrefix: "clips",
		},
	});
	return { run, derivative };
}

function startWorker(environment: {
	databaseUrl: string;
	endpoint: string;
	organizationId: string;
	credentialId: string;
	directory: string;
	now: Date;
}) {
	const child = fork(workerPath, [], {
		execArgv: ["--import", "tsx"],
		env: {
			NODE_ENV: "test",
			PATH: process.env.PATH,
			TMPDIR: environment.directory,
			AWS_REQUEST_CHECKSUM_CALCULATION: "WHEN_REQUIRED",
			BITOVP_CLIP_RECOVERY_WORKER: JSON.stringify(environment),
		},
		stdio: ["ignore", "ignore", "pipe", "ipc"],
	});
	let stderr = "";
	child.stderr?.setEncoding("utf8").on("data", (chunk) => {
		stderr = (stderr + chunk).slice(-2_500);
	});
	const exited = new Promise<{
		code: number | null;
		signal: NodeJS.Signals | null;
	}>((settle) => {
		child.once("close", (code, signal) => settle({ code, signal }));
		child.once("error", () => settle({ code: 1, signal: null }));
	});
	const diagnostics = () =>
		stderr
			.split("\n")
			.filter((line) => line.startsWith('{"event":"library_render_failed"'))
			.map((line) => {
				const { operation, errorCode, processSignature, httpStatus } =
					JSON.parse(line);
				return { operation, errorCode, processSignature, httpStatus };
			});
	return { child, exited, diagnostics };
}

async function waitFor<T>(promise: Promise<T>, deadline = timeout) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(Error("Clip fixture timed out")),
					deadline,
				);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

function expectVideo(
	streams: Awaited<ReturnType<typeof probe>>["streams"],
	width: number,
	height: number,
) {
	expect(streams.find((stream) => stream.codec_type === "video")).toMatchObject(
		{
			width,
			height,
			nb_read_frames: String(outputFrames),
		},
	);
	expect(streams.some((stream) => stream.codec_type === "audio")).toBe(true);
}

async function cleanupOrganization(
	admin: AppPrismaClient,
	organizationId: string,
) {
	const where = { organizationId };
	await admin.contentDerivation.deleteMany({ where });
	await admin.contentRevision.deleteMany({ where });
	await admin.librarySource.deleteMany({
		where: { ...where, sourceKind: "DERIVED_RENDER" },
	});
	await admin.renderArtifact.deleteMany({ where });
	await admin.renderRun.deleteMany({ where });
	await admin.editRevision.deleteMany({ where });
	await admin.editProject.deleteMany({ where });
	await admin.libraryMediaVersion.deleteMany({ where });
	await admin.librarySource.deleteMany({ where });
	await admin.content.deleteMany({ where });
	await admin.credential.deleteMany({ where });
	await admin.organization.deleteMany({ where: { id: organizationId } });
}

it
	.skipIf(process.env.BITOVP_CLIP_RECOVERY_TEST !== "1")
	.each(["same bytes", "wrong canvas"] as const)(
	"recovers a killed export worker with %s at the stored attempt's key",
	async (mode) => {
		const database = requireFixtureDatabases();
		const admin = createPrismaClient(database.admin);
		const runtime = createPrismaClient(database.runtime);
		const organizationId = randomUUID();
		const db = createTenantPrismaClient(runtime, organizationId);
		const workers: ReturnType<typeof startWorker>[] = [];
		let storage: Awaited<ReturnType<typeof openClipStorage>> | undefined;
		const directory = await mkdtemp(join(tmpdir(), "bitovp-clip-recovery-"));
		try {
			await admin.organization.create({
				data: {
					id: organizationId,
					name: "Clip recovery",
					slug: `clip-${organizationId}`,
				},
			});
			const { id: credentialId } = await db.credential.create({
				data: {
					provider: "GENERIC_S3",
					label: "Clip fixture",
					encryptedSecret: "clip-fixture-only",
				},
			});
			const sourcePath = join(directory, "prepared.mp4");
			await ffmpeg(
				"-f",
				"lavfi",
				"-i",
				"testsrc2=size=320x180:rate=30:duration=0.6",
				"-f",
				"lavfi",
				"-i",
				"sine=frequency=640:sample_rate=48000:duration=0.6",
				"-c:v",
				"libx264",
				"-preset",
				"ultrafast",
				"-pix_fmt",
				"yuv420p",
				"-colorspace",
				"bt709",
				"-color_trc",
				"bt709",
				"-color_primaries",
				"bt709",
				"-x264-params",
				x264Bt709,
				"-c:a",
				"aac",
				"-movflags",
				"+faststart",
				sourcePath,
			);
			const prepared = await readFile(sourcePath);
			const { run, derivative } = await enqueue(db, {
				credentialId,
				prepared,
				sourceProbe: await probe(sourcePath),
			});
			storage = await openClipStorage(directory, run.id, sourcePath);
			const common = {
				databaseUrl: database.runtime,
				endpoint: storage.endpoint,
				organizationId,
				credentialId,
				directory,
			};
			const first = startWorker({ ...common, now: new Date() });
			workers.push(first);
			const stored = await waitFor(
				Promise.race([
					storage.uploaded,
					first.exited.then(() => {
						throw Error(
							`Worker exited before upload: ${JSON.stringify(first.diagnostics())}; storage: ${JSON.stringify(storage?.unexpected)}`,
						);
					}),
				]),
			);
			// The loopback server has durably written the body but has withheld the
			// PUT acknowledgement. No subsequent application step can yet run.
			const pending = await db.renderRun.findUniqueOrThrow({
				where: { id: run.id },
			});
			expect(pending).toMatchObject({
				state: "VALIDATING",
				attempts: 1,
				finishedAt: null,
			});
			expect(pending.pendingArtifactToken).toBe(pending.leaseToken);
			expect(pending.pendingArtifactToken).toBeTruthy();
			expect(stored.key).toContain(`/${pending.pendingArtifactToken}/recipes/`);
			expect(await db.renderArtifact.count({ where: { runId: run.id } })).toBe(
				0,
			);
			expect(first.child.kill("SIGKILL")).toBe(true);
			expect(await waitFor(first.exited)).toMatchObject({ signal: "SIGKILL" });
			const original = await readFile(stored.file);
			expectVideo((await probe(stored.file)).streams, 1920, 1080);
			if (mode === "wrong canvas") {
				const replacement = join(directory, "wrong-canvas.mp4");
				await ffmpeg(
					"-i",
					stored.file,
					"-vf",
					"scale=320:180",
					"-c:v",
					"libx264",
					"-preset",
					"ultrafast",
					"-x264-params",
					x264Bt709,
					"-c:a",
					"copy",
					"-movflags",
					"+faststart",
					replacement,
				);
				expectVideo((await probe(replacement)).streams, 320, 180);
				await writeFile(stored.file, await readFile(replacement));
			}
			if (!pending.leaseUntil)
				throw Error("Expected the original worker's lease");
			const resumeAt = new Date(pending.leaseUntil.getTime() + 1);
			const resume = async (now: Date) => {
				const worker = startWorker({ ...common, now });
				workers.push(worker);
				expect(
					await waitFor(worker.exited),
					JSON.stringify(worker.diagnostics()),
				).toEqual({
					code: 0,
					signal: null,
				});
				return worker.diagnostics();
			};
			const sourceReads = storage.sourceReads();
			const recoveryDiagnostics = await resume(resumeAt);
			const readRun = () =>
				db.renderRun.findUniqueOrThrow({
					where: { id: run.id },
					include: { artifact: true },
				});
			const result = await readRun();
			expect(storage.sourceReads()).toBe(sourceReads);
			expect(storage.puts).toEqual([stored.key]);
			expect(storage.recoveryReads).toContain(stored.key);
			expect(storage.unexpected).toEqual([]);
			if (mode === "wrong canvas") {
				expect(result, "A different canvas must not be adopted").toMatchObject({
					state: "VALIDATING",
					attempts: 1,
					artifact: null,
					pendingArtifactToken: pending.pendingArtifactToken,
					error: "ARTIFACT_ADOPTION_PENDING",
				});
				expect(recoveryDiagnostics).toMatchObject([
					{
						operation: "RECOVERY_PROBE",
						errorCode: "RENDER_VALIDATION_FAILED",
					},
				]);
				expect(
					await db.librarySource.count({
						where: { sourceKind: "DERIVED_RENDER" },
					}),
				).toBe(0);
				return;
			}
			expect(recoveryDiagnostics).toEqual([]);
			expect(result).toMatchObject({
				state: "SUCCEEDED",
				attempts: 1,
				pendingArtifactToken: null,
				error: null,
				artifact: { sha256: sha256(original), size: BigInt(original.length) },
			});
			const artifact = result.artifact;
			if (!artifact) throw Error("Expected the recovered export");
			expect(editingObjectSchema.parse(artifact.storage).key).toBe(stored.key);
			const relation = await db.contentDerivation.findUniqueOrThrow({
				where: { id: derivative.id },
			});
			const contentId = relation.derivedContentId;
			if (!contentId)
				throw Error("Expected the recovered clip's Library registration");
			expect(relation).toMatchObject({
				activeGeneration: 1,
				activeArtifactId: artifact.id,
			});
			expect(
				await db.librarySource.count({
					where: {
						sourceKind: "DERIVED_RENDER",
						renderArtifactId: artifact.id,
					},
				}),
			).toBe(1);
			// Supply a member's context to the actual Library detail and media handlers.
			vi.mocked(getServerContext).mockResolvedValue({
				prisma: db,
				tenant: { organizationId },
			} as ServerContext);
			const libraryOrigin = "http://127.0.0.1";
			const readRegisteredClip = async () => {
				const response = await libraryContent(
					new Request(`${libraryOrigin}/api/library/${contentId}`),
					{ params: Promise.resolve({ id: contentId }) },
				);
				expect(response.status).toBe(200);
				const clip = (await response.json()) as ContentDetail;
				expect(
					clip,
					"Library detail must resolve to the recovered render",
				).toMatchObject({
					id: contentId,
					revision: 1,
					source: {
						state: "READY",
						snapshot: {
							kind: "DERIVED_RENDER",
							renderRunId: run.id,
							renderArtifactId: artifact.id,
						},
					},
				});
				const revisions = await db.contentRevision.findMany({
					where: { contentId },
					select: { id: true, revision: true, sourceId: true },
				});
				expect(revisions).toMatchObject([
					{ revision: clip.revision, sourceId: clip.source.id },
				]);
				const playback = clip.source.snapshot.playbackLinks.find(
					(link) => link.kind === "MP4" && link.via === "library",
				);
				if (!playback?.url)
					throw Error("Expected an MP4 link from Library detail");
				const url = new URL(playback.url, libraryOrigin);
				expect(url.origin).toBe(libraryOrigin);
				expect(url.pathname).toBe(
					`/api/library/sources/${clip.source.id}/media`,
				);
				expect(url.searchParams.get(EXPECTED_ORGANIZATION_QUERY)).toBe(
					organizationId,
				);
				return { sourceId: clip.source.id, url: url.href, revisions };
			};
			const registered = await readRegisteredClip();
			await resume(new Date(resumeAt.getTime() + 120_001));
			expect((await readRun()).artifact?.id).toBe(artifact.id);
			expect(await db.renderArtifact.count({ where: { runId: run.id } })).toBe(
				1,
			);
			const activeClip = await readRegisteredClip();
			expect(activeClip).toEqual(registered);
			expect(storage.puts).toEqual([stored.key]);
			vi.mocked(browserForCredentialId).mockImplementation(async (_ctx, id) => {
				expect(id).toBe(credentialId);
				return clipStorageBrowser(common.endpoint);
			});
			const response = await librarySourceMedia(
				new Request(activeClip.url, {
					headers: { range: `bytes=0-${original.length - 1}` },
				}),
				{ params: Promise.resolve({ id: activeClip.sourceId }) },
			);
			expect(response.status).toBe(206);
			expect(response.headers.get("content-type")).toBe("video/mp4");
			expect(response.headers.get("content-range")).toBe(
				`bytes 0-${original.length - 1}/${original.length}`,
			);
			const file = join(directory, "served.mp4");
			const served = Buffer.from(await response.arrayBuffer());
			expect(sha256(served)).toBe(sha256(original));
			await writeFile(file, served);
			expectVideo((await probe(file)).streams, 1920, 1080);
			const { stdout: samples } = await runNative(
				"ffmpeg",
				[
					"-v",
					"error",
					"-i",
					file,
					"-map",
					"0:a:0",
					"-ac",
					"1",
					"-ar",
					"48000",
					"-f",
					"s16le",
					"pipe:1",
				],
				{ encoding: "buffer", timeout },
			);
			// Count zero crossings in the middle 200 ms where the tone is steady.
			expect(samples.length).toBeGreaterThan(14_400 * 2);
			let crossings = 0;
			for (let index = 4_800; index < 14_400; index++) {
				const previousNegative = samples.readInt16LE((index - 1) * 2) < 0;
				const currentNegative = samples.readInt16LE(index * 2) < 0;
				if (previousNegative !== currentNegative) crossings += 1;
			}
			expect(Math.abs(crossings / 0.4 - 640)).toBeLessThan(15);
		} finally {
			vi.resetAllMocks();
			for (const { child } of workers) if (child.connected) child.disconnect();
			await storage?.close();
			for (const worker of workers) {
				const child = worker.child;
				await waitFor(worker.exited, 5_000).catch(async () => {
					if (child.exitCode === null && child.signalCode === null)
						child.kill("SIGKILL");
					await worker.exited;
				});
			}
			try {
				await cleanupOrganization(admin, organizationId);
			} finally {
				await Promise.all([admin.$disconnect(), runtime.$disconnect()]);
				await rm(directory, { recursive: true, force: true });
			}
		}
	},
	120_000,
);
