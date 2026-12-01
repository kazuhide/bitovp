"use client";

import {
	type PointerEvent,
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { useT } from "@/lib/i18n/context";
import { cn } from "@/lib/utils";

export type ResizableTableColumn = {
	id: string;
	label: string;
	width: number;
	minWidth?: number;
	flex?: boolean;
	align?: "right";
	header?: ReactNode;
};

type ColumnWidths = Record<string, number>;
type DraftWidth = { id: string; width: number };
type ColumnDrag = {
	id: string;
	layout: string;
	target: HTMLDivElement;
	pointerId: number;
	startX: number;
	startWidth: number;
};

const MAX_COLUMN_WIDTH = 4096;
const KEYBOARD_STEP = 16;

function storedWidths(storageKey: string): ColumnWidths {
	try {
		const prefix = `${storageKey}:`;
		return Object.fromEntries(
			Object.keys(localStorage)
				.filter((key) => key.startsWith(prefix))
				.map(
					(key) =>
						[
							key.slice(prefix.length),
							Number(localStorage.getItem(key)),
						] as const,
				)
				.filter(
					([, width]) =>
						Number.isSafeInteger(width) &&
						width > 0 &&
						width <= MAX_COLUMN_WIDTH,
				),
		);
	} catch {
		return {};
	}
}

function boundedWidth(width: number, minWidth: number) {
	return Math.min(MAX_COLUMN_WIDTH, Math.max(minWidth, Math.round(width)));
}

export function ResizableTable({
	storageKey,
	columns,
	children,
}: {
	storageKey: string;
	columns: readonly ResizableTableColumn[];
	children: ReactNode;
}) {
	const { t } = useT();
	const table = useRef<HTMLTableElement>(null);
	const drag = useRef<ColumnDrag>(null);
	const [containerWidth, setContainerWidth] = useState(0);
	const [widths, setWidths] = useState<ColumnWidths>({});
	const [draft, setDraft] = useState<DraftWidth | null>(null);
	const layout = JSON.stringify([
		containerWidth,
		...columns.map(({ id }) => id),
	]);
	const clearDrag = useCallback(() => {
		const active = drag.current;
		if (!active) return;
		drag.current = null;
		setDraft(null);
		if (active.target.hasPointerCapture(active.pointerId)) {
			active.target.releasePointerCapture(active.pointerId);
		}
	}, []);

	useLayoutEffect(() => {
		setWidths(storedWidths(storageKey));
	}, [storageKey]);
	useLayoutEffect(() => {
		const container = table.current?.parentElement;
		if (!container) return;
		const measure = () => setContainerWidth(container.clientWidth);
		measure();
		const observer =
			typeof ResizeObserver === "undefined"
				? null
				: new ResizeObserver(measure);
		observer?.observe(container);
		return () => observer?.disconnect();
	}, []);
	useLayoutEffect(() => {
		// The VOD column picker and permissions can change the layout mid-drag.
		if (drag.current && drag.current.layout !== layout) clearDrag();
	}, [layout, clearDrag]);
	useEffect(() => {
		function cancelOnEscape(event: KeyboardEvent) {
			if (event.key !== "Escape" || !drag.current) return;
			event.preventDefault();
			clearDrag();
		}
		document.addEventListener("keydown", cancelOnEscape, true);
		return () => document.removeEventListener("keydown", cancelOnEscape, true);
	}, [clearDrag]);

	const defaultWidth = columns.reduce((sum, column) => sum + column.width, 0);
	// Keep the automatic Name width stable when the user adjusts another column.
	const spareWidth = Math.max(0, containerWidth - defaultWidth);
	const resolved = columns.map((column) => {
		const preferred = draft?.id === column.id ? draft.width : widths[column.id];
		const fallback = column.width + (column.flex ? spareWidth : 0);
		return {
			...column,
			width: boundedWidth(
				column.minWidth === undefined ? column.width : (preferred ?? fallback),
				column.minWidth ?? column.width,
			),
		};
	});
	const tableWidth = resolved.reduce((sum, column) => sum + column.width, 0);

	function saveWidth(id: string, width: number | null) {
		setWidths((current) => {
			const next = { ...current };
			if (width === null) delete next[id];
			else next[id] = width;
			return next;
		});
		// Tabs can save widths for different columns independently.
		const key = `${storageKey}:${id}`;
		try {
			if (width === null) localStorage.removeItem(key);
			else localStorage.setItem(key, String(width));
		} catch {
			// The preference remains available for this visit.
		}
	}

	function matchingDrag(event: PointerEvent<HTMLDivElement>) {
		const active = drag.current;
		return active?.pointerId === event.pointerId &&
			active.target === event.currentTarget
			? active
			: null;
	}

	function resize(
		event: PointerEvent<HTMLDivElement>,
		minWidth: number,
		commit: boolean,
	) {
		const active = matchingDrag(event);
		if (!active) return;
		const width = boundedWidth(
			active.startWidth + event.clientX - active.startX,
			minWidth,
		);
		if (commit) {
			if (width !== active.startWidth) saveWidth(active.id, width);
			clearDrag();
		} else {
			setDraft(width === active.startWidth ? null : { id: active.id, width });
		}
	}

	return (
		<table
			ref={table}
			className="table-fixed text-sm"
			style={{ width: tableWidth }}
		>
			<colgroup>
				{resolved.map(({ id, width }) => (
					<col key={id} style={{ width }} />
				))}
			</colgroup>
			<thead>
				<tr className="border-zinc-800 border-b text-left text-xs text-zinc-500">
					{resolved.map(({ id, label, header, width, minWidth, align }) => {
						const resizeLabel = t("common.resizeColumn", { name: label });
						return (
							<th
								key={id}
								scope="col"
								aria-label={header === undefined ? label : undefined}
								className={cn(
									"relative px-3 py-2 font-medium",
									minWidth !== undefined && "pr-6",
									align === "right" && "text-right",
								)}
							>
								{header ?? <span className="block wrap-anywhere">{label}</span>}
								{minWidth !== undefined && (
									// biome-ignore lint/a11y/useSemanticElements: An adjustable table divider needs a focusable separator.
									<div
										role="separator"
										tabIndex={0}
										aria-label={resizeLabel}
										aria-orientation="vertical"
										aria-valuemin={minWidth}
										aria-valuemax={MAX_COLUMN_WIDTH}
										aria-valuenow={width}
										title={resizeLabel}
										className="group absolute inset-y-0 right-0 flex w-5 touch-none cursor-col-resize select-none items-center justify-center outline-none"
										onPointerDown={(event) => {
											if (
												event.button !== 0 ||
												!event.isPrimary ||
												drag.current
											)
												return;
											event.preventDefault();
											event.currentTarget.focus({ preventScroll: true });
											event.currentTarget.setPointerCapture(event.pointerId);
											drag.current = {
												id,
												layout,
												target: event.currentTarget,
												pointerId: event.pointerId,
												startX: event.clientX,
												startWidth: width,
											};
										}}
										onPointerMove={(event) => resize(event, minWidth, false)}
										onPointerUp={(event) => resize(event, minWidth, true)}
										onPointerCancel={(event) => {
											if (matchingDrag(event)) clearDrag();
										}}
										onLostPointerCapture={(event) => {
											if (matchingDrag(event)) clearDrag();
										}}
										onDoubleClick={() => saveWidth(id, null)}
										onKeyDown={(event) => {
											if (drag.current) return;
											const targets = {
												ArrowLeft: width - KEYBOARD_STEP,
												ArrowRight: width + KEYBOARD_STEP,
												Home: minWidth,
												End: MAX_COLUMN_WIDTH,
												Enter: null,
											};
											if (!Object.hasOwn(targets, event.key)) return;
											event.preventDefault();
											const target = targets[event.key as keyof typeof targets];
											const next =
												target === null ? null : boundedWidth(target, minWidth);
											if (next !== width) saveWidth(id, next);
										}}
									>
										<span
											aria-hidden="true"
											className="h-4 w-px rounded bg-zinc-700 group-hover:w-0.5 group-hover:bg-emerald-500 group-focus-visible:w-0.5 group-focus-visible:bg-emerald-500 group-focus-visible:ring-2 group-focus-visible:ring-emerald-500"
										/>
									</div>
								)}
							</th>
						);
					})}
				</tr>
			</thead>
			{children}
		</table>
	);
}
