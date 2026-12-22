"use client";

import { useEffect } from "react";

const gestures = ["pointerdown", "keydown", "wheel"] as const;

/** AWS evaluation only. No timer, URLs visited, keystrokes or coordinates. */
export function EvaluationActivity() {
	useEffect(() => {
		let last = -Infinity;
		function mark(event?: Event) {
			if ((event && !event.isTrusted) || document.visibilityState !== "visible")
				return;
			const now = performance.now();
			if (now - last < 30_000) return;
			last = now;
			void fetch("/api/activity", {
				method: "HEAD",
				headers: { "x-bitovp-interaction": "1" },
				cache: "no-store",
				mode: "same-origin",
				redirect: "error",
			}).catch(() => {
				/* The next real gesture can retry. */
			});
		}
		mark();
		for (const event of gestures)
			window.addEventListener(event, mark, { capture: true, passive: true });
		return () => {
			for (const event of gestures)
				window.removeEventListener(event, mark, true);
		};
	}, []);
	return null;
}
