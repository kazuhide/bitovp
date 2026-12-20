import {
	BITMOVIN_CLOUD_REGIONS,
	buildProbePlan,
	type ProbeDesignation,
	probeBatchJobSchema,
	type StartupSampleInput,
	startupProfile,
} from "@bitovp/core";
import { z } from "zod";
import { DEMO_ACCOUNT_ID, DEMO_STORAGE_ID } from "./fixtures";
import type { DemoRouteOptions } from "./runtime";
import { availableDemoStorage } from "./vod-input-samples";

const destination = "/api/settings/startup-probes";
const designationSchema = z.strictObject({
	credentialId: z.uuid(),
	bitmovinAccountId: z.literal(DEMO_ACCOUNT_ID),
	bucket: z
		.string()
		.trim()
		.min(1)
		.max(255)
		.regex(/^[a-zA-Z0-9._-]+$/),
	prefix: z
		.string()
		.trim()
		.min(8)
		.max(512)
		.regex(/^[\p{L}\p{N}_./-]+$/u)
		.refine(
			(value) => !value.startsWith("/") && !value.split("/").includes(".."),
		),
	abandonDeadlineMinutes: z.number().int().min(1).max(15).default(8),
});
const batchSchema = probeBatchJobSchema
	.omit({ requestId: true })
	.extend({
		regions: z
			.array(z.enum(BITMOVIN_CLOUD_REGIONS))
			.min(1)
			.max(10)
			.refine((values) => new Set(values).size === values.length),
		acknowledgeWorstCase: z.literal(true),
	})
	.strict();
const days = z.coerce.number().int().min(1).max(365);
type Sample = { region: string; observedAt: number };
// Match the simulated channel's currentRun.queueSeconds. Probes stop as
// soon as the encoder reaches RUNNING, without a real input or output.
const queueSeconds = 14;

function probe(
	designation: ProbeDesignation,
	requestId: string,
	region: string,
	number: number,
	observedAt: number,
) {
	const id = crypto.randomUUID();
	const plan = buildProbePlan({
		name: `probe-${requestId.slice(0, 8)}-${region}-${number}`,
		cloudRegion: region,
		designation,
		probeId: id,
		streamKey: "demoprobe",
	});
	// The core probe uses S3. The other registered demo destinations use
	// the S3-compatible output type, including when starting a new airing.
	if (designation.credentialId !== DEMO_STORAGE_ID) {
		plan.outputs = plan.outputs.map((output) =>
			output.kind === "S3" ? { ...output, kind: "GENERIC_S3" } : output,
		);
	}
	const createdAt = Math.max(0, observedAt - queueSeconds * 1000);
	return {
		id,
		kind: "live" as const,
		purpose: "PROBE" as const,
		status: "STOPPED" as const,
		createdAt,
		run: {
			id,
			seq: 1,
			createdAt,
			runningSince: observedAt,
			endedAt: observedAt,
		},
		plan,
	};
}

export function createDemoStartupProbes({
	json,
	readBody,
	now,
	runtime,
	addProbes,
}: DemoRouteOptions & {
	addProbes: (batch: ReturnType<typeof probe>[]) => boolean;
}) {
	function current() {
		const saved = designationSchema.safeParse(runtime.read("probe", null)).data;
		if (!saved || !availableDemoStorage(runtime, saved.credentialId))
			return null;
		// The 512-character input limit applies before adding the trailing slash.
		const { prefix } = saved;
		return { ...saved, prefix: prefix.endsWith("/") ? prefix : `${prefix}/` };
	}
	const samples = () => runtime.read<Sample[]>("probeSamples", []);
	return {
		reset() {},
		credentialInUse: (id: string) => current()?.credentialId === id,
		async route(request: Request, url: URL) {
			const { pathname, searchParams } = url;
			const { method } = request;
			if (pathname === destination) {
				if (method === "GET") return json({ designation: current() });
				if (method !== "PUT") return;
				const parsed = designationSchema.safeParse(await readBody(request));
				if (!parsed.success)
					return json({ error: "Invalid demo probe destination." }, 400);
				if (!availableDemoStorage(runtime, parsed.data.credentialId))
					return json({ error: "Select a demo storage connection." }, 422);
				runtime.write("probe", parsed.data);
				return json({ designation: current(), verified: "simulated" });
			}
			if (pathname === `${destination}/run` && method === "POST") {
				const parsed = batchSchema.safeParse(await readBody(request));
				if (!parsed.success)
					return json({ error: "Invalid demo probe request." }, 400);
				const designation = current();
				if (!designation)
					return json({ error: "Select a demo probe destination first." }, 422);
				const requestId = crypto.randomUUID();
				const observedAt = now();
				const { regions, perRegion } = parsed.data;
				const batch = regions.flatMap((region) =>
					Array.from({ length: perRegion }, (_, index) =>
						probe(designation, requestId, region, index + 1, observedAt),
					),
				);
				if (!addProbes(batch))
					return json(
						{
							error:
								"This batch exceeds the demo channel limit. Reset the demo to continue.",
						},
						409,
					);
				// Region statistics outlive the linked channel, just like StartupSample.
				const observations = batch.map(({ plan }) => ({
					region: plan.bitmovin.cloudRegion,
					observedAt,
				}));
				runtime.write(
					"probeSamples",
					[...observations, ...samples()].slice(0, 1000),
				);
				runtime.notify("live");
				return json({ requestId, enqueued: true }, 202);
			}
			if (pathname === "/api/settings/startup-profiles" && method === "GET") {
				const parsed = days.safeParse(searchParams.get("windowDays") ?? 30);
				if (!parsed.success) return json({ error: "Invalid windowDays" }, 400);
				const windowDays = parsed.data;
				const grouped = new Map<string, StartupSampleInput[]>();
				for (const { region, observedAt } of samples()) {
					const list = grouped.get(region) ?? [];
					list.push({
						outcome: "RUNNING",
						queueSeconds,
						observedAt: new Date(observedAt),
					});
					grouped.set(region, list);
				}
				const at = new Date(now());
				const rows = Array.from(grouped, ([region, list]) => ({
					region,
					source: "PROBE",
					profile: startupProfile(list, windowDays, at),
				}))
					.filter((row) => row.profile.n > 0)
					.sort((a, b) => b.profile.n - a.profile.n);
				return json({ windowDays, rows });
			}
		},
	};
}
