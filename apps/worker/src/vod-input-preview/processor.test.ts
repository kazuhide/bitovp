import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VodInputPreviewRequest } from "@bitovp/core/vod-input-timeline";
import type { AppPrismaClient } from "@bitovp/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareVodInputCloudTimeline } from "./prepare-timeline";
import { createVodInputPreviewProcessor } from "./processor";

const org = "00000000-0000-4000-8000-000000000001";
const id = "00000000-0000-4000-8000-000000000002";
const probeId = "00000000-0000-4000-8000-000000000003";
const source = {
	key: "a",
	credentialId: "00000000-0000-4000-8000-000000000004",
	bucket: "media",
	objectKey: "a.mp4",
};
const facts = {
	key: "a",
	durationMs: 1000,
	video: { streamIndex: 0, width: 320, height: 180 },
	audio: null,
	identity: { size: 100, etag: '"original"' },
};
const imageIntent = (): Extract<
	VodInputPreviewRequest,
	{ kind: "IMAGE_PREPARE" }
> => ({
	kind: "IMAGE_PREPARE",
	source: { ...source, objectKey: "cover.png" },
	durationMs: 1000,
	output: { credentialId: probeId, bucket: "output", prefix: "staging" },
	sourceIdentity: { size: 100, etag: '"image"' },
});
let directory: string;
beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "bitovp-vod-processor-"));
});
afterEach(async () => {
	await rm(directory, { recursive: true, force: true });
});

function row(request: VodInputPreviewRequest, taskId = id) {
	return {
		id: taskId,
		organizationId: org,
		kind: request.kind,
		status: "PENDING",
		stage: "QUEUED",
		request,
		requestHash: createHash("sha256")
			.update(JSON.stringify(request))
			.digest("hex"),
		result: null,
		error: null,
		probeId:
			request.kind === "PREVIEW" || request.kind === "TIMELINE_PREPARE"
				? request.probeId
				: null,
		artifactPath: null,
		artifactToken: null,
		artifactSize: null,
		artifactSha256: null,
		leaseToken: null,
		leaseUntil: null,
		cancelRequestedAt: null,
		attempts: 0,
		expiresAt: new Date(Date.now() + 60_000),
		createdAt: new Date(),
		startedAt: null,
		finishedAt: null,
	};
}
function matches(
	value: Record<string, unknown>,
	where: Record<string, unknown>,
): boolean {
	return Object.entries(where).every(([key, condition]) => {
		if (key === "OR")
			return (condition as Record<string, unknown>[]).some((entry) =>
				matches(value, entry),
			);
		if (key === "AND")
			return (condition as Record<string, unknown>[]).every((entry) =>
				matches(value, entry),
			);
		const actual = value[key];
		if (
			condition &&
			typeof condition === "object" &&
			!(condition instanceof Date)
		)
			return Object.entries(condition).every(([op, target]) =>
				op === "gt"
					? actual !== null && Number(actual) > Number(target)
					: op === "lt"
						? actual !== null && Number(actual) < Number(target)
						: op === "lte"
							? actual !== null && Number(actual) <= Number(target)
							: op === "in"
								? (target as unknown[]).includes(actual)
								: op === "not"
									? actual !== target
									: false,
			);
		return actual === condition;
	});
}
function setup() {
	const task = row({ kind: "PROBE", sources: [source] });
	const rows = new Map<string, Record<string, unknown>>([[id, task]]);
	const prisma = {
		vodInputPreviewTask: {
			findUnique: vi.fn(async ({ where }) => rows.get(where.id) ?? null),
			updateMany: vi.fn(async ({ where, data }) => {
				let count = 0;
				for (const value of rows.values())
					if (matches(value, where)) {
						for (const [key, change] of Object.entries(data))
							value[key] =
								change && typeof change === "object" && "increment" in change
									? Number(value[key]) + Number(change.increment)
									: change;
						count++;
					}
				return { count };
			}),
		},
		credential: {
			count: vi.fn(
				async (input: { where: { id: { in: string[] } } }) =>
					input.where.id.in.length,
			),
			findUnique: vi.fn(async () => ({ provider: "AWS_S3" })),
		},
	};
	const probe = vi.fn(async () => [facts]);
	const render = vi.fn(async (input) => {
		const path = join(input.directory, "preview.mp4");
		await writeFile(path, "preview");
		return {
			path,
			size: 7,
			sha256: "a".repeat(64),
			durationMs: 1000,
			bytesRead: 80,
		};
	});
	const browserFor = vi.fn();
	const prepareTimeline = vi.fn(async (input) => {
		await writeFile(join(input.directory, "prepared.mp4"), "prepared");
		return {
			source: {
				...source,
				key: "prepared",
				bucket: "output",
				objectKey: "owned.mp4",
			},
			facts: { ...facts, key: "prepared" },
			durationMs: 1000,
			sha256: "c".repeat(64),
			profile: "H264_CRF12_AAC320_SDR8_V1" as const,
		};
	});
	const prepareImage = vi.fn(async (input) => {
		await writeFile(join(input.directory, "prepared.mp4"), "prepared");
		return {
			source: {
				...source,
				credentialId: input.request.output.credentialId,
				bucket: input.request.output.bucket,
				key: "img_task",
				objectKey: "owned/prepared.mp4",
			},
			facts: {
				...facts,
				key: "img_task",
				video: { ...facts.video, durationMs: 1000 },
				audio: {
					streamIndex: 1,
					sampleRate: 48000,
					channels: 2,
					durationMs: 1000,
				},
			},
			requestedDurationMs: 1000,
			sha256: "b".repeat(64),
		};
	});
	return {
		task,
		rows,
		prisma,
		probe,
		render,
		browserFor,
		prepareImage,
		prepareTimeline,
		process: createVodInputPreviewProcessor({
			prisma: prisma as unknown as AppPrismaClient,
			browserFor,
			workDir: directory,
			probe,
			render,
			prepareImage,
			prepareTimeline,
			heartbeatMs: 10,
		}),
	};
}

