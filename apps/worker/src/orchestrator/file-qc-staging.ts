import { isDeepStrictEqual } from "node:util";
import {
	expectedFileQcStagingOperations,
	type FileQcStagingTarget,
	type PlanValidationOptions,
	parseSecretEgressAllowlist,
	stepLogSchema,
} from "@bitovp/core";

/**
 * Check the complete retained operation definition before any encoder setup.
 * The caller must also bind reconciled provider IDs to its staged run.
 */
export function verifyFileQcStagingStepLog(
	plan: unknown,
	target: FileQcStagingTarget,
	storedStepLog: unknown,
	validationOptions?: PlanValidationOptions,
) {
	const expected = expectedFileQcStagingOperations(plan, target, {
		...validationOptions,
		secretEgressAllowedHosts: parseSecretEgressAllowlist(
			process.env.SECRET_EGRESS_ALLOWED_HOSTS,
		),
	});
	const entries = stepLogSchema.parse(storedStepLog);
	if (
		entries.length !== expected.length ||
		entries.some((entry, index) => {
			const op = expected[index];
			return (
				!op ||
				entry.step !== op.step ||
				entry.kind !== op.kind ||
				entry.phase !== op.phase ||
				!isDeepStrictEqual(entry.refs, op.refs) ||
				// PostgreSQL's JSON representation omits undefined fields.
				!isDeepStrictEqual(
					entry.payload,
					JSON.parse(JSON.stringify(op.payload)),
				)
			);
		})
	) {
		throw new Error(
			"Retained File QC staging operations do not match the authorized plan",
		);
	}
	return entries;
}
