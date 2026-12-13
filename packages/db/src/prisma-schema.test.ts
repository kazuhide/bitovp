import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	prismaDirectory,
	prismaSchemaFiles,
	readPrismaSchema,
} from "../scripts/prisma-schema";

const generated = join(
	import.meta.dirname,
	"../generated/client/schema.prisma",
);
const declarations = (text: string) =>
	[...text.matchAll(/^(model|enum) (\w+) \{/gm)].map(
		([_, kind, name]) => `${kind} ${name}`,
	);

describe("multi-file Prisma schema", () => {
	it("reads every domain in the same order as the generated client", () => {
		const files = prismaSchemaFiles();
		expect(files[0]).toBe("schema.prisma");
		expect(files).toContain(join("models", "03-library.prisma"));
		expect(declarations(readPrismaSchema())).toEqual(
			declarations(readFileSync(generated, "utf8")),
		);
	});
	it("has no SQL difference from the generated schema when run outside the package directory", () => {
		// Both sides are datamodels. No server or application credentials are used.
		const prisma = createRequire(import.meta.url).resolve(
			"prisma/build/index.js",
		);
		execFileSync(
			process.execPath,
			[
				prisma,
				"migrate",
				"diff",
				"--from-schema-datamodel",
				prismaDirectory,
				"--to-schema-datamodel",
				generated,
				"--exit-code",
			],
			{
				cwd: join(prismaDirectory, "../../.."),
				env: {
					...process.env,
					DATABASE_URL: "postgresql://unused@127.0.0.1:1/unused",
					CHECKPOINT_DISABLE: "1",
				},
				timeout: 30_000,
				stdio: "pipe",
			},
		);
	}, 35_000);
});
