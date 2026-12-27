import {
	LIVE_VERIFICATION_PATH,
	type LiveExecution,
	type LiveVerificationRequest,
} from "@bitovp/core";
import type { LiveRunnerDeps } from "./runner-live";

/** Test-only v1 adapter for the stateful product fixtures. Keep channel /
 * feeder simulation separate from the transport and journal. */
export function withVerificationServer(
	deps: LiveRunnerDeps,
	scenario: string,
	prior: Partial<LiveExecution> = {},
): LiveRunnerDeps {
	const execution: LiveExecution = {
		verificationId: "v",
		organizationId: "org",
		scenario,
		...prior,
	};
	return {
		...deps,
		journal: {
			load: async () => structuredClone(execution),
			bind: async (target) => {
				execution.target = target;
			},
			prepare: async (_target, request) => {
				execution[request.operation] = request;
			},
		},
		api: async (path, init) => {
			if (
				path.startsWith(`${LIVE_VERIFICATION_PATH}?`) &&
				path.includes("&requestId=")
			) {
				const id = new URL(path, "http://test").searchParams.get("requestId");
				const request = [execution.feed, execution.record].find(
					(entry) => entry?.requestId === id,
				);
				return {
					status: 200,
					json: {
						version: 1,
						verificationId: execution.verificationId,
						target: execution.target,
						request,
						...(request?.operation === "feed" &&
							request.issuedId && { dispatch: "QUEUED" }),
					},
				};
			}
			if (path.startsWith(`${LIVE_VERIFICATION_PATH}?`))
				return { status: 200, json: { version: 1, ...execution } };
			if (path === LIVE_VERIFICATION_PATH) {
				const message = init?.body as LiveVerificationRequest & {
					action?: string;
					feederId?: string;
					body: unknown;
				};
				if (message.action === "create")
					return deps.api("/api/live-channels", {
						...init,
						body: message.body,
					});
				if (message.action) {
					return deps.api(
						message.feederId
							? `/api/feeder-sessions/${message.feederId}/actions`
							: `/api/live-channels/${message.target.channelId}/actions`,
						{
							method: "POST",
							body: { action: "stop", target: message.target },
						},
					);
				}
				const op = message.request.operation;
				const response = await deps.api(
					op === "feed"
						? "/api/feeder-sessions"
						: `/api/live-channels/${message.target.channelId}/live-to-vod`,
					{ ...init, body: message.body },
				);
				const issued = response.json as {
					id?: string;
					attemptId?: string;
				} | null;
				if (response.status < 300)
					execution[op] = {
						...message.request,
						issuedId: op === "feed" ? issued?.id : issued?.attemptId,
					};
				return response;
			}
			if (init?.method === "POST" && path !== "/api/live-channels")
				throw new Error(`unversioned Live mutation: ${path}`);
			return deps.api(path, init);
		},
	};
}

import { verificationIntentClosureDigest } from "@bitovp/core";
import type { LiveCleanupSeal } from "./live-cleanup-seal";

export function verifiedExecution(scenario: string) {
	const target = {
		channelId: "chan-1",
		runId: "run-1",
		encodingId: "enc-1",
		generation: 1,
	};
	const id =
		scenario === "live-b"
			? "10000000-0000-4000-8000-000000000003"
			: "10000000-0000-4000-8000-000000000002";
	const execution = {
		target,
		verificationId: id,
		scenario,
		organizationId: "org",
		scan: { generation: "1", count: 0, ids: [] },
	};
	const established = { established: true, detail: "confirmed" };
	const cleanup: LiveCleanupSeal = {
		execution,
		channelId: target.channelId,
		liveChannelRunId: target.runId,
		providerEncodingId: target.encodingId,
		providerStreamIds: {},
		providerOutputIds: {},
		productStopProjection: established,
		providerTerminal: established,
		localTerminal: established,
		feederProcessGone: established,
		hostProcessGone: established,
		queueDrained: established,
		tokenRequired: false,
		tokenCleanup: established,
		localClean: true,
		clean: true,
	};
	const keys = [
		"local:LIVE_CHANNEL:chan-1",
		"provider:BITMOVIN_ENCODING:enc-1",
	];
	const closure = {
		verificationKey: `verify:run:${scenario}:LIVE_CHANNEL`,
		requestSha256: "e".repeat(64),
		state: "TERMINAL" as const,
		cleanupState: "CLEANED" as const,
		providerIds: ["enc-1"],
		possiblyCreatedKeys: keys,
		cleanedResourceKeys: keys,
		candidates: null,
		readback: { cleanup },
	};
	const intent = {
		id,
		scenario,
		kind: "LIVE_CHANNEL" as const,
		...closure,
		resourceName: scenario,
		localId: "chan-1",
		providerId: "enc-1",
		closureDigest: verificationIntentClosureDigest(closure),
		error: null,
		recoveryOwner: null,
		recoveryLeaseUntil: null,
		recoveryGeneration: 0,
		events: [
			{
				sequence: 1,
				eventType: "LIVE_BOUND",
				fromState: null,
				toState: null,
				cleanupState: null,
				details: target,
				createdAt: new Date("2026-08-31T00:00:59.000Z"),
			},
		],
	};
	return { intent, cleanup, execution };
}

/** Small receipt for tests focused on the independent report floors. */
export function completeLiveResult(scenario: string) {
	const { cleanup } = verifiedExecution(scenario);
	return {
		cleanup,
		evidence: [
			{
				version: 1,
				scenario,
				outputLeg: "hls@origin",
				role: "ORIGIN",
				kind: "HLS",
				complete: true,
				missing: [],
				children: [],
				probes: [],
				progression: { detail: "complete fixture" },
				channel: {
					channelId: cleanup.channelId,
					liveChannelRunId: cleanup.liveChannelRunId,
					providerEncodingId: cleanup.providerEncodingId,
				},
				source: { location: "in/movie" },
				providerTerminal: { encodingId: cleanup.providerEncodingId },
				cleanup: { clean: true, queueDrained: true, processGone: true },
			},
		] as unknown as import("@bitovp/core").LiveEvidenceLeg[],
	};
}
