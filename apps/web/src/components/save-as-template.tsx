"use client";

import { liveChannelPlanSchema } from "@bitovp/core";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useLiveMirrorReview } from "@/app/live/new/live-mirror-review";
import {
	reservations,
	withoutReservations,
} from "@/app/live/new/static-key-choice";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
	useWithheldSourceInputs,
	WithheldSourceInputs,
} from "@/components/withheld-source-inputs";
import { ApiError, apiFetch } from "@/lib/api";
import { useT } from "@/lib/i18n/context";
import { confirmedLiveRequest } from "@/lib/live-mirror-confirmation";

/* Save a job or channel plan as a named FULL_PLAN or LIVE_PLAN template. The route validates that its wizard can open it. Name conflicts retain the 409 response; duplication remains a separate recovery action. */
export function SaveAsTemplateButton({
	kind,
	plan,
	defaultName,
	sourceId,
}: {
	sourceId?: string;
	kind: "FULL_PLAN" | "LIVE_PLAN";
	plan: unknown;
	defaultName: string;
}) {
	const { t } = useT();
	const [open, setOpen] = useState(false);
	const [name, setName] = useState(defaultName);
	const [savedAs, setSavedAs] = useState<string | null>(null);

	const replacement = useWithheldSourceInputs(
		kind === "FULL_PLAN" ? plan : undefined,
		sourceId,
	);
	const publicBody = kind === "FULL_PLAN" ? replacement.body : plan;
	const [consent, setConsent] = useState("");
	const parsed =
		kind === "LIVE_PLAN" && open ? liveChannelPlanSchema.safeParse(plan) : null;
	const live = parsed?.success ? parsed.data : null;
	const keys = reservations(live);
	const scope = JSON.stringify([live?.bitmovin.accountId, keys]);
	const keep = scope === consent;
	const savedPlan =
		live && keys.length && !keep ? withoutReservations(live) : plan;
	const checked =
		live && savedPlan ? liveChannelPlanSchema.safeParse(savedPlan) : null;
	const mirrorReview = useLiveMirrorReview(
		checked?.success ? checked.data : null,
		{ action: "save" },
	);
	const close = () => {
		mirrorReview.reset();
		setConsent("");
		setOpen(false);
		replacement.clear();
	};
	const save = useMutation({
		mutationFn: () =>
			apiFetch<{ id: string; name: string }>("/api/presets", {
				method: "POST",
				body: JSON.stringify(
					kind === "LIVE_PLAN"
						? confirmedLiveRequest(
								{ kind, name, plan: savedPlan },
								mirrorReview.confirmation,
							)
						: { name, plan: publicBody },
				),
			}),
		onSuccess: (created) => {
			setSavedAs(created.name);
			close();
		},
	});

	return (
		<>
			<Button size="sm" variant="secondary" onClick={() => setOpen(true)}>
				{t("templates.saveAsTemplate")}
			</Button>
			{savedAs ? (
				<span role="status" className="text-emerald-400 text-xs">
					{t("templates.templateSaved", { name: savedAs })}
				</span>
			) : null}
			<Dialog
				open={open}
				onOpenChange={(next) => (next ? setOpen(true) : close())}
				title={t("templates.saveAsTemplate")}
			>
				<div className="space-y-4">
					<Field
						htmlFor="save-template-name"
						label={t("templates.templateName")}
					>
						<Input
							id="save-template-name"
							value={name}
							onChange={(e) => setName(e.target.value)}
						/>
					</Field>
					{live && keys.length > 0 ? (
						<section className="space-y-2 break-all text-sm">
							<p>{t("liveKeys.fresh")}</p>
							<code>{live.bitmovin.accountId}</code>
							{keys.map((key) => (
								<p key={key.id}>
									{key.name} · <code>{key.id}</code>
								</p>
							))}
							<label className="flex items-center gap-2">
								<input
									type="checkbox"
									disabled={!live.bitmovin.accountId}
									checked={keep}
									onChange={(e) => setConsent(e.target.checked ? scope : "")}
								/>
								{t("liveKeys.keep")}
							</label>
							{!savedPlan ? <p role="alert">{t("liveKeys.invalid")}</p> : null}
						</section>
					) : null}
					{mirrorReview.panel}
					{open && replacement.pending ? (
						<WithheldSourceInputs
							key={sourceId}
							sources={replacement.pending}
							onResolve={replacement.resolve}
						/>
					) : null}
					{save.isError ? (
						<p className="text-rose-400 text-xs">
							{t("templates.saveTemplateFailed", {
								error:
									save.error instanceof ApiError
										? save.error.message
										: String(save.error),
							})}
						</p>
					) : null}
					<div className="flex justify-end">
						<Button
							disabled={
								save.isPending ||
								!mirrorReview.ready ||
								name.trim() === "" ||
								!publicBody ||
								(kind === "LIVE_PLAN" && !savedPlan)
							}
							onClick={() => save.mutate()}
						>
							{save.isPending
								? t("templates.creating")
								: t("templates.saveAsTemplate")}
						</Button>
					</div>
				</div>
			</Dialog>
		</>
	);
}
