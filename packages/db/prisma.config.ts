import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { defineConfig } from "prisma/config";

// Prisma 6 stops loading package-local env files when a config is present.
// Keep the previous CLI defaults. Explicit process values take precedence.
for (const name of ["./.env", "./prisma/.env"]) {
	const file = new URL(name, import.meta.url);
	if (existsSync(file)) loadEnvFile(file);
}

// Prisma resolves the schema directory from the config file. Migrations
// remain next to the generator and datasource in prisma/schema.prisma.
export default defineConfig({ schema: "prisma" });
