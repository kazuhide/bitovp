import { createHash } from "node:crypto";
import {
	isManifestWebhookKind,
	isWebhookRegistrationKind,
	type ManagedWebhookKind,
	tokenFromReceiverUrl,
} from "./registration";

export type EncodingStage = {
	type: string;
	status: string;
	progress: number | null;
	observedAt: string;
	encodingId?: string;
};

export type EncodingObservation = {
	stages: EncodingStage[];
	registered: boolean;
	progressCoverage?: { active: number; total: number };
	lastWebhookAt: string | null;
	manifestReadyAt: string | null;
	inputChangedAt: string | null;
	manifests: {
		manifestId: string;
		status: "FINISHED" | "ERROR";
		observedAt: string;
	}[];
	lastPollAt: string | null;
	pollProgress: number | null;
};

/** notificationId identifies the subscription. It repeats across stage updates. */
export function deliveryIdentity(
	scope: string,
	body: Record<string, unknown>,
	raw: Uint8Array,
): string {
	const hash = createHash("sha256").update(
		JSON.stringify(["bitovp:webhook:v1", scope]),
	);
	for (const key of ["eventId", "id"]) {
		const id = body[key];
		if (typeof id === "string" && id.trim().length > 0)
			return hash.update(key).update(id).digest("hex");
	}
	return hash.update("body").update(raw).digest("hex");
}

const events = new Map<string, ManagedWebhookKind>([
	["ENCODING_FINISHED", "finished"],
	["ENCODING_ERROR", "error"],
	["ENCODING_TRANSFER_ERROR", "transferError"],
	["LIVE_MANIFEST_READY", "liveManifestReady"],
	["ENCODING_STATUS_CHANGED", "encodingStatusChanged"],
	["LIVE_INPUT_STREAM_CHANGED", "liveInputStreamChanged"],
	["MANIFEST_FINISHED", "manifestFinished"],
	["MANIFEST_ERROR", "manifestError"],
]);

export function webhookKindForEvent(
	event: string,
): ManagedWebhookKind | undefined {
	return events.get(event);
}

function record(x: unknown): Record<string, unknown> {
	return x !== null && typeof x === "object" && !Array.isArray(x)
		? (x as Record<string, unknown>)
		: {};
}

/** Old shared-token receivers stamped every sibling on delivery.
 * Trust those four kinds only after the worker confirmed the exact kind. */
export function verifiedWebhookDelivery(
	kind: string,
	config: unknown,
	lastDeliveryAt: Date | null,
): Date | null {
	return !isWebhookRegistrationKind(kind) ||
		record(config).deliveredKind === kind
		? lastDeliveryAt
		: null;
}

/** Reject contradictory resource IDs. Only registration rows establish the owner. */
function notificationIdentity(
	body: Record<string, unknown>,
	eventType: string | null | undefined,
) {
	const kind = webhookKindForEvent(eventType ?? "");
	if (!kind) return null;
	const ids = isManifestWebhookKind(kind)
		? [body.manifestId, record(body.manifest).id]
		: [body.encodingId, record(body.encoding).id];
	ids.push(body.triggeredForResourceId, body.resourceId);
	const supplied = ids.filter((x) => x != null);
	const id = supplied[0];
	if (
		typeof id !== "string" ||
		!id.length ||
		id.length > 128 ||
		!supplied.every((x) => x === id)
	)
		return null;
	const hook = body.webhookId ?? body.notificationId;
	if (hook != null && (typeof hook !== "string" || !hook || hook.length > 128))
		return null;
	return { kind, id, webhookId: typeof hook === "string" ? hook : undefined };
}

/** Only triggers can wake a worker or stamp the last delivery. */
export function notificationResource(
	body: Record<string, unknown>,
	eventType: string | null | undefined,
) {
	if (body.state !== undefined && body.state !== "FIRED") return null;
	return notificationIdentity(body, eventType);
}

/** Compare an owner-, token- and kind-matched receipt with the provider's
 * FIRED history. A resolution is a signed receipt but never a new trigger. */
export function historyReceiptDisposition(
	body: Record<string, unknown>,
	eventType: string | null,
	resourceId: string,
	webhookId: string | null,
): "count" | "ignore" | "unknown" {
	const { state } = body;
	if (state !== undefined && state !== "FIRED" && state !== "RESOLVED")
		return "unknown";
	const receipt = notificationIdentity(body, eventType);
	if (
		!receipt?.webhookId?.trim() ||
		!receipt.id.trim() ||
		!webhookId?.trim() ||
		(body.notificationId != null && body.notificationId !== receipt.webhookId)
	)
		return "unknown";
	if (
		state === "RESOLVED" ||
		receipt.id !== resourceId ||
		receipt.webhookId !== webhookId
	)
		return "ignore";
	return "count";
}

/** A failed DELETE can leave an old ingress active with the same key.
 * Match the complete receiver prefix, excluding each kind's private token. */
export function webhookRouteIdentity(
	keyId: string | null,
	url: string | null,
): string | null {
	const token = url && tokenFromReceiverUrl(url);
	if (!keyId || !url || !token) return null;
	return JSON.stringify([keyId, url.slice(0, -token.length)]);
}

