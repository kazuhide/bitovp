import fc from "fast-check";
import { expect, it } from "vitest";
import { shouldRefreshWebhooks } from "./delivery-refresh";

const heartbeat = "LIVE_ENCODING_HEARTBEAT";
const padding = fc
	.array(
		fc.constantFrom(" ", "\n", "\t", "\u00a0", "\u2028", "\u3000", "\ufeff"),
	)
	.map((chars) => chars.join(""));

it("refreshes only for one changed, verified row with a named non-heartbeat event", () => {
	fc.assert(
		fc.property(
			padding,
			fc
				.fullUnicodeString()
				.filter((s) => s.trim() !== "" && s.trim() !== heartbeat),
			padding,
			fc.double().filter((n) => n !== 1),
			(before, name, after, otherCount) => {
				const event = before + name + after;
				expect(shouldRefreshWebhooks(true, event, 1)).toBe(true);
				expect(shouldRefreshWebhooks(false, event, 1)).toBe(false);
				for (const count of [0, 2, otherCount]) {
					expect(shouldRefreshWebhooks(true, event, count)).toBe(false);
				}
				for (const ignored of [
					null,
					before + after,
					before + heartbeat + after,
				]) {
					expect(shouldRefreshWebhooks(true, ignored, 1)).toBe(false);
				}
			},
		),
		{ seed: 1218, numRuns: 1_000 },
	);
});
