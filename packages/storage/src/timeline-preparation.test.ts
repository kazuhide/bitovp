import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { type EncodingPlan, encodingPlanSchema } from "@bitovp/core";
import {
	type VodInputTimelineSource,
	type VodInputTimelineSourceFacts,
	vodInputTimelinePrepareRequestSchema,
} from "@bitovp/core/vod-input-timeline";
import {
	applyPreparedVodInputTimeline,
	buildPlan,
	DEFAULT_WIZARD_STATE,
	type WizardState,
} from "@bitovp/core/wizard";
import { describe, expect, it, vi } from "vitest";
import {
	type TimelinePreparationRow,
	verifyInputTimelinePreparation,
	verifyTimelineObjectDigest,
} from "./timeline-preparation";
import type { ObjectIdentity, ObjectStorageBrowser } from "./types";

function requestDigest(request: unknown) {
	return createHash("sha256").update(JSON.stringify(request)).digest("hex");
}

function verifier(
	row: TimelinePreparationRow,
	probe: TimelinePreparationRow,
	plan: EncodingPlan,
	browser: ObjectStorageBrowser,
) {
	const tasks = new Map([
		[row.id, row],
		[probe.id, probe],
	]);
	const { organizationId } = row;
	return (allowExpired = false) =>
		verifyInputTimelinePreparation({
			plan,
			organizationId,
			allowExpired,
			findTask: async (id) => tasks.get(id) ?? null,
			providerFor: async () => "AWS_S3",
			browserFor: async () => browser,
			signal: new AbortController().signal,
		});
}

const sourceIdentity = (objectKey: string) => ({
	size: 8,
	etag: `${objectKey}-v1`,
});

function testStorage() {
	const org = randomUUID(),
		taskId = randomUUID(),
		probeId = randomUUID(),
		credentialId = randomUUID();
	const bytes = Buffer.from("verified prepared program"),
		sha256 = createHash("sha256").update(bytes).digest("hex");
	const key = `edits/bitovp-generated-inputs/${org}/${taskId}/${randomUUID()}.mp4`;
	const source = {
		key: "source",
		credentialId,
		bucket: "input",
		objectKey: "a.mp4",
	};
	const output = {
		credentialId: randomUUID(),
		bucket: "output",
		prefix: "edits/",
	};
	const outputHead: ObjectIdentity = { size: bytes.length, etag: "output-v1" };
	const browser = {
		listBuckets: async () => [],
		listObjects: async () => ({ objects: [], prefixes: [] }),
		dispose: vi.fn(),
		headObject: vi.fn(
			async ({ key: readKey }: { key: string }): Promise<ObjectIdentity> =>
				readKey === key ? { ...outputHead } : sourceIdentity(readKey),
		),
		getObject: vi.fn(async () => Readable.from([bytes])),
	} satisfies ObjectStorageBrowser;
	function tasks(
		request: unknown,
		result: unknown,
		sources: VodInputTimelineSource[],
		facts: VodInputTimelineSourceFacts[],
	) {
		const row: TimelinePreparationRow = {
			id: taskId,
			probeId,
			organizationId: org,
			kind: "TIMELINE_PREPARE",
			status: "SUCCEEDED",
			request,
			requestHash: requestDigest(request),
			result,
			cancelRequestedAt: null,
			expiresAt: new Date("2099-01-01"),
		};
		const probeRequest = { kind: "PROBE", sources };
		const probe: TimelinePreparationRow = {
			...row,
			id: probeId,
			probeId: null,
			kind: "PROBE",
			request: probeRequest,
			requestHash: requestDigest(probeRequest),
			result: { sources: facts },
		};
		return { row, probe };
	}
	return {
		tasks,
		probeId,
		taskId,
		output,
		outputHead,
		source,
		key,
		sha256,
		bytes,
		browser,
	};
}

