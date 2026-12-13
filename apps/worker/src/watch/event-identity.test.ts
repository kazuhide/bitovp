import { expect, it, vi } from "vitest";
import { verifyWatchObject } from "./event-identity";

const rule = {
	triggerMode: "GCS_PUBSUB",
	credential: { provider: "GCS_SERVICE_ACCOUNT" },
};
const observation = {
	size: 123n,
	s3Event: {
		provider: "GCS_SERVICE_ACCOUNT",
		generation: "999999999999999999",
	},
};

it("rejects a mismatched receipt, trigger or credential before reaching storage", async () => {
	const read = vi.fn(async () => ({
		size: 123,
		generation: "999999999999999999",
	}));
	for (const altered of [
		{ ...rule, triggerMode: "AWS_S3_EVENT" },
		{ ...rule, credential: { provider: "GCS_HMAC" } },
	]) {
		expect(await verifyWatchObject(altered, observation, read)).toMatchObject({
			state: "ERROR",
		});
	}
	expect(
		await verifyWatchObject(
			rule,
			{ ...observation, s3Event: { etag: "aws" } },
			read,
		),
	).toMatchObject({ state: "ERROR" });
	expect(read).not.toHaveBeenCalled();
});

it("requires size and generation for GCS even if storage reports an ETag", async () => {
	const check = (data: { size: number; etag?: string; generation?: string }) =>
		verifyWatchObject(rule, observation, async () => data);
	expect(await check({ size: 123, etag: "123" })).toMatchObject({
		state: "ERROR",
	});
	expect(
		await check({ size: 124, generation: "999999999999999999" }),
	).toMatchObject({ state: "SKIPPED" });
	expect(
		await check({ size: 123, generation: "999999999999999999" }),
	).toBeNull();
});

it("classifies provider failures and leaves retryable errors to the notification pump", async () => {
	const verify = (error: unknown) =>
		verifyWatchObject(rule, observation, async () => {
			throw error;
		});
	expect(await verify({ code: 404 })).toMatchObject({ state: "SKIPPED" });
	expect(await verify({ statusCode: 403 })).toMatchObject({ state: "ERROR" });
	await expect(verify({ statusCode: 429 })).rejects.toMatchObject({
		statusCode: 429,
	});
});

it("retains strict AWS version equality including an absent version", async () => {
	const aws = {
		triggerMode: "AWS_S3_EVENT",
		credential: { provider: "AWS_S3" },
	};
	const legacy = { size: 123n, s3Event: { etag: "abc", sequencer: "a" } };
	expect(
		await verifyWatchObject(aws, legacy, async () => ({
			size: 123,
			etag: '"abc"',
		})),
	).toBeNull();
	expect(
		await verifyWatchObject(aws, legacy, async () => ({
			size: 123,
			etag: '"abc"',
			versionId: "other",
		})),
	).toMatchObject({ state: "SKIPPED" });
});
