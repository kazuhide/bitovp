import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The CLI accepts this directory for both one-file releases and domain files.
 * Resolve from the checkout owning this module, never the caller's cwd. */
export const prismaDirectory = join(import.meta.dirname, "../prisma");

export function prismaSchemaFiles(directory = prismaDirectory) {
	const files = readdirSync(directory, { recursive: true, encoding: "utf8" })
		.filter((path) => path.endsWith(".prisma"))
		.sort();
	if (!files.includes("schema.prisma"))
		throw new Error("Missing root Prisma schema");
	return ["schema.prisma", ...files.filter((path) => path !== "schema.prisma")];
}

/** Text-based guards read every source even before client regeneration. */
export function readPrismaSchema(directory = prismaDirectory) {
	return prismaSchemaFiles(directory)
		.map((file) => readFileSync(join(directory, file), "utf8"))
		.join("\n");
}
