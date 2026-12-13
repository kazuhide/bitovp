import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { defineConfig } from "prisma/config";

// Prisma 6 stops loading package-local env files when a config is present.
// Resolve both snapshots before changing process.env so the first file cannot
// masquerade as a URL explicitly supplied by the migration wrapper.
const defaults = new Map<string, string>();
for (const path of ["./.env", "./prisma/.env"]) {
	const file = new URL(path, import.meta.url);
	if (!existsSync(file)) continue;
	for (const [key, value] of Object.entries(
		parseEnv(readFileSync(file, "utf8")),
	)) {
		if (process.env[key] !== undefined || value === undefined) continue;
		const previous = defaults.get(key);
		if (previous === undefined) defaults.set(key, value);
		else if (key === "DATABASE_URL" && previous !== value)
			throw new Error(
				"Conflicting DATABASE_URL in packages/db/.env and packages/db/prisma/.env. Choose one database or supply DATABASE_URL explicitly.",
			);
	}
}
for (const [key, value] of defaults) process.env[key] = value;

// Prisma resolves the schema directory from the config file. Migrations
// remain next to the generator and datasource in prisma/schema.prisma.
export default defineConfig({ schema: "prisma" });
