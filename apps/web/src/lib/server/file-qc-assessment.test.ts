import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import {
	localSceneAdvice,
	previousDecisions,
	readObservations,
} from "./file-qc-assessment";

const data = {
	rule: "VIDEO_BLACK" as const,
	durationMs: 1234,
	intake: true,
	edge: false,
	overlaps: [],
	observations: {
		continuousPts: true,
		fadeIn: true,
		fadeOut: true,
		sound: "PRESENT" as const,
		overlapMs: 0,
	},
};
function configured() {
	vi.stubEnv("BITOVP_AISA_TRANSLATION_BASE_URL", "http://127.0.0.1:8000/v1");
	vi.stubEnv("BITOVP_AISA_TRANSLATION_MODEL", "local");
}
function model(
	content: unknown = { opinion: "TRANSITION", focus: "BOTH" },
	name = "local",
) {
	return vi.fn<typeof fetch>(async () =>
		Response.json({
			model: name,
			choices: [
				{
					finish_reason: "stop",
					message: { content: JSON.stringify(content) },
				},
			],
		}),
	);
}
afterEach(() => vi.unstubAllEnvs());
it("only forwards bounded observations to the loopback model", async () => {
	configured();
	const send = model();
	const signals = {
		...data,
		filename: "hidden",
		observations: { ...data.observations, reviewNote: "hidden" },
	};
	expect(
		await localSceneAdvice(signals, "org", new AbortController().signal, send),
	).toEqual({ opinion: "TRANSITION", focus: "BOTH" });
	const [endpoint, request] = send.mock.calls[0] ?? [];
	expect(endpoint).toBe("http://127.0.0.1:8000/v1/chat/completions");
	expect(request?.body).not.toContain("hidden");
	expect(readObservations({ sceneEvidence: signals.observations })).toEqual(
		data.observations,
	);
	vi.stubEnv("BITOVP_AISA_TRANSLATION_BASE_URL", "https://example.invalid/v1");
	expect(
		await localSceneAdvice(data, "org", new AbortController().signal, send),
	).toBeNull();
	expect(send).toHaveBeenCalledTimes(1);
});
it("cannot claim an intentional transition with inadequate measurements", async () => {
	configured();
	await fc.assert(
		fc.asyncProperty(
			fc.boolean(),
			fc.boolean(),
			fc.boolean(),
			fc.boolean(),
			fc.boolean(),
			fc.integer({ min: 10, max: 5100 }),
			async (intake, edge, continuousPts, fadeIn, fadeOut, durationMs) => {
				const reply = await localSceneAdvice(
					{
						...data,
						intake,
						edge,
						durationMs,
						observations: {
							...data.observations,
							continuousPts,
							fadeIn,
							fadeOut,
						},
					},
					"org",
					new AbortController().signal,
					model(),
				);
				expect(reply?.opinion).toBe(
					intake &&
						!edge &&
						continuousPts &&
						fadeIn &&
						fadeOut &&
						durationMs <= 5000
						? "TRANSITION"
						: "UNSURE",
				);
			},
		),
	);
	for (const send of [
		model({ opinion: "PASS" }),
		model(undefined, "wrong"),
		vi.fn(async () => new Response("a".repeat(16400))),
	]) {
		expect(
			await localSceneAdvice(data, "org", new AbortController().signal, send),
		).toBeNull();
	}
});
it("counts independent decisions only once and omits stale reviews", () => {
	const previous = {
		qcJobId: "a",
		reviewedAt: new Date(1200),
		reviewStatus: "CONFIRMED",
		confirmedIntentional: true,
		qcJob: { finishedAt: new Date(1000) },
	};
	const rows = [
		previous,
		previous,
		{
			...previous,
			qcJobId: "b",
			reviewStatus: "FALSE_POSITIVE",
			confirmedIntentional: false,
		},
		{ ...previous, qcJobId: "c", reviewedAt: new Date(500) },
	];
	expect(previousDecisions(rows)).toEqual({
		intentional: 1,
		mistaken: 1,
		other: 0,
		partial: false,
	});
	expect(previousDecisions(Array(21).fill(previous)).partial).toBe(true);
});
