import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import {
	type DeliveryOverview,
	deliveryDifference,
} from "@/lib/webhook-delivery";
import { renderWithQuery } from "@/test/render";
import { WebhooksClient } from "./webhooks-client";

const apiFetch = vi.fn();
vi.mock("@/lib/api", () => ({ apiFetch: (url: string) => apiFetch(url) }));
afterEach(() => {
	vi.clearAllMocks();
});

const timestamp = "2026-12-17T08:00:00.123Z";
const snapshot: DeliveryOverview["registrations"][number] = {
	id: "sub1",
	kind: "encodingStatusChanged",
	encodingId: "abcdefgh-1234-5678-90ab-0123456789ab",
	fired: 18,
	muted: 1,
	verified: 15,
	capturedAt: timestamp,
	history: "complete",
	pollOnly: null,
};
const direct: DeliveryOverview["registrations"][number] = {
	...snapshot,
	id: "live",
	kind: "liveManifestReady",
	fired: 0,
	muted: 0,
	verified: 2,
	direct: {
		complete: true,
		manifests: [
			{
				id: "fee34ab9-1234-5678-90ab-0123456789ab",
				format: "DASH",
				expected: true,
				receivedAt: timestamp,
				processedAt: "2026-12-17T08:00:01.242Z",
			},
			{
				id: "d114ec81-1234-5678-90ab-0123456789ab",
				format: "HLS",
				expected: true,
				receivedAt: timestamp,
				processedAt: null,
			},
		],
	},
};
const report: DeliveryOverview = {
	asOf: timestamp,
	truncated: false,
	verified: 18,
	processed: 17,
	delivery: { n: 18, p50: 700, p95: 900, p99: 950 },
	processing: { n: 17, p50: 8, p95: 10, p99: 14 },
	counters: {
		since: timestamp,
		accepted: 18,
		duplicates: 3,
		signatureRejected: 2,
		limited: 4,
		invalid: 1,
		failed: 0,
		processingFailures: 5,
	},
	registrations: [
		snapshot,
		{
			...snapshot,
			id: "sub2",
			kind: "finished",
			history: "unavailable",
			capturedAt: null,
			fired: null,
			muted: null,
			verified: 0,
			pollOnly: true,
		},
	],
	recent: [
		{
			id: "evt1",
			eventType: "ENCODING_FINISHED",
			triggeredAt: "2026-12-17T07:59:59.123Z",
			receivedAt: timestamp,
			processedAt: null,
		},
	],
};

