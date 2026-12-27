import { createHash, randomUUID } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import {
	liveFrameDigest,
	liveScoringOf,
	matchesLiveSummary,
	scoreLiveFrames,
	type VmafFrame,
} from "@bitovp/core";
import { createPrismaClient, createTenantPrismaClient } from "@bitovp/db";
import { expect, it } from "vitest";
import { insertLiveResult } from "./live-result";

const adminUrl = process.env.BITOVP_TENANT_TEST_ADMIN_URL;
const appUrl = process.env.BITOVP_TENANT_TEST_APP_URL;

it.runIf(Boolean(adminUrl && appUrl))(
	"preserves the exact Live score and both frame digests across a tenant-scoped PostgreSQL round trip",
	async () => {
		for (const url of [adminUrl, appUrl]) {
			const database = new URL(url ?? "");
			expect(database.hostname).toBe("127.0.0.1");
			expect(database.pathname).toMatch(/^\/bitovp_integration_[a-f0-9]{32}$/);
		}
		const frames = [95, 0, 93].map((vmaf, frameNum) => ({ frameNum, vmaf }));
		const framesGzip = gzipSync(JSON.stringify(frames));
		const { scoring, pooled } = scoreLiveFrames({
			frames,
			framesGzipSha256: createHash("sha256").update(framesGzip).digest("hex"),
			stride: 1,
			masked: [false, false, false],
			aligned: [true, true, true],
			window: {
				comparable: true,
				disjoint: false,
				include: [true, true, true],
				commonSeconds: 0.1,
				reasons: [],
			},
		});
		if (!pooled) throw Error("Expected an accepted Live measurement");
		// The old JSON write rounded this to 62.66666666666666, invalidating
		// the summary even though the accepted frames were unchanged.
		expect(pooled.mean).toBe(62.666666666666664);
		expect(scoring.status).toBe("comparable");
		const admin = createPrismaClient(adminUrl);
		const runtime = createPrismaClient(appUrl);
		const org = randomUUID();
		const other = randomUUID();
		const db = createTenantPrismaClient(runtime, org);
		const foreign = createTenantPrismaClient(runtime, other);
		try {
			await admin.organization.createMany({
				data: [org, other].map((id) => ({ id, name: "Live score", slug: id })),
			});
			const job = await db.vmafJob.create({
				data: { mode: "LIVE", status: "RUNNING", model: "vmaf_v0.6.1" },
			});
			const data = {
				vmafJobId: job.id,
				renditionRef: { label: "Live 'A'", bitrate: 500000 },
				pooled: { ...pooled, live: { scoring } },
				provenance: { rowEvidence: { fps: 30000 / 1001 } },
				framesGzip,
			};
			await insertLiveResult(db, data);
			const where = { vmafJobId: job.id };
			const row = await db.vmafResult.findFirstOrThrow({ where });
			expect(row.organizationId).toBe(org);
			expect(row.renditionRef).toEqual(data.renditionRef);
			expect(row.provenance).toEqual(data.provenance);
			const receipt = liveScoringOf(row.pooled);
			if (!receipt || !row.framesGzip)
				throw Error("Missing persisted evidence");
			const { live, ...metrics } = row.pooled as unknown as typeof data.pooled;
			expect(metrics.mean).toBe(pooled.mean);
			expect(metrics).toEqual(pooled);
			expect(live.scoring).toEqual(scoring);
			expect(matchesLiveSummary(receipt, metrics)).toBe(true);
			expect(Buffer.from(row.framesGzip)).toEqual(framesGzip);
			const decoded: VmafFrame[] = JSON.parse(
				gunzipSync(row.framesGzip).toString(),
			);
			expect(decoded).toEqual(frames);
			const digest = liveFrameDigest();
			for (const frame of decoded) digest.observe(frame);
			expect(digest.finish()).toBe(receipt.framesSha256);
			// Match the paginated API, which reads a database-side checksum.
			const checksums = await db.$queryRaw<{ digest: string }[]>`
				SELECT encode(sha256("framesGzip"), 'hex') AS digest
				FROM "VmafResult" WHERE "vmafJobId" = ${job.id}::uuid`;
			expect(checksums).toEqual([{ digest: receipt.framesGzipSha256 }]);
			expect(await foreign.vmafResult.count({ where })).toBe(0);
			await expect(insertLiveResult(foreign, data)).rejects.toThrow();
			expect(await db.vmafResult.count({ where })).toBe(1);
		} finally {
			try {
				const ids = [org, other];
				await admin.vmafJob.deleteMany({
					where: { organizationId: { in: ids } },
				});
				await admin.organization.deleteMany({ where: { id: { in: ids } } });
			} finally {
				await Promise.all([admin.$disconnect(), runtime.$disconnect()]);
			}
		}
	},
);
