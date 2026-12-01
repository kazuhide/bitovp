"use client";

import { type ReactNode, useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n/context";

export function WizardStepBar({
	steps,
	currentStep,
	onStepChange,
	actions,
}: {
	steps: readonly { step: number; label: string }[];
	currentStep: number;
	onStepChange: (step: number) => void;
	actions?: ReactNode;
}) {
	const { t } = useT();
	const nav = useRef<HTMLElement>(null);
	const position = steps.findIndex(({ step }) => step === currentStep);
	const previous = steps[position - 1]?.step;
	const next = steps[position + 1]?.step;

	useEffect(() => {
		const row = nav.current;
		const current = row?.querySelector(`[data-step="${currentStep}"]`);
		if (!row || !current) return;
		const visible = row.getBoundingClientRect();
		const target = current.getBoundingClientRect();
		if (target.left < visible.left)
			row.scrollLeft += target.left - visible.left;
		if (target.right > visible.right)
			row.scrollLeft += target.right - visible.right;
	}, [currentStep]);

	return (
		<div
			data-testid="wizard-step-bar"
			className="sticky top-[var(--mobile-nav-height,0px)] z-20 mt-2 grid min-w-0 grid-cols-1 items-center gap-1 border-zinc-800 border-b bg-zinc-950 py-1.5 md:top-0 lg:grid-cols-[minmax(0,1fr)_auto] lg:gap-2"
		>
			<nav
				ref={nav}
				aria-label={t("wizard.wizardSteps")}
				className="flex min-w-0 gap-0.5 overflow-x-auto px-0.5 py-0.5 2xl:gap-1"
			>
				{steps.map(({ step, label }, index) => (
					<button
						key={step}
						type="button"
						data-step={step}
						aria-current={step === currentStep ? "step" : undefined}
						className={`shrink-0 whitespace-nowrap rounded-md px-1 py-1.5 text-sm focus-visible:outline-2 focus-visible:outline-emerald-500 focus-visible:outline-offset-[-2px] 2xl:px-2 ${
							step === currentStep
								? "bg-zinc-800 text-zinc-50"
								: "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
						}`}
						onClick={() => onStepChange(step)}
					>
						{index + 1}. {label}
					</button>
				))}
			</nav>
			<div className="flex min-w-0 items-start gap-2 py-0.5">
				{actions ? (
					<div className="flex min-w-0 flex-wrap items-center gap-1">
						{actions}
					</div>
				) : null}
				<div className="ml-auto flex shrink-0 items-center gap-1">
					<Button
						variant="secondary"
						size="sm"
						disabled={previous === undefined}
						onClick={() => previous !== undefined && onStepChange(previous)}
					>
						{t("wizard.back")}
					</Button>
					<Button
						variant="secondary"
						size="sm"
						disabled={next === undefined}
						onClick={() => next !== undefined && onStepChange(next)}
					>
						{t("wizard.next")}
					</Button>
				</div>
			</div>
		</div>
	);
}
