import "server-only";

import { fileQcDirectionSchema, qcProfileRulesSchema } from "@bitovp/core";
import type { QcProfile } from "@bitovp/db";
import { z } from "zod";
import { fileQcMetadataText } from "./file-qc";

const name = fileQcMetadataText.trim().min(1).max(120);
const description = fileQcMetadataText.trim().max(2000);

export const createProfileSchema = z.strictObject({
	slug: z
		.string()
		.max(80)
		.regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
	name,
	description: description.optional(),
	direction: fileQcDirectionSchema,
	rules: qcProfileRulesSchema,
});

export const updateProfileSchema = z
	.strictObject({
		expectedRevision: z.number().int().positive().max(2_147_483_646),
		name: name.optional(),
		description: description.optional(),
		rules: qcProfileRulesSchema.optional(),
	})
	.refine(
		(value) =>
			value.name !== undefined ||
			value.description !== undefined ||
			value.rules !== undefined,
		{
			message: "Provide at least one editable field",
		},
	);

export function publicFileQcProfile(profile: QcProfile) {
	return {
		id: profile.id,
		slug: profile.slug,
		name: profile.name,
		description: profile.description,
		direction: profile.direction,
		revision: profile.revision,
		isBuiltIn: profile.isBuiltIn,
		rules: profile.rules,
	};
}
