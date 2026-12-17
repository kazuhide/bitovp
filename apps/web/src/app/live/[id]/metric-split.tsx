"use client";

import { Columns2, GripVertical, RotateCcw } from "lucide-react";
import {
	type CSSProperties,
	type ReactNode,
	useCallback,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import { useT } from "@/lib/i18n/context";

const GRIP = 24,
	MIN_LEFT = 360,
	MIN_RIGHT = 320;
export function splitWidth(total: number, ratio: number | null) {
	const space = total - GRIP;
	const initial = Math.min(672, space - 360);
	const left = Math.max(
		MIN_LEFT,
		Math.min(
			space - MIN_RIGHT,
			ratio == null ? initial : Math.round(space * ratio),
		),
	);
	return { left, right: space - left, space };
}

type Drag = {
	pointer: number;
	x: number;
	start: number;
	previous: number | null;
};

export function MetricSplit({
	toolbar,
	timeline,
	detail,
}: {
	toolbar: ReactNode;
	timeline: ReactNode;
	detail: ReactNode;
}) {
	const { t } = useT();
	const container = useRef<HTMLDivElement>(null);
	const grip = useRef<HTMLDivElement>(null);
	const drag = useRef<Drag | null>(null);
	const [ratio, setRatio] = useState<number | null>(null);
	const [moving, setMoving] = useState(false);
	const [width, setWidth] = useState(0);
	const active = !!detail && width >= 768;
	const { left, right, space } = splitWidth(width, ratio);
	const hint = useId(),
		pane = useId();

	const finish = useCallback((cancel: boolean) => {
		const held = drag.current;
		if (!held) return;
		drag.current = null;
		if (cancel) setRatio(held.previous);
		setMoving(false);
		if (grip.current?.hasPointerCapture(held.pointer))
			grip.current.releasePointerCapture(held.pointer);
	}, []);
	useEffect(() => {
		const el = container.current;
		if (!el) return;
		let last = 0;
		function measure(w: number) {
			const next = Math.floor(w);
			if (next === last) return;
			finish(true);
			last = next;
			setWidth(next);
		}
		measure(el.getBoundingClientRect().width);
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(([entry]) => {
			if (entry) measure(entry.contentRect.width);
		});
		observer.observe(el);
		return () => observer.disconnect();
	}, [finish]);
	useEffect(() => {
		if (!moving) return;
		const cancel = () => finish(true);
		const esc = (e: KeyboardEvent) => {
			if (e.key === "Escape") cancel();
		};
		window.addEventListener("blur", cancel);
		window.addEventListener("keydown", esc);
		return () => {
			window.removeEventListener("blur", cancel);
			window.removeEventListener("keydown", esc);
		};
	}, [moving, finish]);
	useEffect(() => {
		if (!active) finish(true);
	}, [active, finish]);

	const resize = (px: number) =>
		setRatio(Math.min(space - MIN_RIGHT, Math.max(MIN_LEFT, px)) / space);
	const size = t("live.metrics.sizes", { left, right });
	const move = (id: number, x: number) => {
		const held = drag.current;
		if (held?.pointer !== id) return;
		const dx = x - held.x;
		if (Math.abs(dx) < 2) setRatio(held.previous);
		else resize(held.start + dx);
	};
	return (
		<div ref={container} className="metric-split-stage">
			<div className="mb-2 flex flex-wrap items-center justify-end gap-2 text-xs">
				{active && (
					<div className="flex flex-wrap rounded-md border border-zinc-700 bg-zinc-900">
						<button
							type="button"
							className="metric-split-action"
							onClick={() => setRatio(0.5)}
						>
							<Columns2 size={14} />
							{t("live.metrics.equal")}
						</button>
						<button
							type="button"
							className="metric-split-action"
							onClick={() => setRatio(null)}
						>
							<RotateCcw size={14} />
							{t("live.metrics.reset")}
						</button>
					</div>
				)}
				{toolbar}
			</div>
			<div
				style={
					active
						? ({
								gridTemplateColumns: `${left}px ${GRIP}px minmax(0,1fr)`,
							} as CSSProperties)
						: undefined
				}
				className={active ? "metric-split-columns" : "metric-split-stacked"}
				data-resizing={moving || undefined}
				data-metric-split={active ? "horizontal" : "vertical"}
			>
				<div id={pane} className="min-w-0">
					{timeline}
				</div>
				{active && (
					// biome-ignore lint/a11y/useSemanticElements: An interactive separator contains a grip and instructions, which an hr cannot contain.
					<div
						ref={grip}
						className="metric-split-grip"
						role="separator"
						aria-orientation="vertical"
						aria-valuemin={MIN_LEFT}
						aria-valuemax={space - MIN_RIGHT}
						aria-valuenow={left}
						aria-valuetext={size}
						aria-controls={pane}
						aria-label={t("live.metrics.width")}
						aria-describedby={hint}
						tabIndex={0}
						onPointerDown={(e) => {
							if (!e.isPrimary || e.button !== 0 || drag.current) return;
							e.preventDefault();
							e.currentTarget.focus({ preventScroll: true });
							e.currentTarget.setPointerCapture(e.pointerId);
							drag.current = {
								pointer: e.pointerId,
								x: e.clientX,
								start: left,
								previous: ratio,
							};
							setMoving(true);
						}}
						onPointerMove={(e) => move(e.pointerId, e.clientX)}
						onPointerUp={(e) => {
							if (drag.current?.pointer === e.pointerId) {
								move(e.pointerId, e.clientX);
								finish(false);
							}
						}}
						onPointerCancel={(e) => {
							if (drag.current?.pointer === e.pointerId) finish(true);
						}}
						onLostPointerCapture={(e) => {
							if (drag.current?.pointer === e.pointerId) finish(true);
						}}
						onDoubleClick={() => setRatio(null)}
						onKeyDown={(e) => {
							if (drag.current || e.ctrlKey || e.altKey || e.metaKey) return;
							const step = e.shiftKey ? 50 : 10;
							switch (e.key) {
								case "ArrowLeft":
									resize(left - step);
									break;
								case "ArrowRight":
									resize(left + step);
									break;
								case "Home":
									resize(MIN_LEFT);
									break;
								case "End":
									resize(space - MIN_RIGHT);
									break;
								case "Enter":
									setRatio(null);
									break;
								default:
									return;
							}
							e.preventDefault();
						}}
					>
						<span id={hint} className="sr-only">
							{t("live.metrics.handleHint")}
						</span>
						<span className="metric-split-knob">
							<GripVertical aria-hidden size={16} />
						</span>
						<span aria-hidden className="metric-split-tip">
							{moving ? size : t("live.metrics.resize")}
						</span>
					</div>
				)}
				{detail && <div className="min-w-0">{detail}</div>}
			</div>
		</div>
	);
}
