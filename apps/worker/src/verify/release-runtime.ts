import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { isReleaseSelection } from "./release-acceptance";

export const commitSha = z.string().regex(/^[a-f0-9]{40}$/);
export const artifactDigest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const imageIdentity = z.object({ revision: commitSha, image: artifactDigest });
const nativeIdentity = z.object({
	revision: commitSha,
	payloadDigest: artifactDigest,
});
const flags = z
	.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/), z.boolean())
	.refine((value) => Object.keys(value).length <= 32);
const origin = z.string().refine((value) => {
	try {
		const url = new URL(value);
		return (
			url.origin === value &&
			(url.protocol === "https:" ||
				(url.protocol === "http:" &&
					["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))
		);
	} catch {
		return false;
	}
});
const fields = {
	version: z.literal(1),
	origin,
	organizationId: z.uuid(),
	beganAt: z.iso.datetime(),
	observedAt: z.iso.datetime(),
	flags,
};
const observation = z
	.union([
		z.object({
			...fields,
			kind: z.literal("systemd"),
			web: nativeIdentity,
			worker: nativeIdentity,
		}),
		z.object({
			...fields,
			kind: z.undefined().optional(),
			web: imageIdentity,
			worker: imageIdentity,
		}),
	])
	.refine((value) => Date.parse(value.beganAt) <= Date.parse(value.observedAt));
export type ReleaseRuntime = z.infer<typeof observation>;

const releaseScopeSchema = z.strictObject({
	repository: z
		.string()
		.regex(/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/),
	tag: z.string().regex(/^v\d+\.\d+\.\d+(?:-[a-zA-Z0-9][a-zA-Z0-9.-]*)?$/),
	revision: commitSha,
	origin,
	organizationId: z.uuid(),
	runtimeKind: z.enum(["compose", "systemd"]),
	webDigest: artifactDigest,
	workerDigest: artifactDigest,
	flags,
	requiredScenarios: z.array(z.string()).refine(isReleaseSelection),
	assets: z
		.array(
			z.strictObject({
				name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/),
				digest: artifactDigest,
			}),
		)
		.min(2)
		.max(20)
		.refine(
			(items) => new Set(items.map(({ name }) => name)).size === items.length,
		),
});
export type ReleaseScope = z.infer<typeof releaseScopeSchema>;

export function normalizeReleaseRuntime(value: unknown): ReleaseRuntime {
	const parsed = observation.safeParse(value);
	if (!parsed.success)
		throw new Error("Invalid installed runtime observation.");
	return parsed.data;
}

export function normalizeReleaseScope(value: unknown): ReleaseScope {
	const scope = releaseScopeSchema.parse(value);
	return {
		...scope,
		flags: Object.fromEntries(
			Object.entries(scope.flags).sort(([a], [b]) => a.localeCompare(b, "en")),
		),
		assets: [...scope.assets].sort((a, b) =>
			a.name.localeCompare(b.name, "en"),
		),
	};
}

export function digestReleaseScope(scope: ReleaseScope) {
	return createHash("sha256")
		.update(JSON.stringify(normalizeReleaseScope(scope)))
		.digest("hex");
}

function flagsMatch(expected: ReleaseScope["flags"], actual: unknown) {
	return (
		typeof actual === "object" &&
		actual !== null &&
		Object.entries(expected).every(
			([key, value]) =>
				Object.hasOwn(actual, key) &&
				(actual as Record<string, unknown>)[key] === value,
		)
	);
}

export function requireScopedRuntime(
	runtime: ReleaseRuntime,
	scope: ReleaseScope,
	baseUrl: string,
	now: Date,
) {
	const elapsed = now.getTime() - Date.parse(runtime.observedAt);
	if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed > 15 * 60 * 1_000)
		throw new Error(
			"Collect an installed runtime observation within the last 15 minutes.",
		);
	const matches = (["web", "worker"] as const).every((service) => {
		const identity = runtime[service];
		const approvedDigest =
			service === "web" ? scope.webDigest : scope.workerDigest;
		return (
			identity.revision === scope.revision &&
			("image" in identity ? identity.image : identity.payloadDigest) ===
				approvedDigest
		);
	});
	if (
		runtime.origin !== baseUrl ||
		runtime.origin !== scope.origin ||
		runtime.organizationId !== scope.organizationId ||
		(runtime.kind ?? "compose") !== scope.runtimeKind ||
		!matches ||
		!flagsMatch(scope.flags, runtime.flags) ||
		Object.keys(runtime.flags).length !== Object.keys(scope.flags).length
	) {
		throw new Error(
			"The exact API base, organization, running builds and feature settings must match the approved scope.",
		);
	}
}

/** Read the organization and settings through the same authenticated API session as submission. */
export async function verifyReleaseOrganization(
	scope: ReleaseScope,
	headers: Record<string, string>,
	request: typeof fetch = fetch,
) {
	const response = await request(`${scope.origin}/api/settings/features`, {
		headers,
		redirect: "error",
		cache: "no-store",
		signal: AbortSignal.timeout(10_000),
	});
	if (
		!response.ok ||
		response.headers.get("x-bitovp-organization-id") !== scope.organizationId ||
		!flagsMatch(scope.flags, await response.json())
	)
		throw new Error(
			"The verifier's authenticated organization or its feature settings do not match the scope.",
		);
}

export async function readReleaseRuntime(path: string) {
	const raw: unknown = JSON.parse(await readFile(path, "utf8"));
	const envelope = z.object({
		checks: z.object({ health: z.literal(true), session: z.literal(true) }),
	});
	if (!envelope.safeParse(raw).success)
		throw new Error(
			"The deployment observation must include authenticated identity checks.",
		);
	return normalizeReleaseRuntime(raw);
}

export async function readReleaseScope(path: string) {
	return normalizeReleaseScope(JSON.parse(await readFile(path, "utf8")));
}
