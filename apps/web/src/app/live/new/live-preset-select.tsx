"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { SelectNative } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";
import {
	GENERAL_LIVE_PRESETS,
	OPERATIONS_LIVE_PRESETS,
} from "./evaluation-presets";
import {
	type LivePreset,
	PLATFORM_LIVE_PRESETS,
	parseLivePreset,
} from "./live-presets";

export function LivePresetSelect({
	preset,
	edited,
}: {
	preset?: LivePreset;
	edited: boolean;
}) {
	const { t } = useT();
	const router = useRouter();
	const [pending, setPending] = useState<string>();
	return (
		<Field
			label={t("live.setup.preset")}
			htmlFor="lw-preset"
			help={preset ? t(`live.setup.${preset}Help`) : undefined}
		>
			<SelectNative
				id="lw-preset"
				className="w-full min-w-0"
				value={preset ?? ""}
				onChange={({ target }) => {
					const next = parseLivePreset(target.value);
					if (next === preset) return;
					const url = next ? `/live/new?preset=${next}` : "/live/new";
					if (edited) setPending(url);
					else router.push(url);
				}}
			>
				<option value="">{t("live.setup.standard")}</option>
				{(
					[
						[t("liveEvaluation.general"), GENERAL_LIVE_PRESETS],
						[t("liveEvaluation.operations"), OPERATIONS_LIVE_PRESETS],
						[
							t("liveEvaluation.platforms"),
							[...PLATFORM_LIVE_PRESETS, "cmaf-abr-30fps"],
						],
					] as const
				).map(([label, ids]) => (
					<optgroup key={label} label={label}>
						{ids.map((id) => (
							<option key={id} value={id}>
								{t(`live.setup.${id}`)}
							</option>
						))}
					</optgroup>
				))}
			</SelectNative>
			<Dialog
				open={Boolean(pending)}
				onOpenChange={(open) => {
					if (!open) setPending(undefined);
				}}
				title={t("live.setup.keep")}
			>
				{pending ? (
					<Link
						href={pending}
						target="_blank"
						rel="noopener noreferrer"
						onClick={() => setPending(undefined)}
						className="text-sm text-emerald-400 hover:underline"
					>
						{t("live.setup.open")}
					</Link>
				) : null}
			</Dialog>
		</Field>
	);
}
