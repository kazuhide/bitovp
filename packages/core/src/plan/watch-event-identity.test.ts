import { expect, it } from "vitest";
import {
	canPinWatchReference,
	compareWatchEvent,
	watchEventIdentity,
} from "./watch-event-identity";

it("only admits references that the storage driver can pin exactly", () => {
	expect(
		canPinWatchReference("GCS_SERVICE_ACCOUNT", {
			generation: "1724800000000000",
		}),
	).toBe(true);
	for (const generation of ["9007199254740993", "0", "1.0", undefined])
		expect(
			canPinWatchReference("GCS_SERVICE_ACCOUNT", { generation, etag: "abc" }),
		).toBe(false);
	expect(canPinWatchReference("GCS_HMAC", { etag: '"abc"' })).toBe(true);
	for (const etag of [" * ", "", undefined])
		expect(canPinWatchReference("AWS_S3", { etag })).toBe(false);
});

it("distinguishes versioned and historical Azure events without dropping ETag proof", () => {
	const rule = {
		triggerMode: "AZURE_EVENT_GRID",
		credential: { provider: "AZURE_BLOB" },
	};
	const event = {
		provider: "AZURE_BLOB",
		accountName: "original",
		etag: "0xabc",
	};
	const current = { size: 15, etag: '"0xabc"', versionId: "v2" };
	for (const versionId of [undefined, "v1", "v2"]) {
		const saved = watchEventIdentity(rule, {
			size: 15n,
			s3Event: { ...event, ...(versionId ? { versionId } : {}) },
		});
		if (!saved) throw new Error("Valid Azure receipt rejected");
		expect(compareWatchEvent(saved, 15n, current)).toBe(
			versionId === "v1" ? "changed" : "match",
		);
		expect(compareWatchEvent(saved, 15n, { ...current, etag: "0xdef" })).toBe(
			"changed",
		);
		expect(compareWatchEvent(saved, 15n, { size: 15 })).toBe("unverified");
		expect(
			compareWatchEvent(saved, 15n, { ...current, versionId: undefined }),
		).toBe(versionId ? "changed" : "match");
	}
	expect(
		watchEventIdentity(rule, {
			size: 15n,
			s3Event: { ...event, versionId: "" },
		}),
	).toBeNull();
});
