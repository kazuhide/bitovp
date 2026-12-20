import { type DeliveryOverview, latencySummary } from "@/lib/webhook-delivery";
import {
	DEMO_LIVE_CHANNEL_ID,
	DEMO_VOD_JOB_ID,
	heartbeatRaw,
	initialDemoRunId,
} from "./fixtures";
import type { DemoRouteOptions } from "./runtime";

export const DEMO_INGRESS = "https://receiver.example.invalid";
export const TUNNEL_INGRESS = "https://tunnel.example.invalid";
export function webhookRoutes({
	json,
	readBody,
	now,
	runtime,
}: DemoRouteOptions) {
	return async (request: Request, url: URL) => {
		const path = url.pathname;
		if (!path.startsWith("/api/webhook") && path !== "/api/audit-logs") return;
		const time = now();
		const at = (ago: number) => new Date(time - ago).toISOString();
		const base = runtime.read("quickTunnel", false)
			? TUNNEL_INGRESS
			: DEMO_INGRESS;
		const recent = [
			"LIVE_ENCODING_HEARTBEAT",
			"LIVE_MANIFEST_READY",
			"ENCODING_FINISHED",
		].map((eventType, index) => {
			const ago = [12000, 150000, 320000][index] ?? 0;
			return {
				id: `demo-event-${index}`,
				eventType,
				externalEventId: `demo-inbox-${index}`,
				signatureValid: true,
				triggeredAt: at(ago + 130),
				receivedAt: at(ago),
				processedAt: at(ago - 12),
			};
		});
		const rows = ["liveEncodingHeartbeat", "liveManifestReady", "finished"].map(
			(kind, i) => ({
				id: `demo-registration-${i}`,
				encodingId: i < 2 ? "demo-live-encoding" : "demo-vod-encoding",
				kind,
				status: "ACTIVE",
				url: `${base}/api/webhooks/bitmovin/${i < 2 ? "r" : "j"}/<token>`,
				urlMatchesIngress: true,
				note: null,
				attempts: 1,
				nextAttemptAt: null,
				registeredAt: at(540000),
				lastDeliveryAt: recent[i]?.receivedAt,
				lastPollAt: at(3000),
				subject:
					i < 2
						? {
								kind: "run",
								id: initialDemoRunId(DEMO_LIVE_CHANNEL_ID),
								name: "Studio Live",
								channelId: DEMO_LIVE_CHANNEL_ID,
								seq: 1,
								status: "RUNNING",
							}
						: {
								kind: "job",
								id: DEMO_VOD_JOB_ID,
								name: "Big Buck Bunny",
								status: "FINISHED",
							},
			}),
		);
		if (
			path === "/api/webhook-events" &&
			url.searchParams.get("view") === "delivery"
		) {
			const report: DeliveryOverview = {
				asOf: at(0),
				truncated: false,
				verified: recent.length,
				processed: recent.length,
				delivery: latencySummary(recent.map(() => 130)),
				processing: latencySummary(recent.map(() => 12)),
				counters: {
					since: at(600000),
					accepted: recent.length,
					duplicates: 0,
					signatureRejected: 0,
					limited: 0,
					invalid: 0,
					failed: 0,
					processingFailures: 0,
				},
				recent,
				registrations: rows.map(({ id, kind, encodingId }) => ({
					id,
					kind,
					encodingId,
					fired: 1,
					muted: 0,
					verified: 1,
					capturedAt: at(1000),
					history: "complete",
					pollOnly: false,
				})),
			};
			return json(report);
		}
		if (path === "/api/webhook-events") return json({ items: recent });
		if (path.startsWith("/api/webhook-events/")) {
			const row = recent.find((r) => r.id === path.split("/").at(-1));
			return row
				? json({
						...row,
						raw:
							row === recent[0]
								? heartbeatRaw(time - 12000)
								: { type: row.eventType, source: "demo", status: "FINISHED" },
					})
				: json({ error: "NOT_FOUND" }, 404);
		}
		if (path === "/api/audit-logs")
			return json({
				items: [
					{
						id: "demo-audit",
						at: at(4000),
						method: "GET",
						path: "/api/live-channels",
						statusCode: 200,
						durationMs: 31,
						error: null,
					},
				],
			});
		if (path === "/api/webhook-registrations")
			return json({ currentBase: base, rows });
		if (
			path === "/api/webhook-registrations/reconcile" &&
			request.method === "POST"
		) {
			runtime.notify("webhooks");
			return json({ requestedAt: at(0), appliesWithinMs: 1800 });
		}
		if (path === "/api/webhook-registration") {
			const endpoint = `${base}/api/webhooks/bitmovin/acct/<token>`;
			if (request.method === "DELETE") {
				if ((await readBody(request)).webhookId !== "demo-account-hook")
					return json({ error: "NOT_FOUND" }, 404);
				runtime.write("removedHook", true);
			}
			return json({
				endpoint,
				rows: runtime.read("removedHook", false)
					? []
					: [
							{
								kind: "finished",
								id: "demo-account-hook",
								url: endpoint,
								ours: true,
								legacy: true,
							},
						],
			});
		}
	};
}
