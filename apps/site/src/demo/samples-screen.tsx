import {
	DELIVERY_SPECS,
	type PlanPresetSummaryWire,
	type TemplateKind,
} from "@bitovp/core";
import { SAMPLE_PRESET_FAMILIES, SAMPLE_PRESETS } from "@bitovp/core/presets";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { DeliveryGallery } from "@/app/presets/delivery-gallery";
import { MyPresets } from "@/app/presets/my-presets";
import { PresetGallery } from "@/app/presets/preset-gallery";
import { PresetHubNavigation } from "@/app/presets/preset-hub-navigation";
import { sampleSearchTerms } from "@/app/presets/sample-search";
import { TemplatesClient } from "@/app/templates/templates-client";
import { Button } from "@/components/ui/button";
import { Input, SelectNative } from "@/components/ui/input";
import { apiFetch } from "@/lib/api";
import { RoleAccess } from "@/lib/auth/use-role-access";
import { useT } from "@/lib/i18n/context";
import { messagesFor } from "@/lib/i18n/messages";
import { useRouter } from "../shims/navigation";
import { DEMO_PRESETS_CHANGED } from "./preset-routes";

type Template = PlanPresetSummaryWire & { kind: TemplateKind; body: unknown };

function TemplateEdits() {
	const { locale } = useT();
	const ja = locale === "ja";
	const [id, select] = useState("");
	const [name, rename] = useState("");
	const jobs = useQuery({
		queryKey: ["plan-presets"],
		queryFn: () => apiFetch<PlanPresetSummaryWire[]>("/api/presets"),
	});
	const channels = useQuery({
		queryKey: ["live-presets"],
		queryFn: () =>
			apiFetch<PlanPresetSummaryWire[]>("/api/presets?kind=LIVE_PLAN"),
	});
	const options = [
		...(jobs.data ?? [])
			.filter((p) => !p.category)
			.map((p) => ({ ...p, group: "VOD" })),
		...(channels.data ?? []).map((p) => ({ ...p, group: "Live" })),
	];
	const selected = options.find((p) => p.id === id);
	const edit = useMutation({
		mutationFn: async (action: "copy" | "rename") => {
			if (!selected) throw new Error("Missing template");
			const path = `/api/presets/${selected.id}`;
			if (action === "rename")
				return apiFetch<PlanPresetSummaryWire>(path, {
					method: "PATCH",
					body: JSON.stringify({
						name: name.trim(),
						expectedUpdatedAt: selected.updatedAt,
					}),
				});
			const source = await apiFetch<Template>(path);
			if (source.updatedAt !== selected.updatedAt)
				throw new Error("Template changed");
			return apiFetch<PlanPresetSummaryWire>("/api/presets", {
				method: "POST",
				body: JSON.stringify({
					name: name.trim(),
					kind: source.kind,
					description: source.description ?? undefined,
					plan: source.body,
				}),
			});
		},
		onSuccess: (row) => {
			select(row.id);
			rename("");
		},
	});
	const disabled =
		edit.isPending ||
		!selected ||
		!name.trim() ||
		name.trim() === selected.name;
	if (!options.length) return null;
	return (
		<details className="rounded-md border border-zinc-800 bg-zinc-900/50 px-4 py-3">
			<summary className="cursor-pointer text-sm text-zinc-200">
				{ja ? "テンプレートの複製・名前変更" : "Duplicate or rename a template"}
			</summary>
			<form
				className="mt-3 flex flex-wrap items-end gap-3 text-sm"
				onSubmit={(event) => {
					event.preventDefault();
					if (!disabled) edit.mutate("copy");
				}}
			>
				<label
					htmlFor="demo-template-source"
					className="min-w-0 flex-1 basis-56 space-y-1"
				>
					{ja ? "対象テンプレート" : "Template"}
					<SelectNative
						id="demo-template-source"
						value={selected?.id ?? ""}
						disabled={edit.isPending}
						onChange={(e) => {
							select(e.target.value);
							edit.reset();
						}}
					>
						<option value="">
							{ja ? "選択してください" : "Select template"}
						</option>
						{options.map((p) => (
							<option key={p.id} value={p.id}>
								{p.group} · {p.name}
							</option>
						))}
					</SelectNative>
				</label>
				<label
					htmlFor="demo-template-name"
					className="min-w-0 flex-1 basis-56 space-y-1"
				>
					{ja ? "新しい名前" : "New name"}
					<Input
						id="demo-template-name"
						value={name}
						maxLength={120}
						disabled={edit.isPending}
						onChange={(e) => {
							rename(e.target.value);
							edit.reset();
						}}
					/>
				</label>
				<Button type="submit" size="sm" disabled={disabled}>
					{ja ? "複製" : "Duplicate"}
				</Button>
				<Button
					type="button"
					size="sm"
					variant="secondary"
					disabled={disabled}
					onClick={() => edit.mutate("rename")}
				>
					{ja ? "名前を変更" : "Rename"}
				</Button>
			</form>
			{edit.isError ? (
				<p role="alert" className="mt-2 text-xs text-rose-300">
					{ja
						? "保存できませんでした。名前の重複とテンプレートの更新状況をご確認ください。"
						: "Unable to save. Check for a duplicate name or a recent update."}
				</p>
			) : null}
			{edit.data && selected ? (
				<p role="status" className="mt-2 text-xs text-emerald-300">
					{ja
						? `「${edit.data.name}」を保存しました。`
						: `Saved “${edit.data.name}”.`}
				</p>
			) : null}
		</details>
	);
}

export default function DemoSamples({ url }: { url: URL }) {
	const { t, locale } = useT();
	const client = useQueryClient();
	const router = useRouter();
	const requested = url.searchParams.get("tab");
	const tab =
		requested === "delivery" || requested === "presets"
			? "delivery"
			: requested === "samples"
				? "samples"
				: "saved";
	useEffect(() => {
		if (url.pathname === "/templates") router.replace("/presets?tab=templates");
	}, [url.pathname, router]);
	// DeliveryGallery, the wizard and the template manager use different list
	// keys for the same collection. Refresh them together after a local save.
	useEffect(() => {
		const refresh = () => {
			for (const queryKey of [["plan-presets"], ["live-presets"], ["presets"]])
				void client.invalidateQueries({ queryKey });
		};
		window.addEventListener(DEMO_PRESETS_CHANGED, refresh);
		return () => window.removeEventListener(DEMO_PRESETS_CHANGED, refresh);
	}, [client]);
	return (
		<div className="space-y-6">
			<PresetHubNavigation tab={tab} />
			{tab === "saved" ? (
				<>
					<RoleAccess control="templates.manage">
						<TemplateEdits />
					</RoleAccess>
					<TemplatesClient />
				</>
			) : tab === "delivery" ? (
				<div className="space-y-8">
					<MyPresets />
					<DeliveryGallery specs={[...DELIVERY_SPECS]} />
				</div>
			) : (
				<>
					<p className="text-sm text-zinc-400">{t("liveEvaluation.demo")}</p>
					<PresetGallery
						alternativeTerms={sampleSearchTerms(
							SAMPLE_PRESETS,
							messagesFor(locale === "ja" ? "en" : "ja"),
						)}
						families={SAMPLE_PRESET_FAMILIES}
						presets={SAMPLE_PRESETS}
					/>
				</>
			)}
		</div>
	);
}
