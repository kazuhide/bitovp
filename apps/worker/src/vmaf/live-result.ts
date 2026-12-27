import { randomUUID } from "node:crypto";
import type { AppPrismaClient, Prisma } from "@bitovp/db";

type LiveResult = {
	vmafJobId: string;
	renditionRef: Prisma.InputJsonValue;
	pooled: Prisma.InputJsonValue;
	framesGzip: Uint8Array;
	provenance: Prisma.InputJsonValue;
};

/**
 * Prisma's nested JSON write can round a JS double by one ULP (e.g. 188/3).
 * That changes the digest and invalidates a genuine score. Bind JSON text so
 * PostgreSQL parses the same decimal representation used by the scorer.
 * Use one insert on the tenant client, retaining the scoped organization
 * default, FK and row policies. Never publish a partially written result.
 */
export async function insertLiveResult(
	prisma: AppPrismaClient,
	data: LiveResult,
) {
	const written = await prisma.$executeRaw`
		INSERT INTO "VmafResult" (id, "vmafJobId", "renditionRef", pooled, "framesGzip", provenance)
		VALUES (${randomUUID()}::uuid, ${data.vmafJobId}::uuid,
			${JSON.stringify(data.renditionRef)}::jsonb, ${JSON.stringify(data.pooled)}::jsonb,
			${data.framesGzip}, ${JSON.stringify(data.provenance)}::jsonb)
	`;
	if (written !== 1) throw new Error("Live VMAF result was not persisted");
}
