import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";

const cli = createRequire(import.meta.url).resolve("prisma/build/index.js");
const first = "postgresql://fixture:first-placeholder@127.0.0.1:1/first";
const second = "postgresql://fixture:second-placeholder@127.0.0.1:1/second";

// Exercise Prisma's actual config loader. Validation reads the synthetic
// datamodel and checks its URL scheme without connecting to a database.
function validate(packageEnv?: string, schemaEnv?: string, override?: string) {
	const cwd = mkdtempSync(join(tmpdir(), "bitovp-prisma-config-"));
	try {
		mkdirSync(join(cwd, "prisma"));
		mkdirSync(join(cwd, "node_modules"));
		symlinkSync(
			dirname(dirname(cli)),
			join(cwd, "node_modules/prisma"),
			"junction",
		);
		copyFileSync(
			join(import.meta.dirname, "../prisma.config.ts"),
			join(cwd, "prisma.config.ts"),
		);
		writeFileSync(
			join(cwd, "prisma/schema.prisma"),
			'datasource db {\n provider = "postgresql"\n url = env("DATABASE_URL")\n}\n',
		);
		if (packageEnv !== undefined) writeFileSync(join(cwd, ".env"), packageEnv);
		if (schemaEnv !== undefined)
			writeFileSync(join(cwd, "prisma/.env"), schemaEnv);
		const result = spawnSync(process.execPath, [cli, "validate"], {
			cwd,
			encoding: "utf8",
			env: {
				PATH: process.env.PATH,
				HOME: cwd,
				CLI_TARGET: first,
				CLI_ALIAS: `\${CLI_TARGET}`,
				CHECKPOINT_DISABLE: "1",
				PRISMA_HIDE_UPDATE_MESSAGE: "1",
				NO_COLOR: "1",
				...(override !== undefined ? { DATABASE_URL: override } : {}),
			},
			timeout: 20_000,
		});
		if (result.error) throw result.error;
		return { status: result.status, output: result.stdout + result.stderr };
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}

it("rejects conflicting local database URLs without logging either URL", () => {
	const { status, output } = validate(
		`DATABASE_URL="${first}"`,
		`DATABASE_URL='${second}'`,
	);
	expect(status).toBe(1);
	expect(output).toContain("Conflicting DATABASE_URL");
	expect(output).not.toContain("placeholder");
	expect(output).not.toContain("postgresql://");
}, 25_000);

it("honors the migration wrapper's explicit DATABASE_URL even with conflicting file values", () => {
	const { status, output } = validate(
		"DATABASE_URL=invalid:one",
		"DATABASE_URL=invalid:two",
		first,
	);
	expect(status, output).toBe(0);
}, 25_000);

it.each([
	["package", `DATABASE_URL=${first}`, undefined],
	["schema", undefined, `DATABASE_URL=${second}`],
	[
		"matching",
		`DATABASE_URL="${first}"`,
		`DATABASE_URL='${first}' # same target`,
	],
] as const)(
	"loads a %s local database configuration",
	(_, packageEnv, schemaEnv) => {
		const { status, output } = validate(packageEnv, schemaEnv);
		expect(status, output).toBe(0);
	},
	25_000,
);

it.each([
	[
		"forward and nested references",
		`DATABASE_URL=\${BASE}?schema=public\nBASE=\${ROOT}/first\nROOT=postgresql://fixture@127.0.0.1:1`,
		undefined,
	],
	[
		"a URL using an inherited variable",
		`DATABASE_URL=\${CLI_ALIAS}`,
		`DATABASE_URL=${first}`,
	],
	[
		"package defaults referenced from the schema file",
		`BASE=${first}`,
		`DATABASE_URL=\${BASE}`,
	],
	[
		"matching targets after expansion",
		`BASE=${first}\nDATABASE_URL=\${BASE}`,
		`DATABASE_URL=${first}`,
	],
	[
		"escaped references",
		`DATABASE_URL=${first}?app=\\\${LITERAL}`,
		`DOLLAR=$\nDATABASE_URL=${first}?app=\${DOLLAR}{LITERAL}`,
	],
] as const)(
	"supports Prisma 6 %s",
	(_, packageEnv, schemaEnv) => {
		const { status, output } = validate(packageEnv, schemaEnv);
		expect(status, output).toBe(0);
	},
	25_000,
);

it("compares expanded URLs without disclosing a referenced value", () => {
	const { status, output } = validate(
		`ROOT=${first}\nDATABASE_URL=\${ROOT}`,
		`DATABASE_URL=${second}`,
	);
	expect(status).toBe(1);
	expect(output).toContain("Conflicting DATABASE_URL");
	expect(output).not.toContain("placeholder");
}, 25_000);

it("compares each URL using the values declared in its own file", () => {
	const { status, output } = validate(
		`ROOT=${first}\nDATABASE_URL=\${ROOT}`,
		`ROOT=${second}\nDATABASE_URL=\${ROOT}`,
	);
	expect(status).toBe(1);
	expect(output).toContain("Conflicting DATABASE_URL");
	expect(output).not.toContain("placeholder");
}, 25_000);

it("keeps a schema-local target when the outer file only defines a helper", () => {
	const { status, output } = validate(
		"ROOT=invalid:outer",
		`ROOT=${second}\nDATABASE_URL=\${ROOT}`,
	);
	expect(status, output).toBe(0);
}, 25_000);

it("allows more than one reference to the same inherited helper", () => {
	const { status, output } = validate(
		`SCHEMA=public\nBASE=${first}\nDATABASE_URL=${first}?schema=public&application_name=public`,
		`DATABASE_URL=\${BASE}?schema=\${SCHEMA}&application_name=\${SCHEMA}`,
	);
	expect(status, output).toBe(0);
}, 25_000);

it("stops cyclic local URL definitions without printing their contents", () => {
	const { status, output } = validate(
		`DATABASE_URL=\${BASE}\nBASE=\${DATABASE_URL}/private-label`,
	);
	expect(status).toBe(1);
	expect(output).toContain("Circular Prisma environment reference");
	expect(output).not.toContain("private-label");
}, 25_000);
