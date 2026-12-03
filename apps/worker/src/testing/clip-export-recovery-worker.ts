import { createPrismaClient, createTenantPrismaClient } from "@bitovp/db";
import { createS3Browser } from "@bitovp/storage";
import { createLibraryEditingSweep } from "../library-editing/sweep";

// A single production sweep in a real process. The parent owns the fixture and
// interrupts this process at the storage boundary, without a shipping failpoint.
async function main() {
	const { databaseUrl, endpoint, organizationId, credentialId, now } =
		JSON.parse(process.env.BITOVP_CLIP_RECOVERY_WORKER ?? "{}") as {
			databaseUrl: string;
			endpoint: string;
			organizationId: string;
			credentialId: string;
			now: string;
		};
	const database = new URL(databaseUrl);
	const instant = new Date(now);
	if (
		process.env.NODE_ENV !== "test" ||
		database.protocol !== "postgresql:" ||
		database.hostname !== "127.0.0.1" ||
		!/^\/bitovp_integration_[a-f0-9]{32}$/.test(database.pathname) ||
		!/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint) ||
		!Number.isFinite(instant.getTime())
	)
		throw Error("Clip recovery worker requires private loopback fixtures");

	const controller = new AbortController();
	const stop = () => controller.abort();
	process.once("disconnect", stop);
	process.once("SIGTERM", stop);
	const runtime = createPrismaClient(databaseUrl);
	try {
		const prisma = createTenantPrismaClient(runtime, organizationId);
		const sweep = createLibraryEditingSweep({
			prisma,
			canClaim: async (id) => id === organizationId,
			now: () => instant,
			signal: controller.signal,
			browserFor: async (id) => {
				if (id !== credentialId) throw Error("Unexpected fixture credential");
				return createS3Browser({
					endpoint,
					region: "us-east-1",
					credentials: {
						accessKeyId: "clip-fixture",
						secretAccessKey: "clip-fixture-secret",
					},
					readTimeoutMs: 45_000,
				});
			},
		});
		await sweep();
	} finally {
		process.off("disconnect", stop);
		process.off("SIGTERM", stop);
		await runtime.$disconnect();
		if (process.connected) process.disconnect?.();
	}
}

main().catch(() => {
	console.error("The clip recovery sweep failed.");
	process.exitCode = 1;
});
