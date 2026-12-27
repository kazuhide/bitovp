import { createHash } from "node:crypto";
import { liveVmafSourceReceipt, type Prisma } from "@bitovp/db";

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
		createdAt: at(200),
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
	const channel = {
		id: liveChannelId,
		organizationId,
		status: "RUNNING",
		bitmovinEncodingId: run.bitmovinEncodingId,
		plan,
	};
	const receipt = () => liveVmafSourceReceipt({ run, plan }, feeder, attempt);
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
	return { run, feeder, attempt, channel, job, stop, receipt };
}
