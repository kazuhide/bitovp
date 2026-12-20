import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { LiveSettingsClient } from "@/app/settings/live/live-settings-client";
import { WatchFoldersClient } from "@/app/settings/watch-folders/watch-folders-client";
import { WebhooksClient } from "@/app/settings/webhooks/webhooks-client";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/lib/api";
import { useT } from "@/lib/i18n/context";
import Link from "../shims/link";
import { DEMO_RULE_ID } from "./settings-routes";
import { installDemoTransport } from "./transport";
import { DEMO_INGRESS, TUNNEL_INGRESS } from "./webhook-routes";

function Arrival() {
	const { locale } = useT();
	const ja = locale === "ja";
	const client = useQueryClient();
	const rules = useQuery({
		queryKey: ["watch-rules"],
		queryFn: () =>
			apiFetch<{ id: string; name: string; enabled: boolean }[]>(
				"/api/watch-rules",
			),
	});
	const [selection, select] = useState("");
	const enabled = rules.data?.filter((r) => r.enabled) ?? [];
	const target = enabled.find((r) => r.id === selection) ?? enabled[0];
	const upload = useMutation({
		mutationFn: (id: string) =>
			apiFetch<{ encodingJobId: string }>(`/api/watch-rules/${id}/simulate`, {
				method: "POST",
				body: "{}",
			}),
		onSuccess: () =>
			Promise.all(
				["watch-rules", "watch-rule", "encoding-jobs"].map((key) =>
					client.invalidateQueries({ queryKey: [key] }),
				),
			),
	});
	return (
		<aside className="my-4 flex flex-wrap items-center gap-3 rounded-md border border-zinc-700 bg-zinc-900 px-4 py-3 text-sm">
			<label className="flex flex-wrap items-center gap-2">
				{ja ? "有効なルール" : "Active rule"}
				<select
					className="max-w-48 rounded border border-zinc-700 bg-zinc-950 px-2 py-1"
					value={target?.id ?? ""}
					disabled={!target}
					onChange={(e) => {
						select(e.target.value);
						upload.reset();
					}}
				>
					{enabled.map((rule) => (
						<option key={rule.id} value={rule.id}>
							{rule.name}
						</option>
					))}
				</select>
			</label>
			<Button
				disabled={!target || upload.isPending}
				onClick={() => target && upload.mutate(target.id)}
			>
				{ja ? "サンプルの到着を再現" : "Simulate file arrival"}
			</Button>
			<span role="status">
				{upload.data ? (
					<Link
						className="text-emerald-400 underline"
						href={`/vod/jobs/${upload.data.encodingJobId}`}
					>
						{ja ? "作成した VOD ジョブを見る" : "View created VOD job"}
					</Link>
				) : upload.isError ? (
					ja ? (
						"ルールと投入件数を確認してください。"
					) : (
						"Check the rule and the job limit."
					)
				) : null}
			</span>
		</aside>
	);
}
function Receiver() {
	const { locale } = useT();
	const client = useQueryClient();
	const runtime = installDemoTransport();
	const [quick, setQuick] = useState(() => runtime.read("quickTunnel", false));
	const [time] = useState(() => new Date().toISOString());
	const base = quick ? TUNNEL_INGRESS : DEMO_INGRESS;
	return (
		<>
			<label className="mb-3 flex items-center gap-2 text-sm">
				{locale === "ja" ? "受信経路の表示例" : "Sample ingress"}
				<select
					className="rounded border border-zinc-700 bg-zinc-950 px-2 py-1"
					value={quick ? "quick-tunnel" : "static"}
					onChange={(event) => {
						const active = event.target.value === "quick-tunnel";
						runtime.write("quickTunnel", active);
						setQuick(active);
						void client.invalidateQueries({
							queryKey: ["webhook-registrations"],
						});
					}}
				>
					<option value="static">Static</option>
					<option value="quick-tunnel">Quick Tunnel</option>
				</select>
			</label>
			<WebhooksClient
				ingress={{
					mode: quick ? "quick-tunnel" : "static",
					baseUrl: base,
					source: "demo",
					observedAt: time,
					checkedAt: time,
					reason: null,
				}}
				receiverEndpoint={`${base}/api/webhooks/bitmovin/j/<token>`}
				secretSource="generated"
			/>
		</>
	);
}
// The demo completes a batch in the launch request. Refresh the summary
// alongside the list, even with the settings screen still open.
function LiveSettings() {
	const client = useQueryClient();
	useEffect(
		() =>
			client.getQueryCache().subscribe((event) => {
				if (
					event.type === "updated" &&
					event.action.type === "invalidate" &&
					event.query.queryKey[0] === "probe-channels"
				)
					void client.invalidateQueries({ queryKey: ["startup-profiles"] });
			}),
		[client],
	);
	return <LiveSettingsClient />;
}
export default function Settings({ url }: { url: URL }) {
	if (url.pathname === "/settings/live") return <LiveSettings />;
	if (url.pathname === "/settings/webhooks") return <Receiver />;
	const runtime = installDemoTransport();
	const seeded = runtime.read<{ id: string }[]>("watch", [
		{ id: DEMO_RULE_ID },
	])[0];
	return (
		<>
			<Arrival />
			<WatchFoldersClient
				initialCredentialId={url.searchParams.get("credentialId") ?? undefined}
				initialRuleId={
					url.searchParams.get("ruleId") ??
					(url.searchParams.has("credentialId") ? undefined : seeded?.id)
				}
			/>
		</>
	);
}
