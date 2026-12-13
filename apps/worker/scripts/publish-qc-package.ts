import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import {
	assertFileQcPackageReady,
	createPrismaClient,
	createTenantPrismaClient,
} from "@bitovp/db";
import {
	packageRequestSchema,
	publishPackage,
} from "../src/file-qc/package-publication";
import { createPackageStore } from "../src/file-qc/package-store";
import { FILE_QC_ALGORITHM_VERSION } from "../src/file-qc/worker";

async function main() {
	const [action, file, ...rest] = process.argv.slice(2);
	if (
		(action !== "--check" && action !== "--publish") ||
		!file ||
		rest.length
	) {
		console.error(
			"Usage: tsx scripts/publish-qc-package.ts (--check|--publish) package.json",
		);
		process.exitCode = 2;
		return;
	}
	const config = resolve(file);
	const metadata = await stat(config);
	if (!metadata.isFile() || metadata.size > 65536) throw new Error();
	const input = packageRequestSchema.parse(
		JSON.parse(await readFile(config, "utf8")),
	);
	const url = process.env.DATABASE_URL;
	if (!url) throw new Error();
	const db = createPrismaClient(url);
	try {
		const prisma = createTenantPrismaClient(db, input.organizationId);
		const result = await publishPackage(
			config,
			input,
			(items) =>
				assertFileQcPackageReady(
					prisma,
					input.referenceId,
					items,
					FILE_QC_ALGORITHM_VERSION,
				),
			action === "--publish" ? createPackageStore : undefined,
		);
		console.log(JSON.stringify(result));
	} finally {
		await db.$disconnect();
	}
}
main().catch(() => {
	// SDK errors may contain signed URLs or object metadata.
	console.error(
		"QC package did not complete. Check the request, source tracks, QC reports, runtime role and destination. Inspect private partial uploads before retrying.",
	);
	process.exitCode = 1;
});
