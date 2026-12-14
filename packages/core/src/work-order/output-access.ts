import { collectDestinationPaths, mapDestinations } from "../plan/destinations";
import {
	literalOutputPath,
	staticManifestOutputFiles,
	staticMuxingOutputFiles,
} from "../plan/output-files";
import { outputKindHasAcl } from "../plan/role-output-acl";
import type { EncodingPlan, PlanOutput } from "../plan/schema";
import type { StepLogEntry } from "../plan/steplog";
import { enumerateQcMirrors } from "../vmaf/targets";

export type WorkOrderAccess = {
	key: string;
	kind: PlanOutput["kind"];
	state:
		| "PRIVATE"
		| "DEFAULT_PRIVATE"
		| "PUBLIC_READ"
		| "EXTERNAL"
		| "UNRESOLVED";
};

/** Work orders never delegate ACL choice to a provider default. Preserve
 * explicit public intent for the policy error rather than silently changing it.
 * Leave existing templates and non-ACL transports untouched. */
export function bindWorkOrderAccess(plan: EncodingPlan) {
	const targets = new Map(
		plan.outputs.map(({ key, kind }) => [
			key,
			{
				key,
				kind,
				state: outputKindHasAcl(kind) ? "UNRESOLVED" : "EXTERNAL",
			} as WorkOrderAccess,
		]),
	);
	const bound = mapDestinations(plan, (dest) => {
		const target = targets.get(dest.outputKey);
		if (!target) return dest;
		if (dest.acl === "PRIVATE" && target.state === "UNRESOLVED")
			target.state = "PRIVATE";
		if (dest.acl === "PUBLIC_READ") target.state = "PUBLIC_READ";
		if (dest.acl === undefined && outputKindHasAcl(target.kind)) {
			if (target.state !== "PUBLIC_READ") target.state = "DEFAULT_PRIVATE";
			return { ...dest, acl: "PRIVATE" };
		}
		return dest;
	}) as EncodingPlan;
	return { plan: bound, access: [...targets.values()] };
}

export function workOrderAccessAllowed(
	supportsAcl: boolean,
	privateAcl: boolean,
	requirePrivate: boolean,
) {
	return supportsAcl ? privateAcl : !requirePrivate;
}

/** Reconcile the actual steps captured by the dry run, including inherited
 * mirror grants and the two encoding-level reports. Never count a missing
 * payload or an unresolved ref as a private write. */
export function compiledWorkOrderAccess(
	access: readonly WorkOrderAccess[],
	steps: readonly Pick<StepLogEntry, "refs" | "payload">[],
	requirePrivate: boolean,
) {
	const targets = new Map(
		access.map((item) => [`output:${item.key}`, { ...item }]),
	);
	const used = new Set<string>();
	const unverified = new Set<string>();
	let blocked = false;
	function check(ref: unknown, acl: unknown, inherited = false) {
		if (ref === undefined) return;
		const target = typeof ref === "string" ? targets.get(ref) : undefined;
		if (!target) {
			blocked = true;
			return;
		}
		used.add(target.key);
		const supported = outputKindHasAcl(target.kind);
		if (acl === "PUBLIC_READ" || target.state === "PUBLIC_READ") {
			target.state = "PUBLIC_READ";
			blocked = true;
		} else if (
			!workOrderAccessAllowed(supported, acl === "PRIVATE", requirePrivate)
		) {
			target.state = "UNRESOLVED";
			unverified.add(target.key);
			blocked = true;
		} else if (
			inherited &&
			supported &&
			!unverified.has(target.key) &&
			(target.state === "PRIVATE" || target.state === "UNRESOLVED")
		) {
			target.state = "DEFAULT_PRIVATE";
		}
	}
	for (const { refs, payload } of steps) {
		check(refs.outputId, payload.acl);
		check(refs.reportOutputId, payload.reportAcl);
		const ai = payload.aiSceneAnalysis as
			| { features?: { assetDescription?: { acl?: unknown } } }
			| undefined;
		check(refs.aiAssetDescriptionOutputId, ai?.features?.assetDescription?.acl);
		if (Array.isArray(refs.mirrorOutputIds)) {
			const grants = payload.mirrorOutputAcls;
			for (const [i, ref] of refs.mirrorOutputIds.entries())
				check(ref, Array.isArray(grants) ? grants[i] : payload.acl, true);
		} else if (refs.mirrorOutputIds !== undefined) blocked = true;
	}
	const outputs = [...targets.values()].filter((target) =>
		used.has(target.key),
	);
	return {
		outputs,
		blocked:
			blocked ||
			!outputs.length ||
			outputs.some((t) => t.state === "UNRESOLVED"),
	};
}

/** A location must be part of the saved launch, never a user-supplied
 * browse prefix. Generated segments have no fixed filename and are excluded. */
const launchPath =
	/(?:^|\/)work-orders\/[a-f0-9]{32}\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\//u;
function isWorkOrderPath(path: string) {
	return launchPath.test(path.endsWith("/") ? path : `${path}/`);
}
export function hasWorkOrderOutputs(plan: EncodingPlan) {
	return collectDestinationPaths(plan).some(isWorkOrderPath);
}
export function workOrderFileTargets(plan: EncodingPlan) {
	const targets = new Map<string, Set<string>>();
	const mirrors = (plan.deliveryMirrors ?? []).map((m) => m.outputKey);
	let matched = false;
	mapDestinations(plan, (d) => {
		if (isWorkOrderPath(d.path)) {
			matched = true;
			for (const key of [d.outputKey, ...mirrors]) targets.set(key, new Set());
		}
		return d;
	});
	if (!matched) return [];
	// Keep empty path components intact. Two S3 keys with different
	// slash counts can have different grants. Never guess a substitute key.
	const skipped = new Map<string, number>();
	function add(outputKey: string, path: string) {
		const exact =
			launchPath.test(path) &&
			!/[{}%\\\p{Cc}]/u.test(path) &&
			!path.split("/").some((part) => part === "." || part === "..");
		for (const key of new Set([outputKey, ...mirrors])) {
			const set = targets.get(key);
			if (!set) continue;
			if (exact) set.add(path);
			else skipped.set(key, (skipped.get(key) ?? 0) + 1);
		}
	}
	for (const { destination, filename } of [
		...staticMuxingOutputFiles(plan),
		...staticManifestOutputFiles(plan),
	])
		add(destination.outputKey, literalOutputPath(destination.path, filename));
	for (const file of enumerateQcMirrors(plan))
		add(file.destination.outputKey, file.matchPath ?? file.path);
	return plan.outputs
		.filter((o) => targets.has(o.key))
		.map((output) => ({
			output,
			files: [...(targets.get(output.key) ?? [])],
			unresolved: skipped.get(output.key) ?? 0,
		}));
}
