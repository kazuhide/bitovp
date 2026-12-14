import {
	createPerTitleQcKeyMatcher,
	type EncodingPlan,
	type ExpectedArtefacts,
	enumerateBandingQcTargets,
	enumerateQcTargets,
	type PerTitleActualQcUnit,
	type PerTitleProviderResult,
	perTitleVariantFromPath,
	vmafSourceFor,
} from "@bitovp/core";

export type PerTitleMeasurementEvidence = {
	plan: EncodingPlan;
	providerOutputIds: Readonly<Record<string, string>>;
};

function providerResultFromProvenance(
	value: unknown,
): PerTitleProviderResult | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return undefined;
	}
	const providerResult = (value as { providerResult?: unknown }).providerResult;
	if (
		typeof providerResult !== "object" ||
		providerResult === null ||
		Array.isArray(providerResult)
	) {
		return undefined;
	}
	const candidate = providerResult as Record<string, unknown>;
	if (
		!["streamId", "muxingId", "outputId", "resolvedPath"].every(
			(field) =>
				typeof candidate[field] === "string" &&
				(candidate[field] as string).length > 0,
		)
	) {
		return undefined;
	}
	return {
		streamId: candidate.streamId as string,
		muxingId: candidate.muxingId as string,
		outputId: candidate.outputId as string,
		resolvedPath: candidate.resolvedPath as string,
	};
}

function sameProviderResult(
	a: PerTitleProviderResult,
	b: PerTitleProviderResult,
): boolean {
	return (
		a.streamId === b.streamId &&
		a.muxingId === b.muxingId &&
		a.outputId === b.outputId &&
		a.resolvedPath === b.resolvedPath
	);
}

/** AUTO scores the primary output. The capture can include delivery copies
 * at the same path, so provider identity alone cannot prove which was read.
 * Use the original template for the rung label and the resolved, constrained
 * template for key matching, exactly as in the scorer. */
export function perTitleMeasurementProof(
	qc: NonNullable<ExpectedArtefacts["qc"]>,
	evidence: PerTitleMeasurementEvidence | undefined,
) {
	const plan = evidence?.plan;
	const targets = plan
		? qc.banding
			? enumerateBandingQcTargets(plan)
			: enumerateQcTargets(plan)
		: [];
	return (
		unit: PerTitleActualQcUnit,
		renditionKey: string,
		provenance: unknown,
	) => {
		const result = providerResultFromProvenance(provenance);
		if (!result)
			return {
				problem: "is missing exact provider RESULT provenance",
			} as const;
		const planned = qc.mirrors.filter(
			(mirror) => mirror.renditionKey === renditionKey,
		);
		const target = targets.find((item) => item.renditionKey === renditionKey);
		const expected = planned[0];
		const output = plan?.outputs.find(
			(item) => item.key === expected?.outputKey,
		);
		const storage = output && vmafSourceFor(output);
		const primary = expected && evidence?.providerOutputIds[expected.outputKey];
		const mirrors = unit.mirrors.filter(
			(mirror) => mirror.outputId === primary,
		);
		const mirror = mirrors[0];
		const key = result.resolvedPath + expected?.filename;
		const measured = (
			provenance as { distorted?: { bucket?: unknown; key?: unknown } | null }
		).distorted;
		if (
			!target ||
			!expected ||
			planned.length !== 1 ||
			target.distorted.outputKey !== expected.outputKey ||
			unit.templateRendition !== renditionKey ||
			unit.streamId !== result.streamId ||
			!mirror ||
			mirrors.length !== 1 ||
			mirror.templateRendition !== renditionKey ||
			mirror.filename !== expected.filename ||
			!sameProviderResult(result, mirror) ||
			!storage?.streamable ||
			measured?.bucket !== storage.bucket ||
			measured.key !== key ||
			createPerTitleQcKeyMatcher(
				target.distorted.matchPath ?? target.distorted.path,
			)(key) !== "MATCH" ||
			(perTitleVariantFromPath(result.resolvedPath, target.distorted.path) ??
				result.streamId) !== unit.variant
		)
			return {
				problem: "provenance does not match its provider QC mirror",
			} as const;
		return { identity: JSON.stringify([primary, key]) } as const;
	};
}
