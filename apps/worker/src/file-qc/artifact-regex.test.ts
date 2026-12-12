import {
	type ArtifactConstraint,
	artifactConstraintSchema,
	evaluateArtifactConstraint,
} from "@bitovp/core";
import { describe, expect, it, vi } from "vitest";
import { matchFileQcArtifactRegex } from "./artifact-regex";

const rule = artifactConstraintSchema.parse({
	id: "CODEC_TAG",
	requirement: "Codec tag uses the delivery prefix",
	path: "video.0.codecTag",
	expect: { regex: "^delivery:" },
});
const facts = { video: [{ codecTag: "delivery:é" }] };

describe("artifact regex evidence", () => {
	it("matches the exact measured string and passes bound evidence to the evaluator", async () => {
		const evidence = await matchFileQcArtifactRegex(
			rule,
			facts,
			new AbortController().signal,
		);
		expect(evidence).toEqual({
			pattern: "^delivery:",
			input: "delivery:é",
			matched: true,
		});
		expect(evaluateArtifactConstraint(rule, facts, evidence)).toBe("pass");
		expect(
			evaluateArtifactConstraint(
				rule,
				{ video: [{ codecTag: "delivery:other" }] },
				evidence,
			),
		).toBe("unmeasuredFail");
	});

	it("distinguishes a completed mismatch from unavailable matching", async () => {
		const differentTag = { video: [{ codecTag: "Delivery:é" }] };
		const evidence = await matchFileQcArtifactRegex(
			rule,
			differentTag,
			new AbortController().signal,
		);
		expect(evidence?.matched).toBe(false);
		expect(evaluateArtifactConstraint(rule, differentTag, evidence)).toEqual({
			fail: { reason: "mismatch" },
		});

		const invalidRule: ArtifactConstraint = { ...rule, expect: { regex: "(" } };
		await expect(
			matchFileQcArtifactRegex(
				invalidRule,
				facts,
				new AbortController().signal,
			),
		).resolves.toBeUndefined();
	});

	it("leaves missing, non-string and oversized facts unmodified", async () => {
		const signal = new AbortController().signal;
		await expect(matchFileQcArtifactRegex(rule, {}, signal)).resolves.toBe(
			undefined,
		);
		await expect(
			matchFileQcArtifactRegex(rule, { video: [{ codecTag: 0 }] }, signal),
		).resolves.toBeUndefined();
		const oversized = {
			video: [{ codecTag: `delivery:${"é".repeat(16_384)}` }],
		};
		const evidence = await matchFileQcArtifactRegex(rule, oversized, signal);
		expect(evidence).toBeUndefined();
		expect(evaluateArtifactConstraint(rule, oversized, evidence)).toBe(
			"unmeasuredFail",
		);
	});

	it("discards the result and joins the thread when the deadline expires", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const pending = matchFileQcArtifactRegex(
				rule,
				facts,
				new AbortController().signal,
			);
			vi.runAllTimers();
			const evidence = await pending;
			expect(evidence).toBeUndefined();
			expect(evaluateArtifactConstraint(rule, facts, evidence)).toBe(
				"unmeasuredFail",
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it("propagates cancellation before and during matching", async () => {
		const controller = new AbortController();
		const reason = new Error("lease cancelled");
		const pending = matchFileQcArtifactRegex(rule, facts, controller.signal);
		controller.abort(reason);
		await expect(pending).rejects.toBe(reason);
		await expect(
			matchFileQcArtifactRegex(rule, facts, controller.signal),
		).rejects.toBe(reason);
	});
});
