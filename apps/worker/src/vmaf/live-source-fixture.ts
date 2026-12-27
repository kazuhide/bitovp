import { createHash } from "node:crypto";
import {
	enumerateLiveCaptureTargets,
	historicalLiveChannelPlanSchema,
	liveOutputFingerprint,
	vmafSourceFor,
} from "@bitovp/core";
import {
	liveVmafPushProof,
	liveVmafSourceReceipt,
	type Prisma,
} from "@bitovp/db";

/** Capture the same bound values the Live result writer sends to PostgreSQL. */
export function recordLiveResults(rows: Record<string, unknown>[]) {
	return async (
		sql: TemplateStringsArray,
		id: string,
		vmafJobId: string,
		renditionRef: string,
		pooled: string,
		framesGzip: Uint8Array,
		provenance: string,
	) => {
		if (!sql.join("?").includes('INSERT INTO "VmafResult"'))
			throw new Error("Unexpected Live result SQL");
		rows.push({
			id,
			vmafJobId,
			renditionRef: JSON.parse(renditionRef),
			pooled: JSON.parse(pooled),
			framesGzip,
			provenance: JSON.parse(provenance),
		});
		return 1;
	};
}

export const LIVE_FIXTURE_FEEDER = "00000000-0000-4000-8000-0000000000f1";
/** Model one successful first push, followed by admission, before any re-air. */
export function liveSourceFixture({
	plan,
	bytes,
	run: runIdentity,
	protocol,
	loopProfile,
}: {
	plan: unknown;
	bytes: Buffer;
	run?: { id: string; seq: number; outputPrefix: string };
	protocol?: "SRT_CALLER" | "RTMP";
	loopProfile?: Record<string, unknown>;
}) {
	const now = Date.now();
	const at = (secondsAgo: number) => new Date(now - secondsAgo * 1000);
	const organizationId = "00000000-0000-4000-8000-0000000000d1";
	const liveChannelId = "00000000-0000-4000-8000-0000000000c1";
	const run: Parameters<typeof liveVmafSourceReceipt>[0]["run"] = {
		organizationId,
		liveChannelId,
		status: "RUNNING",
		bitmovinEncodingId: "encoder-A",
		encoderIp: "203.0.113.7",
		streamKey: "abcde",
		createdAt: at(200),
		originObservation: null,
		...(runIdentity ?? {
			id: "00000000-0000-4000-8000-0000000000e1",
			seq: 1,
			outputPrefix: "",
		}),
	};
	const feeder: Parameters<typeof liveVmafSourceReceipt>[1] = {
		id: LIVE_FIXTURE_FEEDER,
		organizationId,
		liveChannelId,
		liveChannelRunId: run.id,
		status: "PUSHING",
		protocol: protocol ?? "RTMP",
		target:
			protocol === "SRT_CALLER"
				? { host: run.encoderIp, port: 2088 }
				: { url: `rtmp://${run.encoderIp}/live`, streamKey: run.streamKey },
		playbackMode: "LOOP",
		ownerId: "worker-A",
		ownerLeaseAt: at(5),
		ownerGeneration: 1,
		publisherGeneration: 1,
		pid: 114,
		publisherClaimedAt: at(180),
		publisherReleasedAt: null,
		startedAt: at(177),
		stoppedAt: null,
		processGoneAt: null,
		commitAt: null,
		committedAt: null,
		sourceCredentialId: "00000000-0000-4000-8000-000000000001",
		sourceBucket: "src-bucket",
		sourceKey: "src/loop.mp4",
		sourceEtag: '"A-etag"',
		sourceVersionId: "A-version",
		sourceGeneration: null,
		sourceSize: BigInt(bytes.length),
		sourceSha256: createHash("sha256").update(bytes).digest("hex"),
		loopProfile: (loopProfile ?? null) as Prisma.JsonValue,
	};
	const attempt: Parameters<typeof liveVmafSourceReceipt>[2] = {
		id: "00000000-0000-4000-8000-0000000000f2",
		organizationId,
		liveChannelRunId: run.id,
		feederSessionId: feeder.id,
		ownerGeneration: 1,
		publisherGeneration: 1,
		attemptNo: 1,
		pid: feeder.pid,
		startedAt: at(179),
		processSpawnedAt: at(178),
		evidenceNotBefore: at(178),
		endedAt: null,
		providerStatus: "CONNECTED",
		providerAcceptedAt: at(155),
		providerSampleAt: at(160),
		sourceSha256: feeder.sourceSha256,
		codecDecision: {
			mode: "copy",
			reasons: [],
			normalise: (loopProfile?.normalise ?? null) as Prisma.JsonValue,
		},
	};
	function bindPush() {
		const loop =
			(feeder.loopProfile as { normalizer?: { loopSha256?: string } } | null)
				?.normalizer?.loopSha256 ?? null;
		if (!run.bitmovinEncodingId || !feeder.sourceSha256)
			throw Error("missing fixture push");
		(attempt.codecDecision as Record<string, unknown>).liveVmafPushV1 =
			liveVmafPushProof(
				feeder,
				run.bitmovinEncodingId,
				{
					size: Number(feeder.sourceSize),
					...(feeder.sourceEtag ? { etag: feeder.sourceEtag } : {}),
					...(feeder.sourceVersionId
						? { versionId: feeder.sourceVersionId }
						: {}),
					...(feeder.sourceGeneration
						? { generation: feeder.sourceGeneration }
						: {}),
				},
				feeder.sourceSha256,
				loop,
			);
	}
	bindPush();
	const channel = {
		id: liveChannelId,
		organizationId,
		status: "RUNNING",
		bitmovinEncodingId: run.bitmovinEncodingId,
		plan,
	};
	const kinds = (plan as { outputs?: { kind: string }[] } | null)?.outputs?.map(
		(o) => o.kind,
	);
	const output = {
		id: "00000000-0000-4000-8000-000000000002",
		organizationId,
		updatedAt: at(300),
		...(kinds?.includes("GENERIC_S3")
			? {
					provider: "GENERIC_S3" as const,
					config: { host: "origin-a.invalid" },
				}
			: kinds?.includes("AZURE")
				? {
						provider: "AZURE_BLOB" as const,
						config: { accountName: "originone" },
					}
				: { provider: "AWS_S3" as const, config: { region: "us-east-1" } }),
	};
	const credential = { findMany: async () => [output] };
	const receipt = () => {
		const parsed = historicalLiveChannelPlanSchema.safeParse(plan);
		const keys = new Set(
			parsed.success
				? enumerateLiveCaptureTargets(parsed.data).map((t) => t.outputKey)
				: [],
		);
		const outputs = parsed.success
			? parsed.data.outputs.flatMap((o) => {
					if (!keys.has(o.key)) return [];
					const location = vmafSourceFor(o);
					if (!location.streamable) return [];
					const fingerprint = liveOutputFingerprint(
						output,
						location.credentialId,
						location.bucket,
					);
					if (!fingerprint) throw Error("missing output in test fixture");
					return [{ outputKey: o.key, fingerprint }];
				})
			: [];
		return liveVmafSourceReceipt({ run, plan, outputs }, feeder, attempt);
	};
	const job = {
		organizationId,
		createdAt: at(10),
		params: {
			liveChannelId,
			liveChannelRunId: run.id,
			windowSeconds: 120,
			liveSource: receipt(),
		},
	};
	function stop() {
		Object.assign(feeder, {
			status: "STOPPED",
			pid: null,
			ownerId: null,
			ownerLeaseAt: null,
			stoppedAt: at(2),
			processGoneAt: at(2),
			publisherReleasedAt: at(2),
		});
		attempt.endedAt = at(3);
		run.status = "STOPPED";
	}
	return {
		run,
		feeder,
		attempt,
		channel,
		job,
		stop,
		receipt,
		bindPush,
		output,
		credential,
	};
}
