import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readPrismaSchema } from "../scripts/prisma-schema";
import { TENANT_MODEL_RELATIONS } from "./tenant-relations";

const schema = readPrismaSchema();
const migrations = join(__dirname, "../prisma/migrations");
const sql = readdirSync(migrations)
	.filter((name) => /^\d/.test(name))
	.sort()
	.map((name) => readFileSync(join(migrations, name, "migration.sql"), "utf8"))
	.join("\n");
const global = new Set([
	"User",
	"SetupCode",
	"Organization",
	"Membership",
	"PlatformSetting",
]);
const models = [...schema.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)];
const immediateParentRelations = new Map([
	["EncodingJob.activeFileQcStagingCredentialId", "Credential"],
	["EncodingJob.activeFileQcDestinationCredentialId", "Credential"],
	["EncodingJob.activeFileQcIntakeReportId", "FileQcJob"],
	["FileQcJob.activeCredentialId", "Credential"],
	["RemediationJob.activeSrcCredentialId", "Credential"],
	["RemediationJob.activeDstCredentialId", "Credential"],
]);

describe("schema-derived organization enforcement coverage", () => {
	it("retains the exact private credential from VOD delivery bindings", () => {
		const vodOperation = models.find(
			(model) => model[1] === "VodClipOperation",
		);
		expect(vodOperation?.[2]).toMatch(
			/outputCredentialId\s+String\s+@db\.Uuid/,
		);
		expect(sql).toContain(
			'FOREIGN KEY ("outputCredentialId") REFERENCES "Credential"("id") ON DELETE RESTRICT',
		);
		expect(sql).toContain(
			`lower("binding" #>> '{destination,credentialId}') = "outputCredentialId"::text`,
		);
		expect(sql).toContain('BEFORE UPDATE OF "provider" ON "Credential"');
		expect(sql).toContain(
			"CONSTRAINT = 'VodClipOperation_outputCredential_in_use'",
		);
	});

	it("pins all relation paths used to reject nested global identity writes", () => {
		const names = new Set(models.map((model) => model[1]));
		const relations: Record<string, Record<string, string>> = {};
		for (const model of models) {
			const name = model[1] ?? "";
			if (global.has(name)) continue;
			const fields: Record<string, string> = {};
			for (const line of (model[2] ?? "").split("\n")) {
				const field = line.match(/^\s*(\w+)\s+(\w+)(?:\[\]|\?)?\s*(?:@.*)?$/);
				if (!field || !names.has(field[2])) continue;
				const target = field[2] ?? "";
				fields[field[1] ?? ""] =
					target.charAt(0).toLowerCase() + target.slice(1);
			}
			relations[name.charAt(0).toLowerCase() + name.slice(1)] = fields;
		}
		expect(TENANT_MODEL_RELATIONS).toEqual(relations);
	});
	it("classifies every model and forces RLS, immutable ownership and no ambient default for every tenant table", () => {
		expect(models.length).toBe(83);
		const tenant = models.filter((model) => !global.has(model[1] ?? ""));
		expect(tenant.length).toBe(78);
		for (const model of tenant) {
			const name = model[1];
			expect(model[2], name).toMatch(
				/organizationId\s+String\s+@default\(dbgenerated/,
			);
			expect(sql, name).toContain(
				`ALTER TABLE "${name}" ENABLE ROW LEVEL SECURITY`,
			);
			expect(sql, name).toContain(
				`ALTER TABLE "${name}" FORCE ROW LEVEL SECURITY`,
			);
			expect(sql, name).toContain(
				`CREATE POLICY "organization_scope" ON "${name}" USING`,
			);
			expect(sql, name).toContain(
				`CREATE TRIGGER "organization_immutable" BEFORE UPDATE ON "${name}"`,
			);
		}
	});

	it("checks every tenant parent relation, including immediate retention for active jobs", () => {
		const tenantNames = new Set(
			models
				.filter((model) => !global.has(model[1] ?? ""))
				.map((model) => model[1]),
		);
		let references = 0;
		const immediate = new Set<string>();
		for (const model of models) {
			for (const relation of (model[2] ?? "").matchAll(
				/^\s+\w+\s+(\w+)\??\s+@relation\([^\n]*fields: \[([^\]]+)\], references: \[([^\]]+)\]/gm,
			)) {
				if (!tenantNames.has(relation[1])) continue;
				references++;
				const fields =
					relation[2]?.split(",").map((field) => field.trim()) ?? [];
				const parents =
					relation[3]?.split(",").map((field) => field.trim()) ?? [];
				const foreignField = fields.length === 1 ? fields[0] : fields[1];
				expect(fields.length === 1 ? parents : [fields[0], ...parents]).toEqual(
					fields.length === 1
						? ["id"]
						: ["organizationId", "organizationId", "id"],
				);
				const key = `${model[1]}.${foreignField}`;
				const retainedParent = immediateParentRelations.get(key);
				if (retainedParent) {
					// These active references serialize admission and parent deletion.
					// A terminal record retains its historical ID in a separate field.
					const constraint = `${model[1]}_${foreignField}_tenant_fkey`;
					expect(fields, key).toEqual(["organizationId", foreignField]);
					expect(relation[1], key).toBe(retainedParent);
					expect(model[2], key).toContain(
						`onDelete: Restrict, onUpdate: NoAction, map: "${constraint}")`,
					);
					expect(sql, key).toMatch(
						new RegExp(
							`ADD CONSTRAINT "${constraint}"\\s+FOREIGN KEY \\("organizationId",\\s*"${foreignField}"\\)\\s+REFERENCES "${retainedParent}"\\("organizationId",\\s*(?:"id"|id)\\) ON DELETE RESTRICT ON UPDATE NO ACTION[,;]`,
						),
					);
					immediate.add(key);
					continue;
				}
				if (key === "EncodingJob.fileQcPublicationReportId") {
					expect(fields, key).toEqual(["fileQcPublicationReportId"]);
					expect(relation[1], key).toBe("FileQcJob");
					expect(sql, key).toMatch(
						/ADD CONSTRAINT "EncodingJob_fileQcPublicationReportId_tenant_fkey"\s+FOREIGN KEY \("organizationId",\s*"fileQcPublicationReportId"\)\s+REFERENCES "FileQcJob"\("organizationId",\s*(?:"id"|id)\)\s+ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED[,;]/,
					);
					continue;
				}
				expect(sql).toContain(
					`FOREIGN KEY ("organizationId","${foreignField}") REFERENCES "${relation[1]}"("organizationId","id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED`,
				);
			}
		}
		expect(references).toBe(102);
		expect(immediate).toEqual(new Set(immediateParentRelations.keys()));
	});
});
