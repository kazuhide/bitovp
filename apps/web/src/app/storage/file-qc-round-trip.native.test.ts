import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
	cipherFromEnv,
	FEATURE_FLAGS_KEY,
	verificationRequestSha256,
} from "@bitovp/core";
import {
	claimFileQcJob,
	createBitmovinAccountStore,
	createCredentialStore,
	createFileQcJob,
	createPrismaClient,
	createTenantPrismaClient,
	parseFileQcSourceIdentity,
	requestFileQcCancellation,
} from "@bitovp/db";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement } from "react";
import { expect, it, vi } from "vitest";
import { GET as listBuckets } from "@/app/api/credentials/[id]/storage/buckets/route";
import { GET as listObjects } from "@/app/api/credentials/[id]/storage/objects/route";
import { GET as listCredentials } from "@/app/api/credentials/route";
import { GET as getIntervalPreview } from "@/app/api/file-qc/jobs/[id]/findings/[findingId]/preview/route";
import { GET as getThumbnail } from "@/app/api/file-qc/jobs/[id]/findings/[findingId]/thumbnail/route";
import { GET as exportReport } from "@/app/api/file-qc/jobs/[id]/report/route";
import { GET as getFileQcJob } from "@/app/api/file-qc/jobs/[id]/route";
import { POST as startFileQc } from "@/app/api/file-qc/jobs/route";
import { GET as listProfiles } from "@/app/api/file-qc/profiles/route";
import { GET as listPresets } from "@/app/api/storage-presets/route";
import { FileQcDetailClient } from "@/app/qc/files/[id]/file-qc-detail-client";
import type { FileQcDetail } from "@/app/qc/files/file-qc-shared";
import { FeatureFlagsProvider } from "@/lib/feature-flags/context";
import type { ServerContext } from "@/lib/server/context";
import { deleteSelectedData } from "@/lib/server/selected-reset";
import { OPERATOR_SESSION, renderWithQuery } from "@/test/render";
import { installedObjectHandler } from "../../../../../scripts/installed-gui-media.mjs";
import { testEnvironment } from "../../../../../scripts/postgres-integration.mjs";
import { StorageClient } from "./storage-client";

const holder = vi.hoisted(() => ({
	context: null as ServerContext | null,
	push: vi.fn<(path: string) => void>(),
}));
vi.mock("@/lib/server/context", () => ({
	getServerContext: async () => {
		if (!holder.context) throw new Error("Missing authenticated test context");
		return holder.context;
	},
}));
vi.mock("next/navigation", () => ({
	useRouter: () => ({ push: holder.push }),
}));

const spawnFile = promisify(execFile);
const run = process.env.BITOVP_FILE_QC_ROUND_TRIP_TEST === "1";
const bucket = "tenant-fixture-alpha";
const key = "clip.mp4";
const etag = '"synthetic-qc-v1"';
const versionId = "synthetic-qc-version-1";
const accessKey = "installedalpha";
type RunningFileQcWorker = { tick(): Promise<void>; stop(): void };

function serveFixtureObject(bytes: Buffer) {
	const object = installedObjectHandler(
		new Map([[bucket, { key: accessKey, bytes, etag }]]),
	);
	const contentRequests: Array<{
		method: string | undefined;
		etag: string | undefined;
		range: string | undefined;
		versionId: string | null;
	}> = [];
	const server = createServer((request, response) => {
		const url = new URL(request.url ?? "/", "http://127.0.0.1");
		if (!request.headers.authorization?.includes(`Credential=${accessKey}/`)) {
			response.writeHead(403).end();
			return;
		}
		if (request.method === "GET" && url.pathname === "/") {
			response
				.writeHead(200, { "content-type": "application/xml" })
				.end(
					`<ListAllMyBucketsResult><Buckets><Bucket><Name>${bucket}</Name></Bucket></Buckets></ListAllMyBucketsResult>`,
				);
			return;
		}
		if (
			request.method === "GET" &&
			(url.pathname === `/${bucket}` || url.pathname === `/${bucket}/`) &&
			url.searchParams.get("list-type") === "2"
		) {
			response
				.writeHead(200, { "content-type": "application/xml" })
				.end(
					`<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>${key}</Key><Size>${bytes.length}</Size><ETag>${etag}</ETag></Contents></ListBucketResult>`,
				);
			return;
		}
		const selectedVersion = url.searchParams.get("versionId");
		contentRequests.push({
			method: request.method,
			etag: request.headers["if-match"],
			range: request.headers.range,
			versionId: selectedVersion,
		});
		if (request.method === "GET" && selectedVersion !== versionId) {
			response.writeHead(412).end();
			return;
		}
		request.url = url.pathname;
		response.setHeader("x-amz-version-id", versionId);
		object(request, response);
	});
	return { server, contentRequests };
}

