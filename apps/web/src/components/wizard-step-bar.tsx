"use client";

import { type ReactNode, useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n/context";

type WizardStepNavigation = {
	steps: readonly { step: number; label: string }[];
	currentStep: number;
	onStepChange: (step: number) => void;
	navigationDisabledReason?: string;
};

export function WizardStepButtons({
	steps,
	currentStep,
	onStepChange,
	navigationDisabledReason,
}: WizardStepNavigation) {
	const { t } = useT();
	const position = steps.findIndex(({ step }) => step === currentStep);
	if (position < 0) return null;
	const previous = steps[position - 1]?.step;
	const next = steps[position + 1]?.step;
	function move(source: HTMLButtonElement, target: number) {
		// At either end the focused control disappears. Retain keyboard focus
		// on the destination step instead of reversing direction on the next key.
		if (
			source === document.activeElement &&
			(target === steps[0]?.step || target === steps.at(-1)?.step)
		) {
			source
				.closest("section")
				?.querySelector<HTMLButtonElement>(`nav button[data-step="${target}"]`)
				?.focus();
		}
		onStepChange(target);
	}
	return (
		<>
			{previous !== undefined ? (
				<Button
					variant="secondary"
					size="sm"
					data-wizard-move="back"
					disabled={Boolean(navigationDisabledReason)}
					aria-description={navigationDisabledReason}
					onClick={(event) => move(event.currentTarget, previous)}
				>
					{t("wizard.back")}
				</Button>
			) : null}
			{next !== undefined ? (
				<Button
					variant="secondary"
					size="sm"
					data-wizard-move="next"
					disabled={Boolean(navigationDisabledReason)}
					aria-description={navigationDisabledReason}
					onClick={(event) => move(event.currentTarget, next)}
				>
					{t("wizard.next")}
				</Button>
			) : null}
		</>
	);
}

export function WizardStepBar({
	steps,
	currentStep,
	onStepChange,
	navigationDisabledReason,
	actions,
	besidePlan,
}: WizardStepNavigation & {
	actions?: ReactNode;
	besidePlan?: boolean;
}) {
	const { t } = useT();
	const nav = useRef<HTMLElement>(null);

	useEffect(() => {
		if (besidePlan) return;
		const row = nav.current;
		const current = row?.querySelector(`[data-step="${currentStep}"]`);
		if (!row || !current) return;
		const visible = row.getBoundingClientRect();
		const target = current.getBoundingClientRect();
		if (target.left < visible.left)
			row.scrollLeft += target.left - visible.left;
		if (target.right > visible.right)
			row.scrollLeft += target.right - visible.right;
	}, [besidePlan, currentStep]);

	return (
		<div
			data-testid="wizard-step-bar"
			className={
				besidePlan
					? "mt-4 flex min-w-0 flex-wrap items-start justify-between gap-2"
					: "sticky top-[var(--mobile-nav-height,0px)] z-20 mt-2 grid min-w-0 grid-cols-1 items-center gap-1 border-zinc-800 border-b bg-zinc-950 py-1.5 md:top-0 lg:grid-cols-[minmax(0,1fr)_auto] lg:gap-2"
			}
		>
			<nav
				ref={nav}
				aria-label={t("wizard.wizardSteps")}
				className={
					besidePlan
						? "flex min-w-0 flex-wrap gap-1"
						: "flex min-w-0 gap-0.5 overflow-x-auto px-0.5 py-0.5 2xl:gap-1"
				}
			>
				{steps.map(({ step, label }, index) => (
					<button
						key={step}
						type="button"
						data-step={step}
						disabled={Boolean(navigationDisabledReason)}
						aria-description={navigationDisabledReason}
						aria-current={step === currentStep ? "step" : undefined}
						className={`shrink-0 whitespace-nowrap rounded-md py-1.5 text-sm disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-emerald-400 focus-visible:outline-offset-[-2px] ${besidePlan ? "px-3" : "px-1 2xl:px-2"} ${
							step === currentStep
								? "bg-zinc-800 text-zinc-50 underline decoration-2 underline-offset-4"
								: "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
						}`}
						onClick={() => onStepChange(step)}
					>
						{index + 1}. {label}
					</button>
				))}
			</nav>
			<div
				className={`flex min-w-0 items-start gap-2 py-0.5 ${besidePlan ? "ml-auto" : "flex-wrap"}`}
			>
				{actions ? (
					<div
						className={`flex min-w-0 flex-wrap items-center gap-1 ${besidePlan ? "" : "max-w-full grow basis-min"}`}
					>
						{actions}
					</div>
				) : null}
				{besidePlan ? null : (
					<div className="ml-auto flex shrink-0 items-center gap-1">
						<WizardStepButtons
							steps={steps}
							currentStep={currentStep}
							onStepChange={onStepChange}
							navigationDisabledReason={navigationDisabledReason}
						/>
					</div>
				)}
			</div>
			{navigationDisabledReason ? (
				<p
					role="status"
					className="basis-full text-xs text-zinc-400 lg:col-span-full"
				>
					{navigationDisabledReason}
				</p>
			) : null}
		</div>
	);
}