function fixture() {
	const storage = testStorage();
	const { probeId, output, outputHead, source, key, sha256 } = storage;
	const facts = {
		key: source.key,
		durationMs: 1000,
		video: { width: 960, height: 540, streamIndex: 0 },
		audio: null,
		identity: sourceIdentity(source.objectKey),
	};
	const request = {
		kind: "TIMELINE_PREPARE",
		probeId,
		document: {
			schemaVersion: 1,
			id: randomUUID(),
			audioEnabled: false,
			clips: [
				{ id: randomUUID(), sourceKey: source.key, inMs: 0, outMs: 1000 },
			],
		},
		output,
	};
	const { credentialId, bucket } = output;
	const preparation = {
		source: { key: "prepared", credentialId, bucket, objectKey: key },
		facts: { ...facts, key: "prepared", identity: { ...outputHead } },
		sha256,
		durationMs: 1000,
		profile: "H264_CRF12_AAC320_SDR8_V1",
	};
	const { row, probe } = storage.tasks(
		request,
		{ preparation },
		[source],
		[facts],
	);
	const base = JSON.parse(
		readFileSync(
			new URL(
				"../../core/src/plan/__fixtures__/fixed-bitrate-dash-hls-streamcondition-on-aws.plan.json",
				import.meta.url,
			),
			"utf8",
		),
	);
	const plan = encodingPlanSchema.parse({
		...base,
		inputs: [{ key: "main", kind: "S3", credentialId, bucket: "output" }],
		ingest: [
			{
				key: "prepared",
				selectionMode: "AUTO",
				inputKey: "main",
				inputPath: key,
			},
		],
		renditions: base.renditions.map((rendition: object) => ({
			...rendition,
			ingestKey: "prepared",
		})),
		inputTimelinePreparation: { taskId: row.id, requestHash: row.requestHash },
	});
	return {
		...storage,
		row,
		probe,
		plan,
		verify: verifier(row, probe, plan, storage.browser),
	};
}

function cloudFixture(gaps = true) {
	const storage = testStorage();
	const { taskId, probeId, source, key, sha256, output, outputHead } = storage;
	const sources = [source, { ...source, key: "sound", objectKey: "b.mp4" }];
	const clip = (sourceKey: string, startMs: number, outMs: number) => ({
		id: randomUUID(),
		sourceKey,
		startMs,
		inMs: startMs,
		outMs,
	});
	const document = {
		schemaVersion: 2 as const,
		id: randomUUID(),
		audioEnabled: true,
		durationMs: 12000,
		videoClips: [
			clip(source.key, 0, 4000),
			clip(source.key, gaps ? 6000 : 4000, 12000),
		],
		audioClips: [
			clip("sound", 0, 6000),
			clip("sound", gaps ? 8000 : 6000, 12000),
		],
	};
	const facts = (key: string, identity: ObjectIdentity) => ({
		key,
		durationMs: 12000,
		video: {
			streamIndex: 0,
			width: 640,
			height: 360,
			frameRate: { num: 24, den: 1 },
			displayAspectRatio: { num: 16, den: 9 },
			colorSpace: "bt709",
			pixelFormat: "yuv420p",
			durationMs: 12000,
		},
		audio: {
			streamIndex: 1,
			sampleRate: 48000,
			channels: 2,
			durationMs: 12000,
		},
		identity,
	});
	const sourceFacts = sources.map(({ key, objectKey }) =>
		facts(key, sourceIdentity(objectKey)),
	);
	const request = vodInputTimelinePrepareRequestSchema.parse({
		kind: "TIMELINE_PREPARE",
		probeId,
		mode: "CLOUD_CONCATENATION",
		document,
		output,
	});
	const fillerKey = `prepared_${taskId.replaceAll("-", "")}`;
	const filler = {
		source: {
			key: fillerKey,
			credentialId: output.credentialId,
			bucket: output.bucket,
			objectKey: key,
		},
		facts: facts(fillerKey, { ...outputHead }),
		durationMs: 12000,
		sha256,
	};
	const result = { cloudConcatenation: gaps ? { filler } : {} };
	const { row, probe } = storage.tasks(request, result, sources, sourceFacts);
	const wizard: WizardState = {
		...DEFAULT_WIZARD_STATE,
		name: "Verified cloud AV edit",
		accountId: randomUUID(),
		encoderVersion: "3.0.0",
		inputTimeline: document,
		inputFiles: sources.map(({ key, credentialId, bucket, objectKey }) => ({
			key,
			inputKey: "main",
			kind: "S3",
			credentialId,
			bucket,
			path: objectKey,
		})),
		output: {
			...DEFAULT_WIZARD_STATE.output,
			credentialId: output.credentialId,
			bucket: output.bucket,
			basePath: output.prefix,
		},
		videos: [
			{
				codec: "H264",
				height: 360,
				bitrate: 400000,
				muxing: {
					kind: "MP4",
					filename: "sequence.mp4",
					muxedAudioKeys: ["a128"],
				},
			},
		],
		audios: [
			{
				codec: "AAC",
				bitrate: 128000,
				rate: 48000,
				channelLayout: "CL_STEREO",
				muxing: { ownContainer: false },
			},
		],
		manifests: { hls: false, dash: false },
	};
	const plan = encodingPlanSchema.parse(
		buildPlan(
			applyPreparedVodInputTimeline(wizard, {
				id: row.id,
				kind: "TIMELINE_PREPARE",
				status: "SUCCEEDED",
				stage: "READY",
				createdAt: new Date().toISOString(),
				expiresAt: row.expiresAt.toISOString(),
				requestHash: row.requestHash,
				result,
			}),
		),
	);
	const { inputTimelinePreparation: ref } = plan;
	const trim = plan.trimmingStreams[0],
		ingest = plan.ingest[0];
	const [picture, sound] = sourceFacts;
	if (!ref || !picture || !sound || !ingest || trim?.kind !== "TIME_BASED")
		throw new Error("Expected a prepared cloud graph");
	return {
		...storage,
		plan,
		ref,
		trim,
		ingest,
		row,
		probe,
		filler,
		picture,
		sound,
		verify: verifier(row, probe, plan, storage.browser),
	};
}

