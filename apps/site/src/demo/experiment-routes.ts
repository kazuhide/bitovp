import {
	experimentCampaignInputSchema,
	experimentQualityRequestSchema,
} from "@bitovp/core/encoding-experiments";
import { z } from "zod";
import {
	capabilityId,
	demoCapabilities,
	gpuFixture,
	sampleTrial,
	sdkBindings,
	selectTrial,
	sources,
	trialResult,
	trialSchema,
} from "./experiment-fixtures";
import type { DemoRouteOptions } from "./runtime";

const root = "/api/encoding-experiments/v1/";
const maxCampaigns = 12;
const maxTrials = 20;
const trial = z.strictObject({
	id: z.uuid(),
	input: trialSchema,
	createdAt: z.number(),
	heldAt: z.number().optional(),
	canceled: z.boolean().optional(),
});
type Trial = z.infer<typeof trial>;
const receipt = z.strictObject({
	key: z.string(),
	digest: z.string(),
	items: z.array(z.object({ id: z.uuid(), status: z.string() })).max(maxTrials),
});
const campaign = z.strictObject({
	id: z.uuid(),
	name: z.string().min(1).max(120),
	state: z.enum(["RUNNING", "PAUSED", "CANCELED"]),
	sealed: z.boolean(),
	trials: z.array(trial).max(maxTrials),
	receipts: z.array(receipt).max(maxTrials * 2),
});
type Campaign = z.infer<typeof campaign>;
const batch = z.strictObject({
	schemaVersion: z.literal(1),
	trials: z.array(trialSchema).min(1).max(maxTrials),
});
const control = z.strictObject({ action: z.enum(["pause", "resume", "seal"]) });

function initial(now: number): Campaign[] {
	return [
		{
			id: "de000001-0000-4000-8000-000000000801",
			name: "1080p · H.264 / HEVC / AV1",
			state: "RUNNING",
			sealed: true,
			receipts: [],
			trials: (["H264", "HEVC", "AV1"] as const).map((codec, i) => ({
				id: `de00000${i + 1}-0000-4000-8000-000000000811`,
				createdAt: now - 60000,
				input: sampleTrial(codec, 4500000 - i * 900000),
			})),
		},
	];
}