const url = "/api/webhook-events?view=delivery";
function mount(fetchData: () => Promise<unknown>, locale: "en" | "ja" = "en") {
	apiFetch.mockImplementation(async (path: string) => {
		if (path === url) return fetchData();
		if (path === "/api/webhook-events")
			return {
				items: report.recent.map((r) => ({ ...r, signatureValid: true })),
			};
		if (path === "/api/auth/session")
			return { mode: "users", authenticated: true, role: "VIEWER" };
		if (path === "/api/bitmovin-accounts") return [];
		return { rows: [] };
	});
	return renderWithQuery(
		<WebhooksClient
			ingress={{
				mode: "static",
				source: "env",
				baseUrl: "https://example.test",
				observedAt: timestamp,
				checkedAt: timestamp,
				reason: null,
			}}
			receiverEndpoint={null}
			secretSource="generated"
		/>,
		locale,
	);
}
it("renders distinct sample windows and the two measured intervals without inventing a browser sample", async () => {
	mount(async () => report);
	const latency = await screen.findByRole("table", { name: "Latency (ms)" });
	const rows = within(latency).getAllByRole("row").slice(1);
	expect(
		rows.map((r) =>
			within(r)
				.getAllByRole("cell")
				.map((c) => c.textContent),
		),
	).toEqual([
		["18", "700", "900", "950"],
		["17", "8", "10", "14"],
		["0", "—", "—", "—"],
	]);
	const panel = screen.getByRole("region", {
		name: "Delivery in the last 24 hours",
	});
	for (const [k, v] of [
		["Processing unconfirmed", "1"],
		["Duplicates", "3"],
		["Signature rejected", "2"],
		["Rate limited", "4"],
		["Processing errors", "5"],
	] as const) {
		expect(within(panel).getByText(k).nextElementSibling?.textContent).toBe(v);
	}
	const row = screen.getByText("ENCODING_FINISHED").closest("tr");
	expect(row?.querySelector("time")?.dateTime).toBe(
		report.recent[0]?.triggeredAt,
	);
	expect(apiFetch).not.toHaveBeenCalledWith("/api/audit-logs");
});
it.each([
	["ja", "Bitmovin と照合", "署名確認済み", "受信した発報"],
	["en", "Compare with Bitmovin", "Signed receipts", "Signed triggers"],
] as const)("labels signed triggers separately from all receipts in %s", async (locale, title, total, triggers) => {
	const user = userEvent.setup();
	mount(async () => report, locale);
	const button = await screen.findByRole("button", {
		name: new RegExp(`^${title}.*(?:Comparable|比較可能)`),
	});
	await user.click(button);
	const table = within(screen.getByRole("table", { name: title }));
	expect(screen.getByText(total, { selector: "dt" })).toBeVisible();
	expect(
		table.getByRole("columnheader", { name: triggers }),
	).toBeInTheDocument();
	expect(table.getAllByText(triggers)).toHaveLength(
		1 + report.registrations.length,
	);
});
it("shows a signed count difference only for comparable history, and keeps API-first evidence separate", async () => {
	const user = userEvent.setup();
	mount(async () => report, "ja");
	const button = await screen.findByRole("button", {
		name: /Bitmovin と照合.*比較可能/,
	});
	expect(button).toHaveTextContent("比較可能 1 / 2");
	expect(button).toHaveTextContent("件数差あり 1");
	expect(button).toHaveTextContent("API 先行 1");
	await user.click(button);
	const listing = screen.getByRole("table", { name: "Bitmovin と照合" });
	expect(within(listing).getByText("+2")).toBeVisible();
	expect(within(listing).getByText("取得不可")).toBeVisible();
	expect(within(listing).getByText("API 先行")).toBeVisible();
	expect(listing.querySelector("time")?.dateTime).toBe(timestamp);
	expect(button).toHaveAttribute("aria-expanded", "true");
	await user.keyboard("{Enter}");
	expect(screen.queryByRole("table", { name: "Bitmovin と照合" })).toBeNull();
});
it("tracks direct manifests separately from FIRED coverage and neutral history differences", async () => {
	const user = userEvent.setup();
	mount(async () => ({
		...report,
		registrations: [...report.registrations, direct],
	}));
	const button = await screen.findByRole("button", {
		name: /Compare with Bitmovin.*Comparable/,
	});
	expect(button).toHaveTextContent("Comparable 1 / 2");
	expect(button).toHaveTextContent("Differences 1");
	expect(button).toHaveTextContent("Direct subscriptions 1");
	await user.click(button);
	const table = within(
		screen.getByRole("table", { name: "Compare with Bitmovin" }),
	);
	expect(
		table.getByRole("columnheader", { name: "History (FIRED)" }),
	).toBeVisible();
	expect(table.getAllByRole("row")).toHaveLength(3);
	expect(table.queryByText("-2")).toBeNull();
	expect(table.getByText("+2").className).not.toContain("amber");
	const live = within(
		screen.getByRole("region", { name: "Live Manifest Ready" }),
	);
	const manifestItem = (format: string) => {
		const item = live.getByText(format).closest("li");
		if (!item) throw new Error(`No manifest row for ${format}`);
		return item;
	};
	const dashItem = manifestItem("DASH");
	const dash = within(dashItem);
	expect(
		dash.getByRole("button", { name: /Manifest ID.*fee34ab9/ }),
	).toBeVisible();
	expect(dash.getByText("Signed receipt")).toBeVisible();
	expect(dash.getByText("Processed")).toBeVisible();
	expect(
		Array.from(dashItem.querySelectorAll("time"), (time) => time.dateTime),
	).toEqual([timestamp, "2026-12-17T08:00:01.242Z"]);
	const hls = within(manifestItem("HLS"));
	expect(hls.getByText("Processing unconfirmed")).toBeVisible();
	expect(hls.queryByText("Processed")).toBeNull();
	await user.click(
		screen.getByRole("button", {
			name: /Compare with Bitmovin.*more information/,
		}),
	);
	expect(await screen.findByRole("note")).toHaveTextContent(
		"HTTP attempt counts are unavailable",
	);
});
it("keeps partial and legacy direct data out of both the numerator and the denominator", async () => {
	const user = userEvent.setup();
	const partial = {
		...direct,
		direct: {
			complete: false,
			manifests: [
				{
					id: "m1",
					format: "HLS",
					expected: true,
					receivedAt: null,
					processedAt: null,
				},
				{
					id: "m2",
					format: null,
					expected: false,
					receivedAt: timestamp,
					processedAt: null,
				},
			],
		},
	};
	mount(
		async () => ({
			...report,
			registrations: [partial, { ...direct, id: "legacy", direct: undefined }],
		}),
		"ja",
	);
	const button = await screen.findByRole("button", {
		name: /Bitmovin と照合.*直接送信の登録/,
	});
	expect(button).not.toHaveTextContent(/比較可能|件数差あり/);
	await user.click(button);
	expect(screen.queryByRole("table", { name: "Bitmovin と照合" })).toBeNull();
	const live = within(
		screen.getByRole("region", { name: "ライブマニフェスト準備完了" }),
	);
	expect(live.getByText("一部のみ確認")).toBeVisible();
	expect(live.getByText("受信状況不明")).toBeVisible();
	expect(live.getByText("出力と未照合")).toBeVisible();
	expect(live.getByText("マニフェスト情報なし")).toBeVisible();
	expect(live.queryByText("受信記録なし")).toBeNull();
	expect(live.queryByText("処理済み")).toBeNull();
	await user.keyboard("{Enter}");
	expect(
		screen.queryByRole("region", { name: "ライブマニフェスト準備完了" }),
	).toBeNull();
});
it("shows absence only as a receipt observation on a fully covered manifest", async () => {
	const user = userEvent.setup();
	const expected = {
		id: "m1",
		format: "HLS",
		expected: true,
		receivedAt: null,
		processedAt: null,
	};
	mount(async () => ({
		...report,
		registrations: [
			{
				...direct,
				verified: 0,
				direct: { complete: true, manifests: [expected] },
			},
		],
	}));
	await user.click(
		await screen.findByRole("button", {
			name: /Compare with Bitmovin.*Direct subscriptions/,
		}),
	);
	const live = within(
		screen.getByRole("region", { name: "Live Manifest Ready" }),
	);
	expect(live.getByText("No receipt recorded")).toBeVisible();
	expect(live.queryByText("Receipt unconfirmed")).toBeNull();
	expect(live.queryByText("Processed")).toBeNull();
});
it("keeps failures recoverable and history available when the overview fails", async () => {
	const user = userEvent.setup();
	const response = vi
		.fn()
		.mockRejectedValueOnce(new Error("sensitive diagnostic"))
		.mockResolvedValue({ ...report, truncated: true, counters: null });
	mount(response);
	expect(await screen.findByText("Delivery data unavailable")).toBeVisible();
	expect(screen.queryByText("sensitive diagnostic")).toBeNull();
	expect(screen.getByText("ENCODING_FINISHED")).toBeVisible();
	await user.click(screen.getByRole("button", { name: "Retry" }));
	expect(await screen.findByText("Latest 500")).toBeVisible();
	expect(screen.getByText("Receiver counts unavailable")).toBeVisible();
	expect(screen.queryByText("Duplicates")).toBeNull();
});
it("shows empty and loading states without claiming a success rate", async () => {
	let release!: (d: DeliveryOverview) => void;
	const pending = new Promise<DeliveryOverview>((resolve) => {
		release = resolve;
	});
	mount(() => pending);
	const panel = screen.getByRole("region", {
		name: "Delivery in the last 24 hours",
	});
	expect(within(panel).getByRole("status")).toBeVisible();
	release({
		...report,
		registrations: [],
		recent: [],
		verified: 0,
		processed: 0,
		counters: null,
		delivery: null,
		processing: null,
	});
	expect(
		await within(panel).findByText("No recent registrations"),
	).toBeVisible();
	expect(panel.textContent).not.toContain("%");
});
it("never treats a partial FIRED history or a missing count as zero", () => {
	fc.assert(
		fc.property(
			fc.nat(1000),
			fc.nat(1000),
			fc.nat(1000),
			(expected, muted, verified) => {
				const row = { ...snapshot, fired: expected + muted, muted, verified };
				expect(
					deliveryDifference({ ...row, kind: "liveManifestReady" }),
				).toBeNull();
				expect(deliveryDifference(row)).toBe(expected - verified);
				for (const key of ["fired", "muted", "verified", "capturedAt"] as const)
					expect(deliveryDifference({ ...row, [key]: null })).toBeNull();
				for (const history of ["partial", "unavailable"] as const)
					expect(deliveryDifference({ ...row, history })).toBeNull();
				expect(deliveryDifference({ ...row, fired: muted - 1 })).toBeNull();
			},
		),
	);
});
