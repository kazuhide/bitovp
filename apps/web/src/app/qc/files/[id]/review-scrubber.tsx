import type { PointerEvent, ReactNode } from "react";
import type { Domain } from "./review-clock";

/** Only graph space scrubs. The adjacent native range provides keyboard access. */
export function Scrubber({
	children,
	domain,
	seek,
}: {
	children: ReactNode;
	domain: Domain;
	seek: (ms: number) => void;
}) {
	if (domain.to <= domain.from) return children;
	function scrub(event: PointerEvent<HTMLDivElement>) {
		const { width, left } = event.currentTarget.getBoundingClientRect();
		if (width <= 0) return;
		const fraction = Math.max(0, Math.min(1, (event.clientX - left) / width));
		seek(Math.round(domain.from + (domain.to - domain.from) * fraction));
	}
	return (
		<div
			className="relative cursor-crosshair touch-pan-y"
			role="presentation"
			onPointerDown={(event) => {
				if (!event.isPrimary || event.button !== 0) return;
				event.currentTarget.setPointerCapture?.(event.pointerId);
				scrub(event);
			}}
			onPointerMove={(event) => {
				if (
					event.isPrimary &&
					event.currentTarget.hasPointerCapture?.(event.pointerId)
				)
					scrub(event);
			}}
		>
			{children}
		</div>
	);
}