/** Supply the key and endpoint identities of finished, error and transferError.
 * Missing or stale observations fail closed. */
export function canWaitForVodWebhooks(
	ageMs: number,
	progressKey: string | null,
	terminalKeys: readonly (string | null)[],
): boolean {
	return (
		Number.isSafeInteger(ageMs) &&
		ageMs >= 0 &&
		ageMs <= 60_000 &&
		!!progressKey &&
		terminalKeys.length === 3 &&
		terminalKeys.every((key) => key === progressKey)
	);
}

export function validPercent(x: unknown): number | null {
	return typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= 100
		? x
		: null;
}

const stageTypes = new Set([
	"Input file download",
	"Input file analysis",
	"Analysis",
	"Per-Title analysis",
	"Encoding",
	"Progressive Muxing",
]);
const states = new Set(["RUNNING", "FINISHED", "ERROR"]);

/** Normalize to UTC while retaining the sub-millisecond part of provider time. */
function timestamp(x: unknown): string | null {
	if (typeof x !== "string") return null;
	const match =
		/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.(\d{1,9}))?(?:Z|[+-]\d\d:\d\d)$/.exec(
			x,
		);
	const ms = Date.parse(x);
	if (!match || !Number.isFinite(ms)) return null;
	const suffix = match[1]?.slice(3).replace(/0+$/, "") ?? "";
	return `${new Date(ms).toISOString().slice(0, -1)}${suffix}Z`;
}

function stageOf(
	input: unknown,
	observedAt: string | null,
): EncodingStage | null {
	const { type, status, progress } = record(input);
	if (
		!observedAt ||
		typeof type !== "string" ||
		!stageTypes.has(type) ||
		typeof status !== "string" ||
		!states.has(status) ||
		(progress != null && validPercent(progress) === null)
	)
		return null;
	return { type, status, progress: validPercent(progress), observedAt };
}

export function readEncodingStage(
	body: Record<string, unknown>,
	_receivedAt: Date,
): EncodingStage | null {
	// Receipt time cannot order replays or delayed samples.
	return stageOf(body.encodingStatus, timestamp(body.triggeredAt));
}

export function storedEncodingStages(config: unknown): EncodingStage[] {
	const rows = record(config).stages;
	if (!Array.isArray(rows)) return [];
	return rows.flatMap((value) => {
		const parsed = stageOf(value, timestamp(record(value).observedAt));
		return parsed ? [parsed] : [];
	});
}

// Newest first. A new task can legitimately restart a percentage at zero.
export function compareStage(a: EncodingStage, b: EncodingStage): number {
	return (
		Date.parse(b.observedAt) - Date.parse(a.observedAt) ||
		Number(b.observedAt.slice(23, -1).padEnd(6, "0")) -
			Number(a.observedAt.slice(23, -1).padEnd(6, "0")) ||
		Number(a.status === "RUNNING") - Number(b.status === "RUNNING") ||
		(b.progress ?? -1) - (a.progress ?? -1) ||
		Number(b.status === "ERROR") - Number(a.status === "ERROR") ||
		(a.type < b.type ? -1 : a.type > b.type ? 1 : 0)
	);
}

export function mergeEncodingStages(
	stages: EncodingStage[],
	next: EncodingStage,
) {
	const latest = new Map<string, EncodingStage>();
	for (const stage of [next, ...stages]) {
		const prior = latest.get(stage.type);
		if (!prior || compareStage(stage, prior) < 0) latest.set(stage.type, stage);
	}
	return [...latest.values()].sort(compareStage);
}

/**
 * A RUNNING 100% sample can be emitted *after* an explicit completion.
 * Keep two independent maxima per stage so a reordered restart between
 * FINISHED and that sample still produces the same result after a reload.
 * Only the visible winner is exposed to the dashboard.
 */
export function mergeStageEvidence(config: unknown, next: EncodingStage) {
	const full = new Map<string, EncodingStage>();
	const other = new Map<string, EncodingStage>();
	for (const stage of [
		next,
		...storedEncodingStages(config),
		...storedEncodingStages({ stages: record(config).stageAlternates }),
	]) {
		const group =
			stage.status === "RUNNING" && stage.progress === 100 ? full : other;
		const prior = group.get(stage.type);
		if (!prior || compareStage(stage, prior) < 0) group.set(stage.type, stage);
	}
	const stages: EncodingStage[] = [];
	const stageAlternates: EncodingStage[] = [];
	for (const [type, stage] of other) {
		const sample = full.get(type);
		if (!sample) {
			stages.push(stage);
			continue;
		}
		full.delete(type);
		if (stage.status === "RUNNING" && compareStage(sample, stage) < 0) {
			stages.push(sample);
			stageAlternates.push(stage);
		} else {
			stages.push(stage);
			stageAlternates.push(sample);
		}
	}
	stages.push(...full.values());
	return {
		stages: stages.sort(compareStage),
		stageAlternates: stageAlternates.sort(compareStage),
	};
}