function cloudFixture(gapMs = 500) {
	const f = setup();
	const clip = { id, sourceKey: source.key, startMs: 0, inMs: 0, outMs: 1000 };
	const request = {
		kind: "TIMELINE_PREPARE" as const,
		probeId,
		document: {
			schemaVersion: 2 as const,
			id,
			audioEnabled: true,
			durationMs: 1000,
			videoClips: [clip],
			audioClips: [
				{ ...clip, startMs: gapMs, inMs: 1000, outMs: 2000 - gapMs },
			],
		},
		output: { credentialId: probeId, bucket: "output", prefix: "cloud" },
		mode: "CLOUD_CONCATENATION" as const,
	};
	const media = {
		...facts,
		durationMs: 2000,
		video: {
			...facts.video,
			durationMs: 2000,
			pixelFormat: "yuv420p",
			frameRate: { num: 30, den: 1 },
		},
		audio: { streamIndex: 1, sampleRate: 48000, channels: 2, durationMs: 2000 },
	};
	Object.assign(f.task, row(request));
	const probe = {
		...row({ kind: "PROBE", sources: [source] }, probeId),
		status: "SUCCEEDED",
		result: { sources: [media] },
	};
	f.rows.set(probeId, probe);
	const prepareCloudTimeline = vi.fn(prepareVodInputCloudTimeline);
	const reservations: number[] = [];
	const process = createVodInputPreviewProcessor({
		prisma: f.prisma as unknown as AppPrismaClient,
		browserFor: f.browserFor,
		workDir: directory,
		render: f.render,
		prepareTimeline: f.prepareTimeline,
		prepareCloudTimeline,
		reserve: async (pixels, signal, work) => {
			reservations.push(pixels);
			return work(signal);
		},
	});
	const key = `prepared_${id.replaceAll("-", "")}`;
	const filler = {
		source: {
			...source,
			key,
			credentialId: probeId,
			bucket: "output",
			objectKey: "owned.mp4",
		},
		facts: {
			...media,
			key,
			durationMs: 12000,
			video: {
				...media.video,
				width: 640,
				height: 360,
				durationMs: 12000,
				frameRate: { num: 24, den: 1 },
				displayAspectRatio: { num: 16, den: 9 },
				colorSpace: "bt709",
			},
			audio: { ...media.audio, durationMs: 12000 },
		},
		durationMs: 12000,
		sha256: "a".repeat(64),
	};
	return {
		...f,
		process,
		probe,
		media,
		prepareCloudTimeline,
		reservations,
		filler,
		request,
	};
}

