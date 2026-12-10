"use client";

import { useId, useState } from "react";
import { CopyButton } from "@/components/copy-button";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";

export function IngestField({
	label,
	value,
	sensitive = false,
	copyLabel,
}: {
	label: string;
	value: string | null;
	sensitive?: boolean;
	copyLabel?: string;
}) {
	const { t } = useT();
	const id = useId();
	const [revealedValue, setRevealedValue] = useState<string | null>(null);
	const revealed = value !== null && value === revealedValue;

	return (
		<Field label={label} htmlFor={id}>
			<div className="flex min-w-0 items-center gap-1">
				<Input
					id={id}
					className="min-w-0 font-mono text-xs"
					type={sensitive && !revealed ? "password" : "text"}
					value={value ?? ""}
					placeholder={value === null ? t("ingest.endpointPending") : undefined}
					autoComplete="off"
					readOnly
				/>
				{value !== null ? (
					<>
						{sensitive ? (
							<Button
								type="button"
								variant="ghost"
								size="sm"
								aria-controls={id}
								onClick={() => setRevealedValue(revealed ? null : value)}
							>
								{t(revealed ? "feeder.hideKey" : "feeder.showKey")}
							</Button>
						) : null}
						<CopyButton
							value={value}
							label={copyLabel ?? t("uiX.copyCoordinate", { label })}
						/>
					</>
				) : null}
			</div>
		</Field>
	);
}