describe("prepared input admission before queue/provider", () => {
	it("admits only an owned, byte-verified single shared ingest", async () => {
		const f = fixture();
		await f.verify();
		expect(f.browser.getObject).toHaveBeenCalledOnce();
	});
	it.each([
		"tenant",
		"request",
		"source",
		"output",
		"rendition",
		"graph",
		"expired",
	])("refuses changed %s evidence", async (change) => {
		const f = fixture();
		if (change === "tenant") f.row.organizationId = randomUUID();
		if (change === "request")
			(
				f.row.request as { document: { audioEnabled: boolean } }
			).document.audioEnabled = true;
		if (change === "source") {
			const source = (
				f.probe.result as { sources: { identity: { etag: string } }[] }
			).sources[0];
			if (!source) throw new Error("Expected source fixture");
			source.identity.etag = "changed";
		}
		if (change === "output")
			f.browser.getObject.mockImplementation(async () =>
				Readable.from([Buffer.from("wrong")]),
			);
		if (change === "rendition") {
			const rendition = f.plan.renditions[0];
			if (!rendition) throw new Error("Expected rendition fixture");
			rendition.ingestKey = "other";
		}
		if (change === "graph") {
			const ingest = f.plan.ingest[0];
			if (!ingest) throw new Error("Expected ingest fixture");
			f.plan.ingest.push({ ...ingest, key: "other" });
		}
		if (change === "expired") f.row.expiresAt = new Date(0);
		await expect(f.verify()).rejects.toThrow();
	});
	it.each([
		"task id",
		"probe link",
		"probe id",
		"probe digest",
		"expired probe",
		"duplicate facts",
	])("rejects a stale or ambiguous %s before reading objects", async (change) => {
		const f = fixture();
		if (change === "task id") f.row.id = randomUUID();
		if (change === "probe link") f.row.probeId = randomUUID();
		if (change === "probe id") f.probe.id = randomUUID();
		if (change === "probe digest") f.probe.requestHash = "b".repeat(64);
		if (change === "expired probe") f.probe.expiresAt = new Date(0);
		if (change === "duplicate facts") {
			const { sources } = f.probe.result as { sources: unknown[] };
			sources.push(sources[0]);
		}
		await expect(f.verify()).rejects.toThrow("INPUT_PREPARATION_INVALID");
		expect(f.browser.headObject).not.toHaveBeenCalled();
	});
	it("refuses an unused HDR10+ input even when all renditions consume the verified prepared program", async () => {
		const f = fixture();
		f.plan.hdr10PlusStreams.push({
			key: "unprepared",
			inputKey: "main",
			videoInputPath: "masters/picture.mxf",
			metadataInputPath: "masters/picture.json",
			selectionMode: "AUTO",
		});
		await expect(f.verify()).rejects.toThrow("INPUT_PREPARATION_INVALID");
		expect(f.browser.headObject).not.toHaveBeenCalled();
		expect(f.browser.getObject).not.toHaveBeenCalled();
	});
	it("rejects a separate caption reader before opening the verified prepared object", async () => {
		const f = fixture();
		f.plan.captionStreams.push({
			key: "stale",
			kind: "CEA608",
			channel: "CC1",
			inputKey: "main",
			inputPath: "another.mov",
		});
		await expect(f.verify()).rejects.toThrow("INPUT_PREPARATION_INVALID");
		expect(f.browser.headObject).not.toHaveBeenCalled();
	});
	it("rejects a short clean read despite unchanged storage headers", async () => {
		const f = fixture();
		f.browser.getObject.mockImplementation(async () =>
			Readable.from([f.bytes.subarray(0, 3)]),
		);
		await expect(f.verify()).rejects.toThrow("PREPARATION_OUTPUT_UNVERIFIED");
	});
	it("cancels a pending storage read and destroys a stream that arrives late", async () => {
		let resolve!: (stream: Readable) => void;
		const browser = {
			listBuckets: async () => [],
			listObjects: async () => ({ objects: [], prefixes: [] }),
			getObject: () =>
				new Promise<Readable>((done) => {
					resolve = done;
				}),
		} satisfies ObjectStorageBrowser;
		const controller = new AbortController();
		const pending = verifyTimelineObjectDigest({
			browser,
			bucket: "output",
			key: "x",
			identity: { size: 1, etag: "v1" },
			sha256: "a".repeat(64),
			signal: controller.signal,
		}).then(
			() => "success",
			() => "canceled",
		);
		controller.abort();
		const result = await Promise.race([
			pending,
			new Promise<string>((done) => setTimeout(() => done("stalled"), 20)),
		]);
		const late = Readable.from([Buffer.from("x")]);
		resolve(late);
		await pending;
		expect(result).toBe("canceled");
		expect(late.destroyed).toBe(true);
	});
});

