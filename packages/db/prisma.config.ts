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
	const parsed = parseEnv(readFileSync(file, "utf8"));
	// Prisma 6 expands braced references, including forward references
	// in this file. Bare dollars and escaped references remain literal.
	const resolving = new Set<string>();
	const resolved = new Map<string, string>();
	function expand(key: string): string {
		const prior = resolved.get(key);
		if (prior !== undefined) return prior;
		// As in the CLI, inherit an explicit process value first. The file
		// declaring a URL supplies its own helpers. Use an earlier file only
		// for absent helpers, keeping already-expanded literals unchanged.
		if (!Object.hasOwn(process.env, key) && !Object.hasOwn(parsed, key))
			return defaults.get(key) ?? "";
		if (resolving.has(key))
			throw new Error("Circular Prisma environment reference");
		resolving.add(key);
		const raw = Object.hasOwn(process.env, key)
			? process.env[key]
			: parsed[key];
		const result = (raw ?? "").replace(
			/(\\)?\$\{([a-zA-Z0-9_]+)\}/g,
			(match: string, escaped: string | undefined, name: string) =>
				escaped ? match.slice(1) : expand(name),
		);
		resolving.delete(key);
		resolved.set(key, result);
		return result;
	}
	// Resolve the entire file first, so an earlier declaration cannot
	// shadow a reference while conflicts are being checked.
	for (const key of Object.keys(parsed)) {
		if (process.env[key] === undefined) expand(key);
	}
	for (const [key, value] of resolved) {
		if (process.env[key] !== undefined || !Object.hasOwn(parsed, key)) continue;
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
