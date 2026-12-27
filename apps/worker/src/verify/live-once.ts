import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { MIN_SAMPLE_GAP_SEC } from "./engine-live";
import type { OnceProof } from "./live-execution";
import type { LiveRunnerDeps, LiveRunOptions } from "./runner-live";

const packets = z.object({
	video: z.number().int().positive(),
	audio: z.number().int().nonnegative(),
});
const timestamp = z.iso.datetime().transform((value) => Date.parse(value));
const eof = z.object({
	observedAt: timestamp,
	reason: z.literal("EOF"),
	progressEnd: z.literal(true),
	exitCode: z.literal(0),
	sourceSha256: z.string(),
	sourceDurationSec: z.number().positive(),
	outTimeSec: z.number().positive(),
	sourcePackets: packets,
	muxedPackets: packets,
});
const detail = z.object({
	id: z.string(),
	liveChannelId: z.string(),
	playbackMode: z.literal("ONCE"),
	sourceEtag: z.string().nullish(),
	sourceVersionId: z.string().nullish(),
	sourceGeneration: z.string().nullish(),
	sourceSize: z.string().regex(/^\d+$/).nullish(),
	sourceKey: z.string(),
	sourceBucket: z.string(),
	sourceSha256: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.nullable(),
	status: z.enum(["CREATED", "DOWNLOADING", "PUSHING", "ERROR", "STOPPED"]),
	stoppable: z.boolean(),
	playbackDispatchedAt: timestamp.nullable(),
	startedAt: timestamp.nullable(),
	stoppedAt: timestamp.nullable(),
	playbackReceipt: z.unknown(),
});

/** The Worker records dispatch before spawn, first PUSHING after spawn, and
 * an EOF receipt only after reconciling every selected stream's packets.
 * Keep observing the same session until the one deadline, including prep. */
