import { normalizeSlateInputPath, type SlateSource } from "@bitovp/core";
import { localGpuAllows } from "@bitovp/core/local-gpu";
import { z } from "zod";
import {
	type InsertableContentDto,
	insertableContentCreateSchema,
	type ScheduledContentDto,
	type SlateNormalizationDto,
	type SlatePreflightDto,
	scheduleContentCreateSchema,
} from "@/lib/live-runtime/schemas";
import {
	DEMO_ACCOUNT_ID,
	DEMO_BUCKET,
	DEMO_STORAGE_ID,
	DEMO_VOD_SAMPLE_KEY,
	type DemoRecord,
} from "./fixtures";
import type { DemoRouteOptions } from "./runtime";

const target = {
	width: 1920,
	height: 1080,
	frameRate: 30,
	sampleRate: 48000,
	channels: 2,
	channelsAssumed: false,
};
const samples = new Set([
	"samples/demo-slate.jpg",
	"samples/demo-slate.ts",
	"samples/studio-broll-8s-1080p.mp4",
	"samples/title-card-1080p.png",
	"samples/bbb-10s-1080p.mp4",
	DEMO_VOD_SAMPLE_KEY,
]);
export function demoMedia(source: SlateSource) {
	return (
		source.credentialId === DEMO_STORAGE_ID &&
		source.bucket === DEMO_BUCKET &&
		samples.has(source.key)
	);
}
type Media = {
	id: string;
	createdAt: number;
	name: string;
	key: string;
	normalizationId?: string;
};
type Reservation = { requestId: string; row: ScheduledContentDto };
export type Slates = { media: Media[]; reservations: Reservation[] };
function preflight(key: string): SlatePreflightDto {
	const image = /\.(jpg|png)$/.test(key);
	const normalize = key.endsWith(".mp4");
	return {
		status: "DONE",
		verdict: normalize ? "INCOMPATIBLE" : "OK",
		summary: normalize ? "INCOMPATIBLE: container" : "OK",
		candidate: { credentialId: DEMO_STORAGE_ID, bucket: DEMO_BUCKET, key },
		inputPath: normalizeSlateInputPath(key),
		kind: image ? "image" : "movie",
		container: image ? "image2" : normalize ? "mp4" : "mpegts",
		preparation: normalize
			? { action: "NORMALIZE", target, reasons: ["container"] }
			: {
					action: "REGISTER_AS_IS",
					reason: image ? "IMAGE" : "MATCHES_INGEST",
				},
		...(normalize
			? {
					conversionDestination: {
						bucket: DEMO_BUCKET,
						keyPrefix: "samples",
						sameAsSource: true,
					},
				}
			: {}),
	};
}

function registration(media: Media, stage: 0 | 1 | 2) {
	const { key, id, name, normalizationId } = media;
	const createdAt = new Date(media.createdAt).toISOString();
	const ready = !normalizationId || stage === 2;
	const inputPath = normalizationId
		? key.replace(/\.mp4$/, ".normalized-1920x1080-30-48000-2ch.ts")
		: key;
	const item: InsertableContentDto = {
		id,
		name,
		status: "READY",
		inputs: [{ inputId: DEMO_STORAGE_ID, inputPath }],
		createdAt,
	};
	const normalization: SlateNormalizationDto | undefined = normalizationId
		? {
				id: normalizationId,
				status: stage === 0 ? "QUEUED" : stage === 1 ? "NORMALIZING" : "READY",
				name,
				sourceKey: key,
				bucket: DEMO_BUCKET,
				registeredKey: ready ? inputPath : null,
				registeredBucket: null,
				normalized: ready,
				insertableContentId: ready ? id : null,
				target,
				note: null,
				error: null,
				createdAt,
				updatedAt: new Date(
					media.createdAt + ([0, 800, 1800] as const)[stage],
				).toISOString(),
			}
		: undefined;
	return { item: ready ? item : undefined, normalization };
}

export function demoSlateMedia(key: string, createdAt: number, name?: string) {
	return {
		key,
		name: name ?? key.split("/").pop() ?? "Slate",
		id: crypto.randomUUID(),
		createdAt,
		...(preflight(key).preparation?.action === "NORMALIZE"
			? { normalizationId: crypto.randomUUID() }
			: {}),
	};
}

