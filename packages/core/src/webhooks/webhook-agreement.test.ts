import fc from "fast-check";
import { expect, it } from "vitest";
import {
	canWaitForVodWebhooks,
	compareStage,
	deliveryIdentity,
	type EncodingStage,
	mergeEncodingStages,
	mergeStageEvidence,
	notificationResource,
	readEncodingStage,
	storedEncodingStages,
	webhookRouteIdentity,
} from "./encoding-observation";

const stage = fc.record({
	type: fc.constantFrom(
		"Input file download",
		"Input file analysis",
		"Analysis",
		"Per-Title analysis",
		"Encoding",
		"Progressive Muxing",
	),
	status: fc.constantFrom("RUNNING", "FINISHED", "ERROR"),
	progress: fc.option(
		fc.oneof(
			fc.constantFrom(0, 100),
			fc.integer({ min: 0, max: 10000 }).map((x) => x / 100),
		),
	),
	// Exercise ties, newer tasks restarting at 0%, and timestamps within one millisecond.
	observedAt: fc
		.oneof(
			fc.constantFrom(0, 1, 10, 1000000),
			fc.integer({ min: 0, max: 999999999 }),
		)
		.map((ns) => `2026-12-17T00:00:01.${String(ns).padStart(9, "0")}Z`),
});

it("keeps each stage's newest observation through reordering, retries and reloading", () => {
	fc.assert(
		fc.property(
			fc.array(stage, { minLength: 1, maxLength: 25 }),
			(generated) => {
				const rows = generated.map((sample) => {
					const row = readEncodingStage(
						{
							triggeredAt: sample.observedAt,
							encodingStatus: sample,
						},
						new Date("2026-12-17T00:05:00Z"),
					);
					if (!row) throw new Error("Valid sample was discarded");
					return row;
				});
				const merged = rows.reduce<EncodingStage[]>(mergeEncodingStages, []);
				expect(merged).toEqual(
					[...rows].reverse().reduce<EncodingStage[]>(mergeEncodingStages, []),
				);
				expect(
					rows.reduce(
						mergeEncodingStages,
						storedEncodingStages({ stages: merged }),
					),
				).toEqual(merged);
				const types = new Set(rows.map((x) => x.type));
				expect(merged).toHaveLength(types.size);
				for (const type of types) {
					const samples = rows.filter((x) => x.type === type);
					const latest = merged.find((x) => x.type === type);
					const highestTime = generated
						.filter((x) => x.type === type)
						.map((x) => x.observedAt)
						.sort()
						.at(-1);
					// Compare independently using the original fixed-width timestamps.
					expect(`${latest?.observedAt.slice(0, -1).padEnd(29, "0")}Z`).toBe(
						highestTime,
					);
					expect(samples).toContainEqual(latest);
				}
				expect(storedEncodingStages({ stages: merged })).toEqual(merged);
			},
		),
		{ numRuns: 500, seed: 37635 },
	);
});

it("normalizes equivalent provider times and never substitutes receipt time", () => {
	const read = (triggeredAt?: string) =>
		readEncodingStage(
			{
				triggeredAt,
				encodingStatus: { type: "Encoding", status: "RUNNING", progress: 25 },
			},
			new Date("2026-12-17T00:05:00Z"),
		);
	expect(read("2026-12-17T09:00:01.123000100+09:00")?.observedAt).toBe(
		"2026-12-17T00:00:01.1230001Z",
	);
	expect(read("2026-12-17T09:00:01.123000+09:00")).toEqual(
		read("2026-12-17T00:00:01.123Z"),
	);
	expect(read()).toBeNull();
	expect(read("unavailable")).toBeNull();
});

it("orders tied and fractional observations consistently across three deliveries", () => {
	fc.assert(
		fc.property(stage, stage, stage, (a, b, c) => {
			expect(
				Math.sign(compareStage(a, b)) + Math.sign(compareStage(b, a)),
			).toBe(0);
			if (compareStage(a, b) <= 0 && compareStage(b, c) <= 0)
				expect(compareStage(a, c)).toBeLessThanOrEqual(0);
		}),
		{ numRuns: 1500, seed: 28503 },
	);
});

it("separates subscriptions' repeated notifications by event, fallback id or body", () => {
	fc.assert(
		fc.property(
			fc.uuid(),
			fc.uuid(),
			fc.uuid(),
			fc.uuid(),
			(scope, other, first, second) => {
				fc.pre(first !== second && scope !== other);
				const key = (
					receiver: string,
					payload: string,
					eventId?: string,
					id?: string,
				) => {
					const body = {
						notificationId: "same-subscription",
						payload,
						eventId,
						id,
					};
					return deliveryIdentity(
						receiver,
						body,
						Buffer.from(JSON.stringify(body)),
					);
				};
				expect(key(scope, "x", first, first)).toBe(
					key(scope, "y", first, second),
				);
				expect(key(scope, "x", undefined, first)).toBe(
					key(scope, "y", " ", first),
				);
				const keys = [
					key(scope, "x", first),
					key(scope, "x", second),
					key(other, "x", first),
					key(scope, "x", undefined, first),
					key(scope, "x"),
					key(scope, "y"),
				];
				expect(new Set(keys).size).toBe(keys.length);
			},
		),
		{ numRuns: 500, seed: 171225 },
	);
});