async function digest(value: string) {
	const bytes = new TextEncoder().encode(value);
	const hash = await crypto.subtle.digest("SHA-256", bytes);
	return Array.from(new Uint8Array(hash), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}

export function createDemoExperimentRoutes({
	runtime,
	now,
	readBody,
	json,
	containsSecret,
}: DemoRouteOptions & { containsSecret: (value: unknown) => boolean }) {
	let campaigns =
		z
			.array(campaign)
			.max(maxCampaigns)
			.safeParse(runtime.read("experiments", null)).data ?? initial(now());
	const page = (items: unknown[], status = 200) =>
		json({ items, nextCursor: null }, status);
	const error = (status: number, code: string) =>
		json({ error: code, code }, status);
	const disabled = () => error(409, "LOCAL_GPU_DISABLED");
	const closed = () => error(409, "CAMPAIGN_CLOSED");
	function save() {
		runtime.write("experiments", campaigns);
		runtime.notify("qc");
	}
	function status(row: Trial) {
		if (row.canceled) return "CANCELED";
		if (row.heldAt !== undefined) return "PENDING";
		return (["PENDING", "RUNNING", "SUCCEEDED"] as const)[
			runtime.stage(row.createdAt)
		];
	}
	function view(row: Trial) {
		const { id, input } = row;
		const state = status(row);
		return {
			id,
			input,
			status: state,
			result: state === "SUCCEEDED" ? trialResult(input) : null,
			failureCode: row.canceled ? "CANCELED" : null,
		};
	}
	function summary(item: Campaign) {
		const counts: Record<string, number> = {};
		for (const row of item.trials) {
			const state = status(row);
			counts[state] = (counts[state] ?? 0) + 1;
		}
		return {
			id: item.id,
			name: item.name,
			state: item.state,
			sealed: item.sealed,
			capabilityId,
			statusCounts: counts,
			runtime: gpuFixture,
		};
	}
	function change(
		item: Campaign,
		action: "pause" | "resume" | "seal" | "cancel",
	) {
		if (item.state === "CANCELED")
			return action === "cancel" ? json(summary(item)) : closed();
		if (action === "resume" && !runtime.gpu()) return disabled();
		const time = now();
		for (const row of item.trials) {
			const state = status(row);
			if (state === "SUCCEEDED" || state === "CANCELED") continue;
			if (action === "cancel") row.canceled = true;
			// Pausing stops new claims, but lets already running trials finish.
			if (action === "pause" && state === "PENDING") row.heldAt ??= time;
			if (action === "resume" && row.heldAt !== undefined) {
				row.createdAt += time - row.heldAt;
				delete row.heldAt;
			}
		}
		if (action === "pause") item.state = "PAUSED";
		if (action === "resume") item.state = "RUNNING";
		if (action === "cancel") item.state = "CANCELED";
		if (action === "seal" || action === "cancel") item.sealed = true;
		save();
		return json(summary(item));
	}
	async function enqueue(item: Campaign, request: Request) {
		const key = request.headers.get("Idempotency-Key");
		if (!key || !/^[A-Za-z0-9._:-]{1,128}$/.test(key))
			return error(422, "INVALID_IDEMPOTENCY_KEY");
		const input = batch.safeParse(await readBody(request));
		if (!input.success) return error(422, "INVALID_EXPERIMENT_TRIAL");
		const body = JSON.stringify(input.data);
		if (body.length > 16000) return error(413, "DEMO_BATCH_TOO_LARGE");
		const [keyHash, bodyHash] = await Promise.all([digest(key), digest(body)]);
		const prior = item.receipts.find((entry) => entry.key === keyHash);
		if (prior)
			return prior.digest === bodyHash
				? page(prior.items, 202)
				: error(409, "IDEMPOTENCY_CONFLICT");
		if (!campaigns.includes(item) || item.sealed || item.state === "CANCELED")
			return closed();
		if (!runtime.gpu()) return disabled();
		// Canonical inputs are deduplicated across submissions. A replicate ID
		// makes a deliberately repeated trial distinct.
		const rows = [...item.trials];
		const items = input.data.trials.map((input) => {
			const payload = JSON.stringify(input);
			let row = rows.find((t) => JSON.stringify(t.input) === payload);
			if (!row) {
				row = { id: crypto.randomUUID(), createdAt: now(), input };
				if (item.state === "PAUSED") row.heldAt = row.createdAt;
				rows.push(row);
			}
			return { id: row.id, status: status(row) };
		});
		if (
			rows.length > maxTrials ||
			item.receipts.length >= maxTrials * 2 ||
			JSON.stringify(campaigns).length + body.length > 240000
		)
			return error(409, "DEMO_TRIAL_LIMIT");
		item.trials = rows;
		item.receipts.push({ key: keyHash, digest: bodyHash, items });
		save();
		return page(items, 202);
	}
	async function route(
		request: Request,
		url: URL,
	): Promise<Response | undefined> {
		if (!url.pathname.startsWith(root)) return;
		const path = url.pathname.slice(root.length).replace(/\/$/, "");
		const get = request.method === "GET";
		const post = request.method === "POST";
		if (get && path === "capabilities")
			return json(demoCapabilities(runtime.gpu()));
		if (get && path === "sources") return page(sources);
		if (get && path === "catalog")
			return json({ schemaVersion: 1, sdkBindings });
		if (post && path === "validate") {
			const parsed = trialSchema.safeParse(await readBody(request));
			if (!runtime.gpu()) return disabled();
			return parsed.success
				? json({ valid: true, trial: parsed.data, capabilityId })
				: error(422, "INVALID_EXPERIMENT_TRIAL");
		}
		if (get && path === "campaigns") return page(campaigns.map(summary));
		if (post && path === "campaigns") {
			const parsed = experimentCampaignInputSchema.safeParse(
				await readBody(request),
			);
			if (!runtime.gpu()) return disabled();
			if (
				!parsed.success ||
				containsSecret(parsed.data.name) ||
				/(?:@|:\/\/)/u.test(parsed.data.name)
			)
				return error(422, "INVALID_EXPERIMENT_CAMPAIGN");
			if (parsed.data.capabilityId !== capabilityId)
				return error(409, "CAPABILITY_CHANGED");
			if (campaigns.length >= maxCampaigns)
				return error(409, "DEMO_CAMPAIGN_LIMIT");
			const item: Campaign = {
				id: crypto.randomUUID(),
				name: parsed.data.name,
				state: "RUNNING",
				sealed: false,
				trials: [],
				receipts: [],
			};
			campaigns.unshift(item);
			save();
			return json(summary(item), 201);
		}
		const match =
			/^campaigns\/([^/]+)(?:\/(trials|results|cancel|select))?$/.exec(path);
		const item = campaigns.find((c) => c.id === match?.[1]);
		if (!match || !item) return error(404, "CAMPAIGN_NOT_FOUND");
		const op = match[2];
		if (get && !op) return json(summary(item));
		if (get && op === "trials") return page(item.trials.map(view));
		if (get && op === "results") {
			const items = item.trials
				.map(view)
				.filter((t) => t.status === "SUCCEEDED" || t.status === "CANCELED");
			return json({ items, nextCursor: null, snapshot: items.length });
		}
		if (post && op === "cancel") return change(item, "cancel");
		if (!op && request.method === "PATCH") {
			const parsed = control.safeParse(await readBody(request));
			return parsed.success
				? change(item, parsed.data.action)
				: error(422, "INVALID_CAMPAIGN_ACTION");
		}
		if (post && op === "trials") return enqueue(item, request);
		if (post && op === "select") {
			const parsed = experimentQualityRequestSchema.safeParse(
				await readBody(request),
			);
			return parsed.success
				? json(selectTrial(parsed.data, item.trials.map(view)))
				: error(422, "INVALID_EXPERIMENT_SELECTION");
		}
		return error(405, "METHOD_NOT_ALLOWED");
	}
	return {
		route,
		reset() {
			campaigns = initial(now());
		},
	};
}
