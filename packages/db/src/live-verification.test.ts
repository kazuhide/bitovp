import { describe, expect, it } from "vitest";
import {
	LiveVerificationConflict,
	readExecutionEvents,
} from "./live-verification";

const target = { channelId: "c", runId: "A", encodingId: "a", generation: 1 };
const feed = { operation: "feed", requestId: "r", bodySha256: "f".repeat(64) };
const events = [
	{ eventType: "LIVE_BOUND", details: target },
	{ eventType: "LIVE_PREPARED", details: feed },
	{ eventType: "LIVE_ACCEPTED", details: { ...feed, issuedId: "f" } },
];
describe("append-only Live acceptance", () => {
	it("reloads an unacknowledged receipt without creating another feeder", () => {
		expect(readExecutionEvents(events)).toMatchObject({
			target,
			feed: { ...feed, issuedId: "f" },
		});
		expect(readExecutionEvents(events.slice(0, 2))).toMatchObject({
			target,
			feed,
		});
	});
	it.each([
		[{ eventType: "LIVE_BOUND", details: { ...target, runId: "B" } }],
		[{ eventType: "LIVE_PREPARED", details: { ...feed, operation: "record" } }],
		[{ eventType: "LIVE_ACCEPTED", details: { ...feed, issuedId: "b" } }],
	])("rejects a conflicting or reused identity %j", (event) => {
		expect(() => readExecutionEvents([...events, event])).toThrow(
			LiveVerificationConflict,
		);
	});
});
