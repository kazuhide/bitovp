"use client";

import {
	type ReactNode,
	type Ref,
	useEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { useT } from "@/lib/i18n/context";

const DESKTOP_PLAN_MEDIA = "(min-width: 80rem)";

function subscribeToWidth(onChange: () => void) {
	const query = window.matchMedia?.(DESKTOP_PLAN_MEDIA);
	query?.addEventListener("change", onChange);
	return () => query?.removeEventListener("change", onChange);
}

function hasDesktopWidth() {
	return window.matchMedia?.(DESKTOP_PLAN_MEDIA).matches ?? false;
}

export function useWizardPlanPlacement(fullWidth = false) {
	const wide = useSyncExternalStore(
		subscribeToWidth,
		hasDesktopWidth,
		() => false,
	);
	const docked = wide && !fullWidth;
	const [drawerOpen, setShowPlan] = useState(false);
	const planTrigger = useRef<HTMLButtonElement>(null);
	const planColumn = useRef<HTMLElement>(null);
	useEffect(() => {
		if (docked) setShowPlan(false);
	}, [docked]);
	function restorePlanFocus(event: Event) {
		const target = planTrigger.current ?? planColumn.current;
		if (target) {
			event.preventDefault();
			target.focus({ preventScroll: true });
		}
	}
	return {
		docked,
		showPlan: drawerOpen && !docked,
		setShowPlan,
		planTrigger,
		planColumn,
		restorePlanFocus,
	};
}

export function WizardPlanColumns({
	children,
	preview,
	previewRef,
	hideForm,
}: {
	children: ReactNode;
	preview?: ReactNode;
	previewRef: Ref<HTMLElement>;
	hideForm: boolean;
}) {
	return (
		<div
			className={
				preview
					? "mt-2 grid min-w-0 grid-cols-[minmax(0,1fr)_clamp(19rem,32%,26.25rem)] items-start gap-5"
					: "mt-2 min-w-0"
			}
		>
			<div className="@container/wizard min-w-0 space-y-4" hidden={hideForm}>
				{children}
			</div>
			{preview ? (
				<WizardPlanColumn
					previewRef={previewRef}
					className="sticky top-14 max-h-[calc(100dvh-4rem)] min-w-0 overflow-y-auto border-zinc-800 border-l pb-3 pl-4"
				>
					{preview}
				</WizardPlanColumn>
			) : null}
		</div>
	);
}

export function WizardPlanColumn({
	children,
	previewRef,
	className,
}: {
	children: ReactNode;
	previewRef: Ref<HTMLElement>;
	className: string;
}) {
	const { t } = useT();
	return (
		<aside
			ref={previewRef}
			tabIndex={-1}
			aria-label={t("wizard.planPreview")}
			data-testid="wizard-plan-column"
			className={className}
		>
			{children}
		</aside>
	);
}
