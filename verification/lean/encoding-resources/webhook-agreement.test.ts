import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { classifyProviderStatusWord } from "../../../packages/core/src/live/provider-lifecycle.ts";
import {
	canWaitForVodWebhooks,
	compareStage,
	webhookRouteIdentity,
	deliveryIdentity,
	mergeEncodingStages,
	readEncodingStage,
} from "../../../packages/core/src/webhooks/encoding-observation.ts";
import { resolveHeartbeatMode } from "../../../packages/core/src/webhooks/heartbeat-registration.ts";

type Cases = {
	coverage: { age: number; key: string; keys: string[]; accepted: boolean }[];
	versions: (string | null)[];
	modes: string[][];
	deliveries: {
		scope: string;
		eventId: string | null;
		id: string | null;
		payload: string;
	}[];
	same: boolean[][];
	stages: {
		observedNs: number;
		status: string;
		progress: number | null;
		name: string;
	}[];
	prefer: boolean[][];
	signals: { api: boolean; status: string }[];
	confirmed: boolean[];
};

const checks: Cases = JSON.parse(
	execFileSync("lean", ["-DwarningAsError=true", "--run", "Webhook.lean"], {
		cwd: new URL(".", import.meta.url),
		encoding: "utf8",
		timeout: 30_000,
	}),
);

test("only fresh samples and complete terminal coverage on the same key and ingress reduce polling", () => {
	const identity = (value: string, n: number) => {
		const [id, origin] = value.split("@");
		return webhookRouteIdentity(
			id || null,
			origin
				? "https://" +
						origin +
						".test/api/webhooks/bitmovin/j/" +
						String(n).repeat(22)
				: null,
		);
	};
	assert.equal(checks.coverage.length, 1280);
	for (const { age, key, keys, accepted } of checks.coverage)
		assert.equal(
			canWaitForVodWebhooks(age, identity(key, 9), keys.map(identity)),
			accepted,
		);
});
test("a heartbeat subscription requires a supported resolved release", () => {
	const { versions, modes } = checks;
	assert.equal(versions.length, 14);
	assert.deepEqual(
		versions.map((request) =>
			versions.map((selected) => resolveHeartbeatMode(request, selected)),
		),
		modes,
	);
});

test("different progress events survive a shared notification ID", () => {
	const identities = checks.deliveries.map(({ scope, ...input }) => {
		const body = { ...input, notificationId: "subscription" };
		return deliveryIdentity(scope, body, Buffer.from(JSON.stringify(body)));
	});
	assert.equal(identities.length, 36);
	assert.deepEqual(
		identities.map((a) => identities.map((b) => a === b)),
		checks.same,
	);
});

test("the stage projection agrees with Lean, including sub-millisecond ordering", () => {
	const stages = checks.stages.map(({ observedNs, status, progress, name }) => {
		const stage = readEncodingStage(
			{
				triggeredAt: `2026-12-16T10:00:00.${String(observedNs).padStart(9, "0")}Z`,
				encodingStatus: { status, progress, type: name },
			},
			new Date(0),
		);
		assert.ok(stage);
		return stage;
	});
	assert.equal(stages.length, 72);
	for (const [i, a] of stages.entries()) {
		for (const [j, b] of stages.entries()) {
			const preferA = checks.prefer[i]?.[j];
			assert.equal(compareStage(a, b) <= 0, preferA);
			const [first, second] = preferA ? [a, b] : [b, a];
			assert.deepEqual(
				mergeEncodingStages([a], b),
				a.type === b.type ? [first] : [first, second],
			);
		}
	}
});

test("only provider readbacks supply status words to the lifecycle classifier", () => {
	// The worker's wake/readback path is exercised by executor-status-retry.test.ts.
	const { signals, confirmed } = checks;
	assert.equal(signals.length, 16);
	assert.deepEqual(
		signals.map(
			({ api, status }) =>
				classifyProviderStatusWord(api ? status : undefined) === "TERMINAL",
		),
		confirmed,
	);
});