it.runIf(run)(
	"runs File QC from storage through a leased worker and displays the measured report",
	async () => {
		const {
			BITOVP_TENANT_TEST_ADMIN_URL: adminUrl,
			BITOVP_TENANT_TEST_APP_URL: appUrl,
		} = testEnvironment(process.env);
		const root = await mkdtemp(join(tmpdir(), "bitovp-file-qc-round-trip-"));
		const ffmpegPath = process.env.FFMPEG_PATH ?? "ffmpeg";
		const ffprobePath = process.env.FFPROBE_PATH ?? "ffprobe";
		const mediaInfoPath = process.env.MEDIAINFO_PATH ?? "mediainfo";
		const organizationId = randomUUID();
		const admin = createPrismaClient(adminUrl);
		const app = createPrismaClient(appUrl);
		const prisma = createTenantPrismaClient(app, organizationId);
		const previewRoot = join(root, "previews");
		vi.stubEnv("MASTER_KEY", Buffer.alloc(32, 19).toString("base64"));
		vi.stubEnv("STORAGE_ENDPOINT_ALLOWED_HOSTS", "127.0.0.1");
		vi.stubEnv("VOD_INPUT_PREVIEW_DIR", previewRoot);
		let fixture: ReturnType<typeof serveFixtureObject> | undefined;
		let worker: RunningFileQcWorker | undefined;
		try {
			const input = join(root, key);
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
					"color=c=black:s=96x64:r=25",
					"-t",
					"2",
					"-c:v",
					"libx264",
					"-threads",
					"1",
					"-pix_fmt",
					"yuv420p",
					input,
				],
				{ timeout: 15_000, killSignal: "SIGKILL" },
			);
			const bytes = await readFile(input);
			const sha256 = createHash("sha256").update(bytes).digest("hex");
			fixture = serveFixtureObject(bytes);
			const { server, contentRequests } = fixture;
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject).listen(0, "127.0.0.1", resolve);
			});
			const endpoint = server.address();
			if (!endpoint || typeof endpoint === "string")
				throw new Error("Missing fixture port");

			await admin.organization.create({
				data: {
					id: organizationId,
					name: "File QC fixture",
					slug: `file-qc-${organizationId}`,
				},
			});
			await prisma.appSetting.create({
				data: { key: FEATURE_FLAGS_KEY, value: { qcVmaf: true } },
			});
			const cipher = cipherFromEnv();
			const credentials = createCredentialStore(prisma, cipher);
			const now = Date.now();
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
					organizationName: "File QC fixture",
					targetDisplayName: null,
					actor: "file-qc-round-trip",
					payload: {
						mode: "password",
						iat: now,
						exp: now + 900_000,
						abs: now + 900_000,
					},
				},
			};
			const credential = await credentials.create({
				label: "Loopback File QC",
				provider: "GENERIC_S3",
				config: {
					host: "127.0.0.1",
					port: endpoint.port,
					region: "us-east-1",
					ssl: false,
					accessStyle: "PATH",
				},
				secret: JSON.stringify({
					accessKeyId: accessKey,
					secretAccessKey: "synthetic-object-key",
				}),
			});
			let started: Response | undefined;
			// Keep the actual client and route handlers. Inject only the authenticated
			// session and same-origin dispatch normally provided by Next.js.
			vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
				const request = new Request(
					new URL(String(input), "http://localhost"),
					init,
				);
				const { pathname } = new URL(request.url);
				const credentialParams = {
					params: Promise.resolve({ id: credential.id }),
				};
				switch (pathname) {
					case "/api/auth/session":
						return Response.json({ ...OPERATOR_SESSION, organizationId });
					case "/api/credentials":
						return listCredentials();
					case `/api/credentials/${credential.id}/storage/buckets`:
						return listBuckets(request, credentialParams);
					case `/api/credentials/${credential.id}/storage/objects`:
						return listObjects(request, credentialParams);
					case "/api/storage-presets":
						return listPresets();
					case "/api/file-qc/profiles":
						return listProfiles(request);
					case "/api/file-qc/jobs":
						started = await startFileQc(request);
						return started.clone();
				}
				const id = /^\/api\/file-qc\/jobs\/([^/]+)$/u.exec(pathname)?.[1];
				if (id)
					return getFileQcJob(request, { params: Promise.resolve({ id }) });
				throw new Error(
					`Unexpected fixture request ${request.method} ${pathname}`,
				);
			});
			const user = userEvent.setup();
			const storage = renderWithQuery(
				createElement(FeatureFlagsProvider, {
					flags: { qcVmaf: true },
					children: createElement(StorageClient),
				}),
			);
			await screen.findByRole("option", { name: /Loopback File QC/u });
			await user.selectOptions(
				screen.getByLabelText("Credential"),
				credential.id,
			);
			await user.click(await screen.findByRole("button", { name: bucket }));
			await user.click(
				await screen.findByRole("button", { name: `Run File QC ${key}` }),
			);
			const dialog = await screen.findByRole("dialog");
			await user.click(
				await within(dialog).findByRole("button", { name: "Run File QC" }),
			);
			await waitFor(() => expect(started).toBeDefined());
			const startBody = await started?.json();
			expect(started?.status, JSON.stringify(startBody)).toBe(201);
			const id = startBody.id as string;
			await waitFor(() =>
				expect(holder.push).toHaveBeenCalledExactlyOnceWith(`/qc/files/${id}`),
			);
			storage.unmount();
			const pending = await prisma.fileQcJob.findUniqueOrThrow({
				where: { id },
			});
			expect(pending).toMatchObject({
				status: "PENDING",
				direction: "INTAKE",
				credentialId: credential.id,
				organizationId,
				bucket,
				objectKey: key,
				sourceIdentity: { size: bytes.length, etag, versionId },
			});

			let stagingLease:
				| {
						status: string;
						leaseToken: string | null;
						leaseUntil: Date | null;
				  }
				| undefined;
			const { createLocalVmafResources } = await vi.importActual<{
				createLocalVmafResources(): {
					runCpuWork<T>(
						bytes: number,
						signal: AbortSignal,
						run: (
							signal: AbortSignal,
							assertOwned: () => Promise<void>,
						) => Promise<T>,
						admission?: { waitForCapacity?: boolean },
					): Promise<T>;
				};
			}>(resolve("../worker/src/vmaf/local-resources.ts"));
			const admitQualityWork = vi.fn(createLocalVmafResources().runCpuWork);
			const workerOptions = {
				qualityWork: { run: admitQualityWork },
				prisma,
				allowNewWork: async () => true,
				scratchRoot: join(root, "scratch"),
				evidenceRoot: previewRoot,
				ffmpegPath,
				ffprobePath,
				mediaInfoPath,
				endpointAllowlist: ["127.0.0.1"],
				resolveCredential: async (credentialId: string) => {
					stagingLease = await prisma.fileQcJob.findUniqueOrThrow({
						where: { id },
						select: { status: true, leaseToken: true, leaseUntil: true },
					});
					const row = await credentials.get(credentialId);
					if (!row) throw new Error("Fixture credential not found");
					return {
						provider: row.provider,
						config: row.config as Record<string, unknown>,
						secret: JSON.parse(await credentials.revealSecret(credentialId)),
					};
				},
			};
			// The gate runs Vitest from apps/web. Load the worker at runtime so
			// Next.js type augmentations do not affect the worker's compilation.
			const { createFileQcWorker } = await vi.importActual<{
				createFileQcWorker(options: typeof workerOptions): RunningFileQcWorker;
			}>(resolve("../worker/src/file-qc/worker.ts"));
			worker = createFileQcWorker(workerOptions);
			await worker.tick();
			expect(admitQualityWork).toHaveBeenCalledTimes(2);
			expect(admitQualityWork).toHaveBeenNthCalledWith(
				1,
				512 * 1024 ** 2,
				expect.any(AbortSignal),
				expect.any(Function),
				{ waitForCapacity: false },
			);
			expect(admitQualityWork).toHaveBeenNthCalledWith(
				2,
				expect.any(Number),
				expect.any(AbortSignal),
				expect.any(Function),
				{ waitForCapacity: false },
			);
			expect(admitQualityWork.mock.calls[1]?.[0]).toBeGreaterThan(
				512 * 1024 ** 2,
			);
			expect(stagingLease).toMatchObject({
				status: "STAGING",
				leaseToken: expect.any(String),
				leaseUntil: expect.any(Date),
			});
			const completed = await prisma.fileQcJob.findUniqueOrThrow({
				where: { id },
			});
			expect(completed.status, JSON.stringify(completed.error)).toBe(
				"FINISHED",
			);
			expect(completed).toMatchObject({
				status: "FINISHED",
				leaseToken: null,
				leaseUntil: null,
				verdict: "FAIL",
			});
			expect(contentRequests).toEqual([
				{ method: "HEAD", etag: undefined, range: undefined, versionId: null },
				{ method: "HEAD", etag: undefined, range: undefined, versionId: null },
				{ method: "GET", etag, range: undefined, versionId },
			]);

			const detail = renderWithQuery(
				createElement(FileQcDetailClient, {
					id,
					assetOrganizationId: organizationId,
					canPreviewEvidence: true,
				}),
			);
			// Black and freeze can share the same onset and severity.
			const navigator = within(
				await screen.findByRole("list", { name: "Finding navigator" }),
			);
			await user.click(
				await navigator.findByRole("button", { name: /Black frames/u }),
			);
			const blackFinding = await screen.findByText("Black video interval");
			expect(blackFinding).toBeInTheDocument();
			expect(screen.getByText(sha256)).toBeInTheDocument();
			const reportUrl = screen
				.getByRole("link", { name: "Download JSON report" })
				.getAttribute("href");
			expect(reportUrl).toBeTruthy();
			const response = await exportReport(
				new Request(new URL(reportUrl ?? "", "http://localhost")),
				{
					params: Promise.resolve({ id }),
				},
			);
			expect(response.status).toBe(200);
			const report = (await response.json()) as FileQcDetail;
			expect(report).toMatchObject({
				id,
				verdict: "FAIL",
				targetBytes: String(bytes.length),
				provenance: {
					target: {
						orgId: organizationId,
						objectVersion: verificationRequestSha256(pending.sourceIdentity),
						sha256,
					},
					runtime: {
						ffmpegVersion: expect.any(String),
						ffprobeVersion: expect.any(String),
						mediaInfoVersion: expect.any(String),
					},
				},
			});
			const finding = report.findings.find(
				(entry) => entry.ruleId === "VIDEO_BLACK",
			);
			expect(finding).toMatchObject({
				severity: "ERROR",
				startSec: 0,
				hasEvidenceThumbnail: true,
			});
			if (!finding) throw new Error("Missing black video finding");
			const studio = screen.getByRole("region", { name: "File QC report" });
			const selected = within(studio).getByRole("region", {
				name: "Selected finding",
			});
			expect(selected).toContainElement(blackFinding);
			expect(within(selected).getByText("VIDEO_BLACK")).toBeInTheDocument();
			expect(
				within(studio).getByRole("img", { name: "Evidence thumbnail" }),
			).toHaveAttribute(
				"src",
				`/api/file-qc/jobs/${id}/findings/${finding.id}/thumbnail?expectedOrganizationId=${organizationId}`,
			);
			expect(
				within(studio).getByRole("button", {
					name: "Preview finding interval",
				}),
			).toBeInTheDocument();
			const findingParams = {
				params: Promise.resolve({ id, findingId: finding.id }),
			};
			const previewUrl = new URL(
				`http://localhost/api/file-qc/jobs/${id}/findings/${finding.id}/preview?expectedOrganizationId=${organizationId}`,
			);
			const descriptor = await getIntervalPreview(
				new Request(previewUrl),
				findingParams,
			);
			expect(descriptor.status).toBe(200);
			const { grant, range } = await descriptor.json();
			expect(range).toEqual({ startSeconds: 0, endSeconds: 2 });
			previewUrl.searchParams.set("grant", grant);
			const playback = await getIntervalPreview(
				new Request(previewUrl, { headers: { Range: "bytes=16-79" } }),
				findingParams,
			);
			expect(playback.status).toBe(206);
			expect(playback.headers.get("Content-Range")).toBe(
				`bytes 16-79/${bytes.length}`,
			);
			expect(Buffer.from(await playback.arrayBuffer())).toEqual(
				bytes.subarray(16, 80),
			);
			expect(contentRequests).toHaveLength(4);
			expect(contentRequests.at(-1)).toEqual({
				method: "GET",
				etag,
				range: "bytes=16-79",
				versionId,
			});
			vi.stubEnv("STORAGE_ENDPOINT_ALLOWED_HOSTS", "storage.example.invalid");
			const blocked = await getIntervalPreview(
				new Request(previewUrl, { headers: { Range: "bytes=16-79" } }),
				findingParams,
			);
			expect(blocked.status).toBe(502);
			expect(contentRequests).toHaveLength(4);
			vi.stubEnv("STORAGE_ENDPOINT_ALLOWED_HOSTS", "127.0.0.1");
			const thumbnail = await getThumbnail(
				new Request(
					`http://localhost/api/file-qc/jobs/${id}/findings/${finding.id}/thumbnail?expectedOrganizationId=${organizationId}`,
				),
				findingParams,
			);
			expect(thumbnail.status).toBe(200);
			expect(thumbnail.headers.get("content-type")).toBe("image/jpeg");
			expect(Buffer.from(await thumbnail.arrayBuffer()).readUInt16BE(0)).toBe(
				0xffd8,
			);
			detail.unmount();

			const { job: interrupted } = await createFileQcJob(prisma, {
				direction: "INTAKE",
				credentialId: credential.id,
				namespaceId: pending.namespaceId,
				bucket,
				objectKey: key,
				sourceIdentity: parseFileQcSourceIdentity(pending.sourceIdentity),
				profileSnapshot: pending.profileSnapshot,
			});
			const abandoned = await claimFileQcJob(prisma, {
				id: interrupted.id,
				leaseMs: 120_000,
			});
			if (!abandoned) throw new Error("Expected a staging lease");
			const { createFileQcSpool } = await vi.importActual<{
				createFileQcSpool(
					root: string,
					owner: { organizationId: string; id: string; leaseToken: string },
				): Promise<string>;
			}>(resolve("../worker/src/file-qc/scratch.ts"));
			const sourceDirectory = await createFileQcSpool(
				workerOptions.scratchRoot,
				abandoned,
			);
			await writeFile(join(sourceDirectory, "input.mp4"), "partial");
			await prisma.fileQcJob.update({
				where: { id: interrupted.id },
				data: { leaseUntil: new Date(0) },
			});
			await expect(
				requestFileQcCancellation(prisma, interrupted.id),
			).resolves.toMatchObject({
				status: "CANCELED",
			});
			const evidenceDirectory = join(
				previewRoot,
				"file-qc",
				organizationId,
				id,
			);
			await deleteSelectedData(prisma, ["fileQcReports"]);
			expect(await prisma.fileQcJob.count()).toBe(0);
			await expect(stat(sourceDirectory)).resolves.toBeDefined();
			await expect(stat(evidenceDirectory)).resolves.toBeDefined();
			await worker.tick();
			await expect(stat(sourceDirectory)).rejects.toMatchObject({
				code: "ENOENT",
			});
			await expect(stat(evidenceDirectory)).rejects.toMatchObject({
				code: "ENOENT",
			});
		} finally {
			worker?.stop();
			holder.context = null;
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
			await Promise.all([
				admin.$disconnect(),
				app.$disconnect(),
				fixture &&
					new Promise<void>((resolve) => {
						fixture?.server.close(() => resolve());
						fixture?.server.closeAllConnections();
					}),
				rm(root, { recursive: true, force: true }),
			]);
		}
	},
	60_000,
);
