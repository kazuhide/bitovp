// Evaluated by Node in the deployed Worker image, including after the
// long-running services exit. Never start the Worker or use its admin role.
import { createRequire } from "node:module";

const { createPrismaClient, readResetRtmpArchives } = createRequire(
	import.meta.url,
)("@bitovp/db");
const prisma = createPrismaClient(process.env.DATABASE_URL);
try {
	let remaining = 0;
	for (const { id } of await prisma.organization.findMany({
		select: { id: true },
	})) {
		remaining += await prisma.$transaction(
			async (tx) => {
				await tx.$executeRaw`SET TRANSACTION READ ONLY`;
				await tx.$queryRaw`SELECT set_config('bitovp.organization_id', ${id}, true)`;
				const inventory = await readResetRtmpArchives(tx);
				return inventory.pointers.length + inventory.incomplete.length;
			},
			{ timeout: 12000 },
		);
	}
	console.log(JSON.stringify({ remaining }));
} catch {
	console.error("Unable to establish the live encoder inventory");
	process.exitCode = 1;
} finally {
	await prisma.$disconnect();
}