export function liveSlates(
	{ runtime, now, json }: DemoRouteOptions,
	slates: Slates,
	save: (event?: DemoRecord) => void,
) {
	const registered = slates.media.map((media) =>
		registration(media, runtime.stage(media.createdAt)),
	);
	const ready = registered.flatMap((entry) => (entry.item ? [entry.item] : []));
	function route(
		path: string,
		method: string,
		body: DemoRecord,
		url: URL,
		row: DemoRecord,
	) {
		const page = (items: unknown[]) =>
			json({ items, totalCount: items.length, offset: 0, limit: 100 });
		const bad = () =>
			json({ error: "Choose a sample slate from the demo storage." }, 400);
		if (method === "GET") {
			if (path === "insertable-content") return page(ready);
			if (path === "insertable-content/scheduled")
				return page(slates.reservations.map((r) => r.row));
			if (path === "insertable-content/normalizations")
				return page(
					registered.flatMap((entry) =>
						entry.normalization ? [entry.normalization] : [],
					),
				);
			return;
		}
		if (row.status !== "RUNNING")
			return json({ error: "Start the demo channel first." }, 409);
		if (method === "DELETE") {
			const id = /^insertable-content\/schedule\/([^/]+)$/.exec(path)?.[1];
			if (!id) return;
			const item = slates.reservations.find((item) => item.row.id === id)?.row;
			if (
				!item ||
				item.contentId !== url.searchParams.get("contentId") ||
				url.searchParams.get("bitmovinAccountId") !== DEMO_ACCOUNT_ID
			)
				return json({ error: "Reservation not found." }, 404);
			item.status = "DESCHEDULED";
			save();
			return json({ id });
		}
		if (method !== "POST") return;
		if (body.bitmovinAccountId !== DEMO_ACCOUNT_ID) return bad();
		if (path === "insertable-content/stop") {
			const at = now();
			for (const { row } of slates.reservations)
				if (!row.runAt || Date.parse(row.runAt) <= at)
					row.status = "DESCHEDULED";
			save();
			return json({ encodingId: row.bitmovinEncodingId, stopped: true });
		}
		if (path === "insertable-content/schedule") {
			const schedule = scheduleContentCreateSchema.safeParse(
				body.schedule,
			).data;
			const requestId = z.uuid().safeParse(body.requestId).data;
			if (!schedule || !requestId) return bad();
			const item = ready.find((item) => item.id === schedule.contentId);
			if (
				!item ||
				(/\.(jpg|png)$/.test(item.inputs?.[0]?.inputPath ?? "") &&
					!schedule.durationInSeconds)
			)
				return bad();
			const prior = slates.reservations.find(
				(item) => item.requestId === requestId,
			);
			if (prior) return json(prior.row);
			const reservation: ScheduledContentDto = {
				id: crypto.randomUUID(),
				...schedule,
				name: item.name,
				status: "SCHEDULED",
			};
			slates.reservations.unshift({ requestId, row: reservation });
			slates.reservations.length = Math.min(slates.reservations.length, 30);
			save({
				contentId: item.id,
				scheduledContentId: reservation.id,
				...(schedule.runAt ? { runAt: schedule.runAt } : {}),
				durationInSeconds: schedule.durationInSeconds,
			});
			return json(reservation, 201);
		}
		const check = path === "insertable-content/preflight";
		if (!check && path !== "insertable-content") return;
		const content = insertableContentCreateSchema.safeParse(
			check
				? { source: body.source, inputs: body.input ? [body.input] : undefined }
				: body.content,
		).data;
		const input = content?.inputs?.[0];
		const source =
			content?.source ??
			(input && content?.inputs?.length === 1
				? {
						credentialId: input.inputId,
						bucket: DEMO_BUCKET,
						key: normalizeSlateInputPath(input.inputPath).path,
					}
				: undefined);
		if (!source || !demoMedia(source)) return bad();
		const result = preflight(source.key);
		if (check) return json(result);
		const convert = result.preparation?.action === "NORMALIZE";
		if (convert && !localGpuAllows("NORMALIZE", runtime.gpu()))
			return json(
				{
					error: "Local GPU disabled.",
					code: "LOCAL_GPU_DISABLED",
					details: { code: "LOCAL_GPU_DISABLED" },
				},
				409,
			);
		if (slates.media.length >= 30)
			return json({ error: "Reset the demo to add more sample media." }, 409);
		const media = demoSlateMedia(source.key, now(), content?.name);
		slates.media.unshift(media);
		save();
		const { item, normalization } = registration(media, 0);
		return json(
			{ ...item, normalization, preflight: result },
			convert ? 202 : 201,
		);
	}
	return { ready, route };
}