describe("cloud timeline preparation", () => {
	it.each([
		["filler", "SUCCEEDED"],
		["baked", "SUCCEEDED"],
		["gapless", "SUCCEEDED"],
		["filler", "FAILED"],
	] as const)("preserves DELETE and only the uploaded attempt's cleanup when cancellation wins the %s %s write", async (mode, terminal) => {
		const f = cloudFixture(mode === "gapless" ? 0 : 500);
		if (mode === "baked")
			Object.assign(f.task, row({ ...f.request, mode: undefined }));
		else
			f.prepareCloudTimeline.mockResolvedValue(
				mode === "gapless" ? {} : { filler: f.filler },
			);
		if (terminal === "FAILED") f.prisma.credential.count.mockResolvedValue(0);
		const update =
			f.prisma.vodInputPreviewTask.updateMany.getMockImplementation();
		if (!update) throw new Error("Missing database fixture");
		const canceledAt = new Date(Date.now() - 1000);
		let token: string | undefined;
		let priorStage: string | undefined;
		f.prisma.vodInputPreviewTask.updateMany.mockImplementation(async (args) => {
			if (args.data.status === terminal && !token) {
				token = args.where.leaseToken;
				priorStage = f.task.stage;
				Object.assign(f.task, {
					status: "CANCELED",
					stage: "CANCELED",
					cancelRequestedAt: canceledAt,
					finishedAt: canceledAt,
				});
			}
			return update(args);
		});
		const result = await f.process({ taskId: id });
		expect(token).toBeTruthy();
		if (terminal === "SUCCEEDED") expect(priorStage).toBe("FINALIZING");
		expect(f.task.status).toBe("CANCELED");
		expect(f.task.result).toEqual(
			mode === "gapless"
				? null
				: {
						preparationCleanup: {
							objectPrefix: [
								"cloud",
								"bitovp-generated-inputs",
								org,
								id,
								"",
							].join("/"),
							attemptId: token,
							remoteObjectMayRemain: true,
						},
					},
		);
		expect(f.task.finishedAt).toBe(canceledAt);
		expect(f.task.leaseToken).toBeNull();
		expect(f.task.leaseUntil).toBeNull();
		expect(result).toEqual({ status: "CANCELED" });
	});

	it.each([
		"new owner",
		"expired lease",
		"uncanceled",
	] as const)("never writes cleanup to a lost attempt (%s)", async (reason) => {
		const f = cloudFixture();
		f.prepareCloudTimeline.mockResolvedValue({ filler: f.filler });
		const update =
			f.prisma.vodInputPreviewTask.updateMany.getMockImplementation();
		if (!update) throw new Error("Missing database fixture");
		const replacement = randomUUID();
		f.prisma.vodInputPreviewTask.updateMany.mockImplementation(async (args) => {
			if (args.data.status === "SUCCEEDED") {
				if (reason === "uncanceled") return { count: 0 };
				Object.assign(f.task, {
					status: "CANCELED",
					stage: "CANCELED",
					cancelRequestedAt: new Date(),
				});
			}
			// Change ownership/expiry immediately before the conditional cleanup write.
			if (args.data.result?.preparationCleanup) {
				if (reason === "new owner")
					Object.assign(f.task, { leaseToken: replacement });
				if (reason === "expired lease")
					Object.assign(f.task, { leaseUntil: new Date(0) });
			}
			return update(args);
		});
		expect(await f.process({ taskId: id })).toEqual({ status: "LEASE_LOST" });
		expect(f.task.result).toBeNull();
		expect(f.task.leaseToken).toBeTruthy();
		if (reason === "new owner") expect(f.task.leaseToken).toBe(replacement);
	});

	it.each([
		["SUCCEEDED", false],
		["SUCCEEDED", true],
		["FAILED", false],
		["FAILED", true],
	] as const)("retains upload cleanup on task expiry before %s while the lease is live (swept=%s)", async (terminal, swept) => {
		const f = cloudFixture();
		f.prepareCloudTimeline.mockResolvedValue({ filler: f.filler });
		if (terminal === "FAILED") f.prisma.credential.count.mockResolvedValue(0);
		const update =
			f.prisma.vodInputPreviewTask.updateMany.getMockImplementation();
		if (!update) throw new Error("Missing database fixture");
		let token: string | undefined;
		const expiry = new Date(Date.now() - 1000);
		f.prisma.vodInputPreviewTask.updateMany.mockImplementation(async (args) => {
			if (args.data.status === terminal && !token) {
				token = args.where.leaseToken;
				f.task.expiresAt = expiry;
				if (swept)
					Object.assign(f.task, {
						status: "CANCELED",
						stage: "EXPIRED",
						cancelRequestedAt: expiry,
						finishedAt: expiry,
					});
			}
			return update(args);
		});
		expect(await f.process({ taskId: id })).toEqual({
			status: swept ? "CANCELED" : "FAILED",
		});
		expect(f.task.result).toEqual({
			preparationCleanup: {
				objectPrefix: ["cloud", "bitovp-generated-inputs", org, id, ""].join(
					"/",
				),
				attemptId: token,
				remoteObjectMayRemain: true,
			},
		});
		expect(f.task.leaseToken).toBeNull();
		if (swept) {
			expect(f.task.stage).toBe("EXPIRED");
			expect(f.task.finishedAt).toBe(expiry);
			expect(f.task.cancelRequestedAt).toBe(expiry);
		} else expect(f.task.error).toMatchObject({ code: "TASK_EXPIRED" });
	});

	it("reserves selected V1 decode pixels without requiring output access for a gapless edit", async () => {
		const f = cloudFixture(0);
		f.browserFor.mockResolvedValue({ headObject: async () => facts.identity });
		f.prepareCloudTimeline.mockImplementation((input) =>
			prepareVodInputCloudTimeline({
				...input,
				execute: async () => ({
					stdout: JSON.stringify({
						streams: [
							{
								index: 0,
								codec_type: "video",
								time_base: "1/1000",
								start_pts: 0,
							},
						],
						format: { start_time: "0.000000" },
						frames: [{ stream_index: 0, pts: 0 }],
					}),
					stderr: "",
				}),
			}),
		);
		expect(await f.process({ taskId: id })).toEqual({ status: "SUCCEEDED" });
		expect(f.task.result).toEqual({ cloudConcatenation: {} });
		expect(f.reservations).toEqual([320 * 180]);
		expect(f.browserFor).toHaveBeenCalledExactlyOnceWith(source.credentialId);
		expect(f.render).not.toHaveBeenCalled();
		expect(f.prepareTimeline).not.toHaveBeenCalled();
		expect(await readdir(join(directory, org, id))).toEqual([]);
	});

	it("reserves the selected source dimensions and retains no cleanup when evidence fails before upload", async () => {
		const f = cloudFixture();
		f.media.video.width = 1920;
		f.media.video.height = 1080;
		f.prepareCloudTimeline.mockImplementation((input) =>
			prepareVodInputCloudTimeline({
				...input,
				execute: async () => ({ stdout: "{}", stderr: "" }),
			}),
		);
		expect(await f.process({ taskId: id })).toEqual({ status: "FAILED" });
		expect(f.reservations).toEqual([1920 * 1080]);
		expect(f.task.result).toBeNull();
		expect(f.task.error).toMatchObject({ code: "TIMELINE_CLOUD_UNSUPPORTED" });
		expect(f.browserFor).not.toHaveBeenCalled();
	});

	it.each([
		"success",
		"canceled",
		"credential",
	] as const)("fences one cloud filler and removes its local copy (%s)", async (mode) => {
		const f = cloudFixture();
		f.prepareCloudTimeline.mockImplementation(async (input) => {
			await writeFile(join(input.directory, "prepared.mp4"), "filler");
			if (mode === "canceled")
				Object.assign(f.task, { cancelRequestedAt: new Date() });
			if (mode === "credential") f.prisma.credential.count.mockResolvedValue(1);
			return { filler: f.filler };
		});
		await f.process({ taskId: id });
		expect(f.task.status).toBe(
			mode === "success"
				? "SUCCEEDED"
				: mode === "canceled"
					? "CANCELED"
					: "FAILED",
		);
		expect(f.reservations).toEqual([640 * 360]);
		expect(f.prisma.credential.count).toHaveBeenCalledWith({
			where: { id: { in: [source.credentialId, probeId] } },
		});
		expect(f.prepareTimeline).not.toHaveBeenCalled();
		expect(f.render).not.toHaveBeenCalled();
		expect(f.task.artifactPath).toBeNull();
		if (mode === "success") {
			expect(f.task.result).toMatchObject({
				cloudConcatenation: { filler: { durationMs: 12000 } },
			});
		} else {
			expect(f.task.result).toMatchObject({
				preparationCleanup: { remoteObjectMayRemain: true },
			});
			expect(f.task.result).not.toHaveProperty("cloudConcatenation");
		}
		expect(await readdir(join(directory, org, id))).toEqual([]);
	});

	it.each([
		"TIMELINE_CLOUD_UNSUPPORTED",
		"PROBE_UNAVAILABLE",
		"INVALID_INTENT",
	])("preserves %s without falling back to a full render", async (code) => {
		const f = cloudFixture();
		if (code === "TIMELINE_CLOUD_UNSUPPORTED") f.media.audio.channels = 1;
		if (code === "PROBE_UNAVAILABLE") f.probe.requestHash = "b".repeat(64);
		if (code === "INVALID_INTENT") f.task.requestHash = "0".repeat(64);
		expect(await f.process({ taskId: id })).toEqual({ status: "FAILED" });
		expect(f.task.error).toMatchObject({ code });
		expect(f.task.result).toBeNull();
		expect(f.prepareCloudTimeline).not.toHaveBeenCalled();
		expect(f.prepareTimeline).not.toHaveBeenCalled();
		expect(f.render).not.toHaveBeenCalled();
		expect(f.reservations).toEqual([]);
	});
});