it("rejects contradictory ownership evidence for all ordinary callback types", () => {
	fc.assert(
		fc.property(
			fc.uuid(),
			fc.uuid(),
			fc.constantFrom(
				"ENCODING_FINISHED",
				"ENCODING_ERROR",
				"ENCODING_TRANSFER_ERROR",
				"ENCODING_STATUS_CHANGED",
				"LIVE_MANIFEST_READY",
				"LIVE_INPUT_STREAM_CHANGED",
				"MANIFEST_FINISHED",
				"MANIFEST_ERROR",
			),
			(id, other, kind) => {
				fc.pre(id !== other);
				const field = kind.startsWith("MANIFEST_")
					? "manifestId"
					: "encodingId";
				const nested = field === "manifestId" ? "manifest" : "encoding";
				const valid = {
					[field]: id,
					[nested]: { id },
					triggeredForResourceId: id,
					resourceId: id,
					state: "FIRED",
				};
				expect(notificationResource(valid, kind)?.id).toBe(id);
				for (const key of [field, "triggeredForResourceId", "resourceId"])
					expect(
						notificationResource({ ...valid, [key]: other }, kind),
					).toBeNull();
				expect(
					notificationResource({ ...valid, [nested]: { id: other } }, kind),
				).toBeNull();
				expect(
					notificationResource({ ...valid, state: "RESOLVED" }, kind),
				).toBeNull();
			},
		),
		{ numRuns: 250, seed: 140001 },
	);
});

it("never reduces polling for a partial ingress or signing key rotation, stale receipt or future sample", () => {
	const key = fc.constantFrom("a", "b", null);
	const route = fc.record({
		key,
		base: fc.constantFrom("a.test", "b.test", null),
	});
	const identity = (
		r: { key: string | null; base: string | null },
		i: number,
	) =>
		webhookRouteIdentity(
			r.key,
			r.base &&
				"https://" +
					r.base +
					"/api/webhooks/bitmovin/j/" +
					String(i).repeat(22),
		);
	fc.assert(
		fc.property(
			fc.integer({ min: -1000, max: 65_000 }),
			route,
			fc.array(route, { minLength: 0, maxLength: 4 }),
			(age, current, hooks) => {
				expect(
					canWaitForVodWebhooks(age, identity(current, 9), hooks.map(identity)),
				).toBe(
					age >= 0 &&
						age <= 60_000 &&
						current.key !== null &&
						current.base !== null &&
						hooks.filter(
							(x) => x.key === current.key && x.base === current.base,
						).length === 3 &&
						hooks.length === 3,
				);
			},
		),
		{ numRuns: 1000 },
	);
});

it("keeps a bounded, order-independent stage projection across completion, 100% and restart", () => {
	fc.assert(
		fc.property(fc.array(stage, { minLength: 1, maxLength: 28 }), (samples) => {
			const parsed = samples.map((s) => {
				const row = readEncodingStage(
					{ triggeredAt: s.observedAt, encodingStatus: s },
					new Date(0),
				);
				if (!row) throw new Error("Unexpected invalid stage");
				return row;
			});
			const fold = (rows: EncodingStage[]) =>
				rows.reduce<ReturnType<typeof mergeStageEvidence>>(
					(cfg, row) =>
						mergeStageEvidence(JSON.parse(JSON.stringify(cfg)), row),
					{ stages: [], stageAlternates: [] },
				);
			const result = fold(parsed);
			expect(fold([...parsed].reverse())).toEqual(result);
			expect(fold([...parsed, ...parsed])).toEqual(result);
			const types = new Set(parsed.map((s) => s.type));
			expect(result.stages).toHaveLength(types.size);
			expect(result.stageAlternates.length).toBeLessThanOrEqual(types.size);
			for (const type of types) {
				const group = parsed.filter((s) => s.type === type).sort(compareStage);
				const decisive = group.find(
					(s) => s.status !== "RUNNING" || s.progress !== 100,
				);
				const expected =
					decisive && decisive.status !== "RUNNING" ? decisive : group[0];
				expect(result.stages.find((s) => s.type === type)).toEqual(expected);
			}
		}),
		{ numRuns: 500, seed: 61217 },
	);
});
