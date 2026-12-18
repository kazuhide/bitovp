import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { vodCadenceMs } from "../../../apps/worker/src/orchestrator/vod-cadence.ts";
import { classifyHistoryProbe } from "../../../apps/worker/src/webhooks/history-counts.ts";
import {
 coversCompletion,
 coversLiveWindow,
 coversRemoval,
 deliveryDifference,
 pollWithoutReceipt,
} from "../../../apps/web/src/lib/webhook-delivery.ts";
import { classifyProviderStatusWord } from "../../../packages/core/src/live/provider-lifecycle.ts";
import { shouldRefreshWebhooks } from "../../../packages/core/src/webhooks/delivery-refresh.ts";
import {
	canWaitForVodWebhooks,
	compareStage,
	deliveryIdentity,
	historyReceiptDisposition,
	mergeEncodingStages,
	mergeStageEvidence,
	notificationResource,
	readEncodingStage,
	webhookRouteIdentity,
} from "../../../packages/core/src/webhooks/encoding-observation.ts";
import { resolveHeartbeatMode } from "../../../packages/core/src/webhooks/heartbeat-registration.ts";

type StageFixture = {
	observedNs: number;
	status: string;
	progress: number | null;
	name: string;
};

type Cases = {
	refreshCases: [boolean, string | null, number, boolean][];
	probeCases: [number, number, number, string][];
	liveWindowCases: [boolean, boolean, number, number, number, number, number | null, boolean][];
	removalCases: [boolean, boolean, number | null, number | null, boolean][];
	subscriptionCases: [number, number, number | null, number | null, number, boolean][];
	receiptCases: [Record<string, unknown>, string, string | null, string][];
	deliveryCases: [boolean, number | null, number | null, number | null, number | null, boolean | null, number | null][];
	cadenceCases: [number, number, number, number, number, number][];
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
	stages: StageFixture[];
	traces: {
		input: StageFixture[];
		stages: StageFixture[];
		stageAlternates: StageFixture[];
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

function fromLean({ observedNs, status, progress, name }: StageFixture) {
	const stage = readEncodingStage(
		{
			triggeredAt: `2026-12-16T10:00:00.${String(observedNs).padStart(9, "0")}Z`,
			encodingStatus: { status, progress, type: name },
		},
		new Date(0),
	);
	assert.ok(stage);
	assert.equal(stage.type, name);
	assert.equal(stage.status, status);
	assert.equal(stage.progress, progress);
	return stage;
}

function* permutations<T>(items: T[]): Generator<T[]> {
	if (!items.length) {
		yield [];
		return;
	}
	for (const [index, item] of items.entries()) {
		for (const rest of permutations(items.filter((_, i) => i !== index)))
			yield [item, ...rest];
	}
}

test("explicit stage completion survives running 100% until a restart, in every delivery order", () => {
	assert.equal(checks.traces.length, 482);
	let orders = 0;
	for (const { input, stages, stageAlternates } of checks.traces) {
		const expected = {
			stages: stages.map(fromLean),
			stageAlternates: stageAlternates.map(fromLean),
		};
		for (const order of permutations(input.map(fromLean))) {
			orders++;
			const result = order.reduce<ReturnType<typeof mergeStageEvidence>>(
				mergeStageEvidence,
				{ stages: [], stageAlternates: [] },
			);
			assert.deepEqual(result, expected);
			// A stored projection must survive both a reload and a replay.
			assert.deepEqual(
				order.reduce(mergeStageEvidence, JSON.parse(JSON.stringify(result))),
				expected,
			);
		}
	}
	assert.equal(orders, 3_432);
});

test("the stage projection agrees with Lean, including sub-millisecond ordering", () => {
	const stages = checks.stages.map(fromLean);
	assert.equal(stages.length, 108);
	assert.ok(stages.some((s) => s.type === "Analysis"));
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

test("the first uncertain removal closes coverage even if confirmation comes later", () => {
	assert.equal(checks.removalCases.length, 100);
	for (const [tracked, retired, finish, attempt, valid] of checks.removalCases) {
		assert.equal(coversRemoval(tracked, retired, finish, attempt), valid);
	}
});

test("a retained or replaced subscription cannot establish API order across a reset or a late registration", () => {
    assert.equal(checks.subscriptionCases.length, 1600);
    for (const [created, purged, registered, finish, through, valid] of checks.subscriptionCases) {
        assert.equal(coversCompletion(created, purged, registered, finish, through), valid);
    }
});

test("verified inbox writes refresh the event view exactly as in Lean", () => {
	assert.equal(checks.refreshCases.length, 80);
	for (const [signed, event, rows, expected] of checks.refreshCases) {
		assert.equal(shouldRefreshWebhooks(signed, event, rows), expected);
	}
});

test("only a matching empty probe confirms first-page totals", () => {
	assert.equal(checks.probeCases.length, 324);
	for (const [first, total, rows, expected] of checks.probeCases) {
		assert.equal(classifyHistoryProbe(first, total, rows), expected);
	}
});

test("only matching triggers count against FIRED history and resolutions have no execution target", () => {
	assert.equal(checks.receiptCases.length, 300);
	for (const [body, event, hook, expected] of checks.receiptCases) {
		const context = JSON.stringify({ body, event, hook });
		assert.equal(
			historyReceiptDisposition(body, event, "r", hook),
			expected,
			context,
		);
		if (body.state !== undefined && body.state !== "FIRED")
			assert.equal(notificationResource(body, event), null, context);
	}
});

test("only state-backed notifications have a count delta, independent of API-first evidence", () => {
	assert.equal(checks.deliveryCases.length, 432);
	for (const [complete, fired, muted, verified, gap, apiFirst, direct] of checks.deliveryCases) {
		const counts = {
			history: complete ? "complete" as const : "partial" as const,
			capturedAt: "2026-12-17T01:00:00Z",
			fired, muted, verified,
		};
		assert.equal(deliveryDifference({ ...counts, kind: "encodingStatusChanged" }), gap);
		assert.equal(deliveryDifference({ ...counts, kind: "liveManifestReady" }), direct);
		assert.equal(pollWithoutReceipt(complete, fired, verified), apiFirst);
	}
});

test("sender and receiver cadence agree with Lean across both age and spacing boundaries", () => {
	assert.equal(checks.cadenceCases.length, 2048);
	for (const [base, observed, received, sentGap, arrivalGap, interval] of checks.cadenceCases)
		assert.equal(vodCadenceMs(base, observed, received, sentGap, arrivalGap), interval);
});

test("Live receipt coverage agrees with Lean at start, confirmation, snapshot and removal boundaries", () => {
	assert.equal(checks.liveWindowCases.length, 3072);
	for (const [dispatched, retired, start, confirmed, through, until, removal, expected] of checks.liveWindowCases) {
		const window = { dispatched, retired, start, confirmed, through, until, removal };
		assert.equal(coversLiveWindow(window), expected, JSON.stringify(window));
	}
});
