import { readFile } from "node:fs/promises";
import { z } from "zod";

const revision = z.string().regex(/^[a-f0-9]{40}$/);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const imageIdentity = z.object({ revision, image: digest });
const nativeIdentity = z.object({ revision, payloadDigest: digest });
export const releaseFlags = z
	.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/), z.boolean())
	.refine((flags) => Object.keys(flags).length <= 32);
export const releaseOrigin = z.string().refine((value) => {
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
	origin: releaseOrigin,
	observedAt: z.iso.datetime(),
	flags: releaseFlags,
};
const observation = z.union([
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
]);
export type ReleaseRuntime = z.infer<typeof observation>;

export function normalizeReleaseRuntime(value: unknown): ReleaseRuntime {
	const parsed = observation.safeParse(value);
	if (!parsed.success)
		throw new Error("Invalid installed runtime observation.");
	return parsed.data;
}

export function requireRecentRuntime(
	runtime: ReleaseRuntime,
	commit: string,
	baseUrl: string,
	now: Date,
) {
	const elapsed = now.getTime() - Date.parse(runtime.observedAt);
	if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed > 15 * 60 * 1_000) {
		throw new Error(
			"Collect an installed runtime observation within the last 15 minutes.",
		);
	}
	if (
		runtime.origin !== new URL(baseUrl).origin ||
		runtime.web.revision !== commit ||
		runtime.worker.revision !== commit
	) {
		throw new Error(
			"The observed origin and running Web and Worker must match the verification candidate.",
		);
	}
}

export async function readReleaseRuntime(path: string) {
	return normalizeReleaseRuntime(JSON.parse(await readFile(path, "utf8")));
}