export function observeOnce(
	deps: LiveRunnerDeps,
	sessionId: () => string | undefined,
	channelId: string,
	source: NonNullable<LiveRunOptions["feed"]>,
	requestedAt: number,
	deadline: number,
) {
	let started: number | undefined;
	let dispatch: number | undefined;
	let digest: string | undefined;
	let confirmedSource: OnceProof["source"] | undefined;
	let proof: OnceProof | undefined;
	let naturalEnd: number | undefined;
	const gap = MIN_SAMPLE_GAP_SEC * 1000;
	// All observations race one independent timer. Expiry unwinds the runner
	// into its single teardown path even if a storage read never settles.
	const create = new AbortController();
	let closed = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expired = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, Math.max(0, deadline - deps.now()));
	});
	const overrun = (): never => {
		throw new Error("ONCE observation exceeded its feed window");
	};
	async function observe<T>(pending: Promise<T>) {
		const result = await Promise.race([pending, expired.then(overrun)]);
		if (deps.now() >= deadline) overrun();
		return result;
	}

	async function poll(explicitStop = false) {
		const id = sessionId();
		if (!id) throw new Error("ONCE session was not acknowledged");
		const response = await deps.api(`/api/feeder-sessions/${id}`);
		const parsed = detail.safeParse(response.json);
		if (response.status !== 200 || !parsed.success)
			throw new Error("ONCE session could not be observed");
		const row = parsed.data;
		if (
			row.id !== id ||
			row.liveChannelId !== channelId ||
			row.sourceBucket !== source.bucket ||
			row.sourceKey !== source.key
		)
			throw new Error("ONCE session or source changed");
		if (row.status === "ERROR") throw new Error("ONCE Feeder reported ERROR");
		if (
			started === undefined &&
			(row.status === "CREATED" ||
				row.status === "DOWNLOADING" ||
				(row.status === "PUSHING" && row.startedAt === null))
		)
			return "preparing";
		const { startedAt, playbackDispatchedAt, sourceSha256 } = row;
		if (
			startedAt === null ||
			playbackDispatchedAt === null ||
			playbackDispatchedAt < requestedAt ||
			startedAt < playbackDispatchedAt ||
			startedAt > deps.now() ||
			!sourceSha256 ||
			(started !== undefined &&
				(startedAt !== started ||
					dispatch !== playbackDispatchedAt ||
					digest !== sourceSha256))
		)
			throw new Error("ONCE dispatch or source evidence is missing or changed");
		const observedSource = {
			location: `${row.sourceBucket}/${row.sourceKey}`,
			sha256: sourceSha256,
			...(row.sourceEtag ? { etag: row.sourceEtag } : {}),
			...(row.sourceGeneration ? { generation: row.sourceGeneration } : {}),
			...(row.sourceVersionId ? { versionId: row.sourceVersionId } : {}),
			...(row.sourceSize != null ? { size: Number(row.sourceSize) } : {}),
		};
		if (confirmedSource && !isDeepStrictEqual(confirmedSource, observedSource))
			throw new Error("UNATTRIBUTED: ONCE source changed");
		confirmedSource = observedSource;
		started = startedAt;
		dispatch = playbackDispatchedAt;
		digest = sourceSha256;
		if (
			row.status === "PUSHING" &&
			row.stoppedAt === null &&
			naturalEnd === undefined
		)
			return "pushing";
		if (
			row.status !== "STOPPED" ||
			row.stoppable ||
			row.stoppedAt === null ||
			row.stoppedAt > deps.now() ||
			row.stoppedAt < started
		)
			throw new Error("ONCE playback did not stop cleanly");
		// We only request a normal stop after the timed window. An earlier
		// stop needs proof of EOF, even if the stop request itself succeeded.
		if (
			explicitStop &&
			row.playbackReceipt === null &&
			row.stoppedAt >= deadline &&
			naturalEnd === undefined
		)
			return row.stoppedAt;
		const receipt = eof.safeParse(row.playbackReceipt).data;
		if (
			!receipt ||
			receipt.observedAt < started ||
			receipt.observedAt > row.stoppedAt ||
			receipt.sourceSha256 !== digest ||
			receipt.sourcePackets.video !== receipt.muxedPackets.video ||
			receipt.sourcePackets.audio !== receipt.muxedPackets.audio
		)
			throw new Error("ONCE natural EOF was not proven");
		// The supervisor sees EOF before the Worker commits STOPPED.
		// Time spent writing that record cannot extend actual playback.
		const end = Math.min(
			receipt.observedAt,
			started + 1000 * Math.min(receipt.outTimeSec, receipt.sourceDurationSec),
		);
		if (naturalEnd !== undefined && naturalEnd !== end)
			throw new Error("ONCE EOF evidence changed");
		naturalEnd = end;
		return end;
	}

	async function waitUntil(until: number, firstSample = false) {
		if (closed) overrun();
		while (!closed && deps.now() < until) {
			const state = await poll();
			if (state !== "pushing") {
				if (firstSample) throw new Error("ONCE ended before the first sample");
				return;
			}
			const remaining = Math.min(until, deadline) - deps.now();
			if (remaining <= 0) return;
			await deps.sleep(Math.min(remaining, 1000));
		}
	}

	return {
		deadline,
		observe,
		createSignal: create.signal,
		waitUntil,
		disarm() {
			closed = true;
			clearTimeout(timer);
			if (!sessionId()) create.abort();
		},
		// Reaching the deadline is normal only after both observations.
		finish() {
			return Promise.race([expired, waitUntil(deadline)]);
		},
		async waitForStart() {
			while (!closed && deps.now() + gap <= deadline) {
				const state = await poll();
				if (state === "pushing") return;
				if (state !== "preparing") break;
				await deps.sleep(1000);
			}
			throw new Error("ONCE playback did not start in time for two samples");
		},
		evidence() {
			if (!proof) throw new Error("UNKNOWN: ONCE incomplete observation");
			return proof;
		},
		async alreadyStopped(body: unknown) {
			const details = (
				body as { details?: { code?: unknown; status?: unknown } } | null
			)?.details;
			return (
				details?.code === "FEEDER_STOP_NOT_NEEDED" &&
				details.status === "STOPPED" &&
				typeof (await poll()) === "number"
			);
		},
		async fedSeconds(firstCompletedAt: number, secondCompletedAt: number) {
			const end = await poll(true);
			if (
				typeof end !== "number" ||
				started === undefined ||
				firstCompletedAt < started ||
				// The EOF receipt may predate the poll returning it. Neither a
				// slow poll nor a slow second read may count as playback.
				end < secondCompletedAt ||
				secondCompletedAt - firstCompletedAt < gap ||
				secondCompletedAt > deadline ||
				!confirmedSource
			)
				throw new Error("ONCE playback did not cover both samples");
			if (end > deadline + 5_000)
				throw new Error(
					"ONCE stop exceeded the five-second confirmation allowance",
				);
			proof = {
				first: firstCompletedAt,
				second: secondCompletedAt,
				end,
				deadline,
				source: confirmedSource,
			};
			return (end - started) / 1000;
		},
	};
}
