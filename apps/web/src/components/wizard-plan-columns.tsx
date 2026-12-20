"use client";

import {
	type ComponentPropsWithRef,
	type CSSProperties,
	type FocusEvent,
	type PointerEvent,
	type ReactNode,
	type Ref,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { useT } from "@/lib/i18n/context";
import { cn } from "@/lib/utils";

const DESKTOP_PLAN_MEDIA = "(min-width: 80rem) and (min-height: 24rem)";
const PLAN_WIDTH_KEY = "bitovp:wizard-plan-width";
const COLUMN_GAP = 24;
const MIN_FORM_WIDTH = 384;
const MIN_PREVIEW_WIDTH = 288;
const KEYBOARD_STEP = 32;

// Match the pixel bounds of the resizer so text zoom cannot squeeze the form.
const DEFAULT_COLUMNS =
	"xl:grid-cols-[minmax(0,1fr)_clamp(288px,32%,420px)] min-[90rem]:grid-cols-[minmax(0,1fr)_420px]";
const RESIZED_COLUMNS = "xl:grid-cols-[minmax(0,1fr)_var(--wizard-plan-width)]";

function loadPlanWidth() {
	try {
		const width = Number(localStorage.getItem(PLAN_WIDTH_KEY));
		return Number.isSafeInteger(width) && width > 0 ? width : null;
	} catch {
		return null;
	}
}

function savePlanWidth(width: number | null) {
	try {
		if (width === null) localStorage.removeItem(PLAN_WIDTH_KEY);
		else localStorage.setItem(PLAN_WIDTH_KEY, String(width));
	} catch {
		// Resizing still works when browser policy disables storage.
	}
}

function subscribeToViewport(onChange: () => void) {
	const query = window.matchMedia?.(DESKTOP_PLAN_MEDIA);
	query?.addEventListener("change", onChange);
	return () => query?.removeEventListener("change", onChange);
}

function hasRoomForPlan() {
	return window.matchMedia?.(DESKTOP_PLAN_MEDIA).matches ?? false;
}

export function useWizardPlanPlacement(fullWidth = false) {
	const hasRoom = useSyncExternalStore(
		subscribeToViewport,
		hasRoomForPlan,
		() => false,
	);
	const docked = hasRoom && !fullWidth;
	const [drawerOpen, setShowPlan] = useState(false);
	const planTrigger = useRef<HTMLButtonElement>(null);
	const planColumn = useRef<HTMLElement>(null);
	const inlinePreview = useRef<HTMLElement>(null);
	const wizard = useRef<HTMLElement>(null);
	const previousDocked = useRef(docked);
	const focusHome = useRef<"preview" | "back" | "next" | undefined>(undefined);

	useEffect(() => {
		if (docked) setShowPlan(false);
	}, [docked]);
	useEffect(() => {
		function clearFocusAfterPointerDown(event: globalThis.PointerEvent) {
			if (
				event.target instanceof Node &&
				!document.activeElement?.contains(event.target)
			)
				focusHome.current = undefined;
		}
		document.addEventListener("pointerdown", clearFocusAfterPointerDown, true);
		return () =>
			document.removeEventListener(
				"pointerdown",
				clearFocusAfterPointerDown,
				true,
			);
	}, []);
	useEffect(() => {
		if (previousDocked.current === docked) return;
		previousDocked.current = docked;
		// Repair focus when resizing removes the focused preview or step control.
		if (
			document.activeElement !== document.body &&
			document.activeElement !== document.documentElement
		)
			return;
		const home = focusHome.current;
		if (home === "preview") {
			const target = docked
				? planColumn.current
				: (planTrigger.current ?? inlinePreview.current);
			target?.focus({ preventScroll: true });
		} else if (home) {
			const target =
				wizard.current?.querySelector<HTMLButtonElement>(
					`[data-wizard-move="${home}"]:enabled`,
				) ??
				wizard.current?.querySelector<HTMLButtonElement>(
					"nav button[aria-current=step]",
				);
			target?.focus();
		}
	}, [docked]);

	function onFocusCapture(event: FocusEvent<HTMLElement>) {
		const target = event.target;
		if (
			target === planTrigger.current ||
			planColumn.current?.contains(target) ||
			inlinePreview.current?.contains(target)
		) {
			focusHome.current = "preview";
			return;
		}
		const movement =
			target.closest<HTMLElement>("[data-wizard-move]")?.dataset.wizardMove;
		focusHome.current =
			movement === "back" || movement === "next" ? movement : undefined;
	}

	function onBlurCapture(event: FocusEvent<HTMLElement>) {
		const target = event.relatedTarget;
		if (
			target &&
			target !== document.body &&
			target !== document.documentElement &&
			!event.currentTarget.contains(target)
		)
			focusHome.current = undefined;
	}

	// Radix restores the trigger asynchronously on close. Defer field focus
	// until that handoff, including when the destination is a different step.
	type FieldTarget = string | (() => string | undefined);
	const pendingField = useRef<FieldTarget | null>(null);
	const [jump, setJump] = useState<{ id: FieldTarget }>();
	function goToWizardField(id: FieldTarget, navigate?: () => void) {
		if (drawerOpen && !docked) pendingField.current = id;
		else setJump({ id });
		setShowPlan(false);
		navigate?.();
	}
	useLayoutEffect(() => {
		if (!jump) return;
		const root = wizard.current;
		if (!root) return;
		let frame: number | undefined;
		let attempts = 0;
		function reveal() {
			if (!root?.isConnected) return;
			const id = typeof jump?.id === "function" ? jump.id() : jump?.id;
			const element = document.getElementById(id ?? "");
			if (element && root.contains(element)) {
				const parents: HTMLDetailsElement[] = [];
				for (
					let p: HTMLElement | null = element;
					p && p !== root;
					p = p.parentElement
				) {
					if (p instanceof HTMLDetailsElement && !p.open) parents.unshift(p);
				}
				for (const parent of parents) parent.open = true;
				const interactive =
					"input:not([type=hidden]):enabled,select:enabled,textarea:enabled,button:enabled,[tabindex]:not(:disabled)";
				const target = element.matches(interactive)
					? element
					: (element.querySelector<HTMLElement>(
							":enabled[aria-invalid=true]",
						) ??
						element.querySelector<HTMLElement>(
							"input:not([type=hidden]):enabled,select:enabled,textarea:enabled",
						) ??
						element.querySelector<HTMLElement>(`${interactive},summary`));
				if (target && !target.closest("[hidden],[inert]")) {
					target.focus({ preventScroll: true });
					if (document.activeElement === target) {
						target.scrollIntoView?.({ block: "center", inline: "nearest" });
						return;
					}
				}
			}
			if (++attempts < 8 && typeof requestAnimationFrame === "function")
				frame = requestAnimationFrame(reveal);
			else
				root
					.querySelector<HTMLElement>("nav button[aria-current=step]")
					?.focus();
		}
		reveal();
		return () => {
			if (frame !== undefined) cancelAnimationFrame(frame);
		};
	}, [jump]);
	function restorePlanFocus(event: Event) {
		if (pendingField.current !== null) {
			event.preventDefault();
			setJump({ id: pendingField.current });
			pendingField.current = null;
			return;
		}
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
		inlinePreview,
		layoutFocus: { ref: wizard, onFocusCapture, onBlurCapture },
		goToWizardField,
		restorePlanFocus,
	};
}

export function WizardPlanLayout({
	children,
	preview,
	previewRef,
	className,
	style,
	...sectionProps
}: ComponentPropsWithRef<"section"> & {
	preview?: ReactNode;
	previewRef: Ref<HTMLElement>;
}) {
	const { t } = useT();
	const previewId = useId();
	const splitterRef = useRef<HTMLDivElement>(null);
	const drag = useRef<{
		pointerId: number;
		startX: number;
		startWidth: number;
	}>(null);
	const [preferredWidth, setPreferredWidth] = useState<number | null>(null);
	const [dragWidth, setDragWidth] = useState<number | null>(null);
	const [geometry, setGeometry] = useState({ available: 0, pane: 0 });
	const hasPreview = Boolean(preview);

	useEffect(() => setPreferredWidth(loadPlanWidth()), []);
	useLayoutEffect(() => {
		const pane = splitterRef.current?.parentElement;
		const layout = pane?.parentElement;
		if (!hasPreview || !pane || !layout) {
			drag.current = null;
			setDragWidth(null);
			return;
		}
		const measure = () => {
			const available = Math.max(0, layout.clientWidth - COLUMN_GAP);
			const width = Math.round(pane.getBoundingClientRect().width);
			setGeometry((current) =>
				current.available === available && current.pane === width
					? current
					: { available, pane: width },
			);
		};
		measure();
		if (typeof ResizeObserver === "undefined") {
			window.addEventListener("resize", measure);
			return () => window.removeEventListener("resize", measure);
		}
		const observer = new ResizeObserver(measure);
		observer.observe(layout);
		observer.observe(pane);
		return () => observer.disconnect();
	}, [hasPreview]);

	const maxWidth =
		geometry.available -
		Math.min(MIN_FORM_WIDTH, Math.floor(geometry.available / 2));
	const minWidth = Math.min(MIN_PREVIEW_WIDTH, maxWidth);
	const constrain = (width: number) =>
		Math.min(maxWidth, Math.max(minWidth, width));
	const requestedWidth = dragWidth ?? preferredWidth;
	const customWidth =
		requestedWidth !== null && maxWidth > 0 ? constrain(requestedWidth) : null;
	const visibleWidth = customWidth ?? geometry.pane;
	const label = t("wizard.resizePlanPreview");

	function updateWidth(width: number | null) {
		setPreferredWidth(width);
		savePlanWidth(width);
	}

	function clearDrag(target: HTMLDivElement) {
		const active = drag.current;
		drag.current = null;
		setDragWidth(null);
		if (active && target.hasPointerCapture(active.pointerId)) {
			target.releasePointerCapture(active.pointerId);
		}
	}

	function cancelDrag(event: PointerEvent<HTMLDivElement>) {
		if (event.pointerId === drag.current?.pointerId) {
			clearDrag(event.currentTarget);
		}
	}

	function resize(event: PointerEvent<HTMLDivElement>, commit: boolean) {
		const active = drag.current;
		if (active?.pointerId !== event.pointerId) return;
		const offset = active.startX - event.clientX;
		const width = Math.round(active.startWidth + offset);
		if (!commit) {
			setDragWidth(offset ? width : null);
			return;
		}
		const boundedWidth = constrain(width);
		if (offset && boundedWidth !== active.startWidth) updateWidth(boundedWidth);
		clearDrag(event.currentTarget);
	}

	return (
		<section
			{...sectionProps}
			className={cn(
				"min-h-[70vh] min-w-0",
				hasPreview && "grid grid-cols-1 items-start gap-6",
				hasPreview &&
					(customWidth === null ? DEFAULT_COLUMNS : RESIZED_COLUMNS),
				className,
			)}
			style={
				hasPreview && customWidth !== null
					? ({
							...style,
							"--wizard-plan-width": `${customWidth}px`,
						} as CSSProperties)
					: style
			}
		>
			{children}
			{hasPreview && (
				<aside
					id={previewId}
					ref={previewRef}
					tabIndex={-1}
					aria-label={t("wizard.planPreview")}
					data-testid="wizard-plan-column"
					className="hidden min-w-0 xl:sticky xl:top-4 xl:block"
				>
					{/* biome-ignore lint/a11y/useSemanticElements: This focusable pane splitter handles resizing; an hr is a static rule. */}
					<div
						ref={splitterRef}
						role="separator"
						tabIndex={0}
						aria-label={label}
						aria-orientation="vertical"
						aria-controls={previewId}
						aria-valuemin={Math.min(minWidth, visibleWidth)}
						aria-valuemax={Math.max(maxWidth, visibleWidth)}
						aria-valuenow={visibleWidth}
						title={label}
						className="group absolute inset-y-0 -left-6 z-10 flex w-6 touch-none cursor-col-resize items-center justify-center focus-visible:outline-none"
						onPointerDown={(event) => {
							if (
								event.button !== 0 ||
								!event.isPrimary ||
								drag.current ||
								!visibleWidth
							)
								return;
							event.preventDefault();
							event.currentTarget.focus({ preventScroll: true });
							event.currentTarget.setPointerCapture(event.pointerId);
							drag.current = {
								pointerId: event.pointerId,
								startX: event.clientX,
								startWidth: visibleWidth,
							};
						}}
						onPointerMove={(event) => resize(event, false)}
						onPointerUp={(event) => resize(event, true)}
						onPointerCancel={cancelDrag}
						onLostPointerCapture={cancelDrag}
						onDoubleClick={() => updateWidth(null)}
						onKeyDown={(event) => {
							if (event.key === "Escape" && drag.current) {
								event.preventDefault();
								clearDrag(event.currentTarget);
								return;
							}
							if (drag.current || !visibleWidth) return;
							const targets = {
								ArrowLeft: visibleWidth + KEYBOARD_STEP,
								ArrowRight: visibleWidth - KEYBOARD_STEP,
								Home: minWidth,
								End: maxWidth,
							};
							if (!Object.hasOwn(targets, event.key)) return;
							event.preventDefault();
							const width = constrain(
								targets[event.key as keyof typeof targets],
							);
							if (width !== visibleWidth) updateWidth(width);
						}}
					>
						<span
							aria-hidden="true"
							className="h-8 w-0.5 rounded bg-zinc-600 group-hover:bg-emerald-500 group-focus-visible:bg-emerald-500 group-focus-visible:ring-2 group-focus-visible:ring-emerald-500"
						/>
					</div>
					{preview}
				</aside>
			)}
		</section>
	);
}
