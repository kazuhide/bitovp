import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export function WizardSectionHeader({
	title,
	titleId,
	titleAccessory,
	as: Heading = "h2",
	headingClassName,
	secondaryAction,
	children,
}: {
	title: string;
	titleId?: string;
	titleAccessory?: ReactNode;
	as?: "h2" | "h3";
	headingClassName?: string;
	secondaryAction?: ReactNode;
	children: ReactNode;
}) {
	return (
		<div
			data-testid="wizard-section-header"
			className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2"
		>
			<div
				data-testid="wizard-section-title"
				className="flex min-w-0 max-w-full items-center gap-1.5"
			>
				<Heading
					id={titleId}
					className={cn(
						"min-w-0 font-medium text-sm text-zinc-200",
						headingClassName,
					)}
				>
					{title}
				</Heading>
				{titleAccessory}
			</div>
			<div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2">
				{secondaryAction ? (
					<div className="max-w-full shrink-0">{secondaryAction}</div>
				) : null}
				<div className="flex min-w-0 max-w-full items-center gap-2">
					{children}
				</div>
			</div>
		</div>
	);
}