describe("cloud AV timeline admission", () => {
	it.each([
		true,
		false,
	])("checks both original objects and only a required shared filler (gaps %s)", async (gaps) => {
		const f = cloudFixture(gaps);
		expect(f.ref.mode).toBe("CLOUD_CONCATENATION");
		expect(f.plan.concatenationStreams).toHaveLength(2);
		// A suspended S3 bucket can return a literal null version on HEAD.
		f.outputHead.versionId = "null";
		await f.verify();
		const key = f.filler.source.objectKey;
		expect(f.browser.headObject.mock.calls.map(([head]) => head.key)).toEqual([
			"a.mp4",
			"b.mp4",
			...(gaps ? [key, key] : []),
		]);
		expect(f.browser.getObject).toHaveBeenCalledTimes(gaps ? 1 : 0);
		if (gaps)
			expect(f.browser.getObject).toHaveBeenCalledWith({
				bucket: "output",
				key,
				expect: f.outputHead,
				range: { start: 0, end: f.bytes.length - 1 },
			});
		expect(f.browser.dispose).toHaveBeenCalledOnce();
	});

	it("checks the immutable filler version twice without downloading it", async () => {
		const f = cloudFixture();
		f.outputHead.versionId = f.filler.facts.identity.versionId = "v1";
		await f.verify();
		expect(f.browser.headObject).toHaveBeenCalledTimes(4);
		expect(f.browser.getObject).not.toHaveBeenCalled();
		f.outputHead.versionId = "v2";
		await expect(f.verify(true)).rejects.toThrow("INPUT_PREPARATION_INVALID");
		expect(f.browser.headObject).toHaveBeenCalledTimes(7);
	});

	it("refuses to reinterpret an existing baked request as cloud media", async () => {
		const f = fixture();
		const ref = f.plan.inputTimelinePreparation;
		if (!ref) throw new Error("Missing fixture reference");
		ref.mode = "CLOUD_CONCATENATION";
		await expect(f.verify()).rejects.toThrow("INPUT_PREPARATION_INVALID");
		expect(f.browser.headObject).not.toHaveBeenCalled();
	});

	it("refuses unnecessary filler even with a complete gap-free graph", async () => {
		const f = cloudFixture(false);
		f.row.result = { cloudConcatenation: { filler: f.filler } };
		await expect(f.verify()).rejects.toThrow("INPUT_PREPARATION_INVALID");
		expect(f.browser.headObject).not.toHaveBeenCalled();
	});

	const changes: Record<string, (f: ReturnType<typeof cloudFixture>) => void> =
		{
			"missing mode": ({ ref }) => {
				delete ref.mode;
			},
			"missing filler": ({ row }) => {
				row.result = { cloudConcatenation: {} };
			},
			"baked receipt": ({ row, filler }) => {
				row.result = {
					preparation: { ...filler, profile: "H264_CRF12_AAC320_SDR8_V1" },
				};
			},
			"mixed receipt": ({ row, filler, picture }) => {
				row.result = { cloudConcatenation: { filler }, sources: [picture] };
			},
			"filler credential": ({ filler }) => {
				filler.source.credentialId = randomUUID();
			},
			"filler bucket": ({ filler }) => {
				filler.source.bucket = "other";
			},
			"filler owned by another task even when the plan agrees": ({
				row,
				filler,
				plan,
			}) => {
				const original = filler.source.objectKey;
				filler.source.objectKey = original.replace(row.id, randomUUID());
				for (const ingest of plan.ingest)
					if (ingest.inputPath === original)
						ingest.inputPath = filler.source.objectKey;
			},
			"filler key": ({ filler }) => {
				filler.source.key = filler.facts.key = "other";
			},
			"filler identity": ({ filler }) => {
				delete filler.facts.identity.etag;
			},
			"oversized filler": ({ filler }) => {
				filler.facts.identity.size = 64 * 1024 ** 2 + 1;
			},
			"filler duration": ({ filler }) => {
				filler.durationMs -= 1000;
			},
			"short filler audio": ({ filler }) => {
				filler.facts.audio.durationMs = 2000;
			},
			"wrong filler geometry": ({ filler }) => {
				filler.facts.video.width = 320;
			},
			"unknown source identity": ({ picture }) => {
				picture.identity = { size: 8, versionId: "null" };
			},
			"cross-tenant probe": ({ probe }) => {
				probe.organizationId = randomUUID();
			},
			"canceled probe": ({ probe }) => {
				probe.cancelRequestedAt = new Date();
			},
			"duplicate source key": ({ picture, sound }) => {
				sound.key = picture.key;
			},
			"short source audio": ({ sound }) => {
				sound.audio.durationMs = 1000;
			},
			"source alias": ({ ingest }) => {
				ingest.inputPath = "other.mp4";
			},
			"unused but provisioned provider kind": ({ plan, ingest }) => {
				const input = plan.inputs.find((row) => row.key === ingest.inputKey);
				if (input?.kind !== "S3") throw new Error("fixture");
				plan.inputs.push({ ...input, key: "other", kind: "GENERIC_S3" });
			},
			"source provider kind": ({ plan }) => {
				const input = plan.inputs.find((row) => row.key === "main");
				if (input?.kind !== "S3") throw new Error("fixture");
				Object.assign(input, { kind: "GENERIC_S3" });
			},
			"filler provider kind": ({ plan, filler }) => {
				const input = plan.inputs.find((row) => row.key === filler.source.key);
				if (input?.kind !== "S3") throw new Error("fixture");
				Object.assign(input, { kind: "GCS" });
			},
			"stream position": ({ ingest }) => {
				ingest.position = 5;
			},
			"changed trim": ({ trim }) => {
				trim.offset = 1;
			},
			"unqualified encoder version": ({ plan }) => {
				plan.bitmovin.encoderVersion = "STABLE";
			},
		};
	it.each(
		Object.entries(changes),
	)("rejects %s before storage access, even on rerun", async (_change, mutate) => {
		const f = cloudFixture();
		mutate(f);
		await expect(f.verify(true)).rejects.toThrow("INPUT_PREPARATION_INVALID");
		expect(f.browser.headObject).not.toHaveBeenCalled();
	});

	it("allows expired receipts only for replay and rechecks original versions", async () => {
		const f = cloudFixture();
		f.row.expiresAt = f.probe.expiresAt = new Date(0);
		await expect(f.verify()).rejects.toThrow("INPUT_PREPARATION_INVALID");
		await f.verify(true);
		f.sound.identity.etag = "old";
		await expect(f.verify(true)).rejects.toThrow("INPUT_PREPARATION_INVALID");
		expect(f.browser.getObject).toHaveBeenCalledOnce();
	});

	it("rejects changed filler bytes behind identical ETag and size", async () => {
		const f = cloudFixture();
		f.browser.getObject.mockImplementation(async () =>
			Readable.from([Buffer.alloc(f.bytes.length)]),
		);
		await expect(f.verify(true)).rejects.toThrow(
			"PREPARATION_OUTPUT_UNVERIFIED",
		);
		expect(f.browser.dispose).toHaveBeenCalledOnce();
	});

	it("rejects filler replaced after the conditional reread", async () => {
		const f = cloudFixture();
		f.browser.getObject.mockImplementation(async () => {
			f.browser.headObject.mockResolvedValueOnce({
				size: f.bytes.length,
				etag: "new",
			});
			return Readable.from([f.bytes]);
		});
		await expect(f.verify(true)).rejects.toThrow("INPUT_PREPARATION_INVALID");
		expect(f.browser.getObject).toHaveBeenCalledOnce();
	});
});
