import type { ReactNode } from "react";

export function WizardSectionHeader({
	title,
	titleId,
	children,
}: {
	title: string;
	titleId?: string;
	children: ReactNode;
}) {
	return (
		<div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2">
			<h2 id={titleId} className="min-w-0 font-medium text-sm text-zinc-200">
				{title}
			</h2>
			<div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2">
				{children}
			</div>
		</div>
	);
}