describe("durable CPU input preview ownership", () => {
	it.each([
		false,
		true,
	])("adopts prepared source evidence only while the task remains owned (canceled=%s)", async (canceled) => {
		const f = setup();
		const request: Extract<
			VodInputPreviewRequest,
			{ kind: "TIMELINE_PREPARE" }
		> = {
			kind: "TIMELINE_PREPARE",
			probeId,
			document: {
				schemaVersion: 1,
				id,
				audioEnabled: false,
				clips: [{ id, sourceKey: source.key, inMs: 0, outMs: 1000 }],
			},
			output: {
				credentialId: source.credentialId,
				bucket: "output",
				prefix: "prepared",
			},
		};
		Object.assign(f.task, row(request));
		f.rows.set(probeId, {
			...row({ kind: "PROBE", sources: [source] }, probeId),
			status: "SUCCEEDED",
			result: { sources: [facts] },
		});
		if (canceled) {
			const prepare = f.prepareTimeline.getMockImplementation();
			if (!prepare) throw new Error("Expected preparation fixture");
			f.prepareTimeline.mockImplementation(async (input) => {
				const result = await prepare(input);
				Object.assign(f.task, {
					cancelRequestedAt: new Date(),
					status: "CANCELED",
				});
				return result;
			});
		}
		await f.process({ taskId: id });
		expect(f.prepareTimeline).toHaveBeenCalledOnce();
		expect(f.render).not.toHaveBeenCalled();
		expect(f.task.status).toBe(canceled ? "CANCELED" : "SUCCEEDED");
		const result = f.task.result as unknown as Record<string, unknown>;
		if (canceled) {
			expect(result.preparation).toBeUndefined();
			expect(result.preparationCleanup).toMatchObject({
				objectPrefix: `prepared/bitovp-generated-inputs/${org}/${id}/`,
				remoteObjectMayRemain: true,
			});
		} else
			expect(result.preparation).toMatchObject({
				profile: "H264_CRF12_AAC320_SDR8_V1",
				durationMs: 1000,
			});
		expect(await readdir(join(directory, org, id))).toEqual([]);
	});
	it("adopts image preparation as a persistent storage reference and cleans local intermediates", async () => {
		const f = setup();
		Object.assign(f.task, row(imageIntent()));
		expect(await f.process({ taskId: id })).toEqual({ status: "SUCCEEDED" });
		expect(f.prepareImage).toHaveBeenCalledOnce();
		expect(f.probe).not.toHaveBeenCalled();
		expect(f.render).not.toHaveBeenCalled();
		expect(f.prisma.credential.count).toHaveBeenCalledWith({
			where: { id: { in: [source.credentialId, probeId] } },
		});
		expect(f.task.result).toMatchObject({
			prepared: { source: { objectKey: "owned/prepared.mp4" } },
		});
		expect(f.task.artifactPath).toBeNull();
		const attemptDirectory = f.prepareImage.mock.calls[0]?.[0].directory;
		expect(attemptDirectory).toBeTruthy();
		await expect(readdir(attemptDirectory)).rejects.toMatchObject({
			code: "ENOENT",
		});
	});
	it.each([
		"provider",
		"revoked",
		"cancel",
		"lease",
	] as const)("does not adopt an image when %s admission is lost", async (mode) => {
		const f = setup();
		Object.assign(f.task, row(imageIntent()));
		if (mode === "provider") {
			f.prisma.credential.findUnique.mockResolvedValue({
				provider: "GCS_SERVICE_ACCOUNT",
			});
		} else if (mode === "lease") {
			const update =
				f.prisma.vodInputPreviewTask.updateMany.getMockImplementation();
			if (!update) throw new Error("Missing database fixture");
			f.prisma.vodInputPreviewTask.updateMany.mockImplementation(
				async (args) =>
					args.data.status === "SUCCEEDED" ? { count: 0 } : update(args),
			);
		} else {
			const prepare = f.prepareImage.getMockImplementation();
			if (!prepare) throw new Error("Missing image fixture");
			f.prepareImage.mockImplementation(async (input) => {
				const result = await prepare(input);
				if (mode === "revoked") f.prisma.credential.count.mockResolvedValue(0);
				else Object.assign(f.task, { cancelRequestedAt: new Date() });
				return result;
			});
		}
		expect(await f.process({ taskId: id })).toEqual({
			status:
				mode === "cancel"
					? "CANCELED"
					: mode === "lease"
						? "LEASE_LOST"
						: "FAILED",
		});
		expect(f.task.result).toBeNull();
		expect(f.task.artifactPath).toBeNull();
		if (mode === "provider") expect(f.prepareImage).not.toHaveBeenCalled();
		else {
			const attemptDirectory = f.prepareImage.mock.calls[0]?.[0].directory;
			await expect(readdir(attemptDirectory)).rejects.toMatchObject({
				code: "ENOENT",
			});
		}
	});
	it("retains the canonical legacy intent hash even when stored JSON keys are reordered", async () => {
		const f = setup();
		const request: VodInputPreviewRequest = {
			kind: "PREVIEW",
			probeId,
			document: {
				schemaVersion: 1,
				id: randomUUID(),
				audioEnabled: false,
				clips: [{ id: randomUUID(), sourceKey: "a", inMs: 0, outMs: 1000 }],
			},
			range: { startMs: 0, durationMs: 1000 },
		};
		Object.assign(f.task, row(request));
		const originalHash = f.task.requestHash;
		function reorder(value: unknown): unknown {
			if (Array.isArray(value)) return value.map(reorder);
			if (!value || typeof value !== "object") return value;
			return Object.fromEntries(
				Object.entries(value)
					.reverse()
					.map(([key, item]) => [key, reorder(item)]),
			);
		}
		f.task.request = reorder(request) as typeof f.task.request;
		expect(JSON.stringify(f.task.request)).not.toBe(JSON.stringify(request));
		const probe = row({ kind: "PROBE", sources: [source] }, probeId);
		Object.assign(probe, { status: "SUCCEEDED", result: { sources: [facts] } });
		f.rows.set(probeId, probe);
		await f.process({ taskId: id });
		expect(f.task.status).toBe("SUCCEEDED");
		expect(f.task.requestHash).toBe(originalHash);
		expect(f.render.mock.calls[0]?.[0].request.document.schemaVersion).toBe(1);
	});
	it("reserves the audio-only preview without reading nullable video dimensions", async () => {
		const f = setup();
		const request: VodInputPreviewRequest = {
			kind: "PREVIEW",
			probeId,
			document: {
				schemaVersion: 2,
				id: randomUUID(),
				audioEnabled: true,
				durationMs: 1000,
				videoClips: [],
				audioClips: [
					{
						id: randomUUID(),
						sourceKey: "a",
						startMs: 0,
						inMs: 0,
						outMs: 1000,
					},
				],
			},
			range: { startMs: 0, durationMs: 1000 },
		};
		Object.assign(f.task, row(request));
		const probe = row({ kind: "PROBE", sources: [source] }, probeId);
		Object.assign(probe, {
			status: "SUCCEEDED",
			result: {
				sources: [
					{
						...facts,
						video: null,
						audio: { streamIndex: 0, sampleRate: 48000, channels: 2 },
					},
				],
			},
		});
		f.rows.set(probeId, probe);
		const reserved: number[] = [];
		const handler = createVodInputPreviewProcessor({
			prisma: f.prisma as unknown as AppPrismaClient,
			browserFor: f.browserFor,
			workDir: directory,
			render: f.render,
			reserve: async (pixels, signal, work) => {
				reserved.push(pixels);
				return work(signal);
			},
		});
		await handler({ taskId: id });
		expect(f.task.status).toBe("SUCCEEDED");
		expect(reserved).toEqual([0]);
		expect(f.render).toHaveBeenCalledOnce();
	});
	it("rejects valid-shape v2 timeline tampering before rendering", async () => {
		const f = setup();
		const request: VodInputPreviewRequest = {
			kind: "PREVIEW",
			probeId,
			document: {
				schemaVersion: 2,
				id: randomUUID(),
				audioEnabled: false,
				durationMs: 1000,
				videoClips: [
					{
						id: randomUUID(),
						sourceKey: "a",
						startMs: 0,
						inMs: 0,
						outMs: 1000,
					},
				],
				audioClips: [],
			},
			range: { startMs: 0, durationMs: 1000 },
		};
		Object.assign(f.task, row(request));
		if (request.document.schemaVersion !== 2) throw new Error("Expected v2");
		f.task.request = {
			...request,
			document: { ...request.document, durationMs: 2000 },
		};
		await f.process({ taskId: id });
		expect(f.task.status).toBe("FAILED");
		expect(f.task.error).toMatchObject({ code: "INVALID_INTENT" });
		expect(f.render).not.toHaveBeenCalled();
	});
	it("probes once, persists narrow facts, and dedupes redelivery without GPU/LLM configuration", async () => {
		const f = setup();
		await f.process({ taskId: id });
		await f.process({ taskId: id });
		expect(f.task.status).toBe("SUCCEEDED");
		expect(f.task.result).toEqual({ sources: [facts] });
		expect(f.task.leaseToken).toBeNull();
		expect(f.probe).toHaveBeenCalledOnce();
		expect(f.render).not.toHaveBeenCalled();
	});
	it("does not create work or consume credentials while another lease is alive", async () => {
		const f = setup();
		Object.assign(f.task, {
			status: "RUNNING",
			leaseToken: randomUUID(),
			leaseUntil: new Date(Date.now() + 10_000),
		});
		expect(await f.process({ taskId: id })).toMatchObject({
			status: "LEASE_HELD",
		});
		expect(f.probe).not.toHaveBeenCalled();
		expect(f.browserFor).not.toHaveBeenCalled();
	});
	it("cancel and credential deletion prevent a result from being adopted", async () => {
		for (const mode of ["cancel", "credential"] as const) {
			const f = setup();
			f.probe.mockImplementation(async () => {
				if (mode === "cancel") f.task.cancelRequestedAt = new Date() as never;
				else f.prisma.credential.count.mockResolvedValue(0);
				return [facts];
			});
			await f.process({ taskId: id });
			expect(f.task.status).toBe(mode === "cancel" ? "CANCELED" : "FAILED");
			expect(f.task.result).toBeNull();
		}
	});
	it("an attempt that loses its lease cannot adopt output or remove a newer attempt directory", async () => {
		const f = setup();
		const probe = row({ kind: "PROBE", sources: [source] }, probeId);
		Object.assign(probe, { status: "SUCCEEDED", result: { sources: [facts] } });
		f.rows.set(probeId, probe);
		Object.assign(
			f.task,
			row({
				kind: "PREVIEW",
				probeId,
				document: {
					schemaVersion: 1,
					id: randomUUID(),
					audioEnabled: false,
					clips: [{ id: randomUUID(), sourceKey: "a", inMs: 0, outMs: 1000 }],
				},
				range: { startMs: 0, durationMs: 1000 },
			}),
		);
		const winnerToken = randomUUID();
		f.render.mockImplementation(async (input) => {
			await writeFile(join(input.directory, "preview.mp4"), "stale");
			Object.assign(f.task, {
				leaseToken: winnerToken,
				leaseUntil: new Date(Date.now() + 60_000),
			});
			const winnerDir = join(directory, org, id, winnerToken);
			await mkdir(winnerDir, { recursive: true });
			await writeFile(join(winnerDir, "preview.mp4"), "winner");
			return {
				path: join(input.directory, "preview.mp4"),
				size: 5,
				sha256: "a".repeat(64),
				durationMs: 1000,
				bytesRead: 80,
			};
		});
		await f.process({ taskId: id });
		expect(f.task.result).toBeNull();
		expect(f.task.leaseToken).toBe(winnerToken);
		expect(await readdir(join(directory, org, id))).toEqual([winnerToken]);
	});
	it("a preview cannot use expired or cross-organization probe facts", async () => {
		const f = setup();
		const probe = row({ kind: "PROBE", sources: [source] }, probeId);
		Object.assign(probe, {
			status: "SUCCEEDED",
			result: { sources: [facts] },
			organizationId: randomUUID(),
		});
		f.rows.set(probeId, probe);
		Object.assign(
			f.task,
			row({
				kind: "PREVIEW",
				probeId,
				document: {
					schemaVersion: 1,
					id: randomUUID(),
					audioEnabled: false,
					clips: [{ id: randomUUID(), sourceKey: "a", inMs: 0, outMs: 1000 }],
				},
				range: { startMs: 0, durationMs: 1000 },
			}),
		);
		await f.process({ taskId: id });
		expect(f.task.status).toBe("FAILED");
		expect(f.task.error).toMatchObject({ code: "PROBE_UNAVAILABLE" });
		expect(f.render).not.toHaveBeenCalled();
	});
});

it("CPU-only refuses saved preview/image jobs while keeping PROBE available", async ({
	onTestFinished,
}) => {
	vi.stubEnv("BITOVP_LOCAL_GPU_ENABLED", "false");
	onTestFinished(() => {
		vi.unstubAllEnvs();
	});
	const preview: VodInputPreviewRequest = {
		kind: "PREVIEW",
		probeId,
		document: {
			schemaVersion: 1,
			id,
			audioEnabled: false,
			clips: [{ id, sourceKey: "a", inMs: 0, outMs: 1000 }],
		},
		range: { startMs: 0, durationMs: 1000 },
	};
	for (const request of [imageIntent(), preview]) {
		const h = setup();
		Object.assign(h.task, row(request));
		await h.process({ taskId: id });
		expect(h.task).toMatchObject({
			status: "FAILED",
			error: { code: "LOCAL_GPU_DISABLED" },
		});
		expect(h.render).not.toHaveBeenCalled();
		expect(h.prepareImage).not.toHaveBeenCalled();
	}
	const p = setup();
	await p.process({ taskId: id });
	expect(p.probe).toHaveBeenCalledOnce();
	expect(p.task.status).toBe("SUCCEEDED");
});
