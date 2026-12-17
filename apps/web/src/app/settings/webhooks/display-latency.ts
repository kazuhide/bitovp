"use client";

import { useEffect, useRef, useState } from "react";

type Receipt = { id: string; receivedAt: string; signatureValid: boolean };

/**
 * Estimate arrival → first paint of the newest history page. The two frames
 * enclose a rendering opportunity. A delayed poll, network and client/server
 * clock skew all affect this value, so it stays local to the tab.
 */
export function useDisplayLatency(page: readonly Receipt[] | undefined) {
	const [delays, setDelays] = useState<ReadonlyMap<string, number>>(new Map());
	const visibleSince = useRef<{ start: number } | null>(null);
	const previousPage = useRef(new Set<string>());
	useEffect(() => {
		const reset = () => {
			visibleSince.current =
				document.visibilityState === "visible" ? { start: Date.now() } : null;
		};
		reset();
		document.addEventListener("visibilitychange", reset);
		return () => document.removeEventListener("visibilitychange", reset);
	}, []);
	useEffect(() => {
		if (!page?.length || typeof requestAnimationFrame !== "function") return;
		const previous = previousPage.current;
		const current = new Set(page.map((event) => event.id));
		previousPage.current = current;
		const since = visibleSince.current;
		if (since === null) return;
		const commit = Date.now();
		const fresh = page.flatMap(({ id, receivedAt, signatureValid }) => {
			const at = Date.parse(receivedAt);
			return signatureValid &&
				!previous.has(id) &&
				at > since.start &&
				at <= commit
				? [{ id, at }]
				: [];
		});
		if (!fresh.length) return;
		// The newest query page can be replaced before its first paint (e.g.
		// processedAt just changed). Keep the row eligible until that frame.
		for (const { id } of fresh) current.delete(id);
		let frame = requestAnimationFrame(() => {
			frame = requestAnimationFrame(() => {
				for (const { id } of fresh) current.add(id);
				const display = Date.now();
				if (
					document.visibilityState !== "visible" ||
					visibleSince.current !== since ||
					display < commit
				)
					return;
				setDelays((old) => {
					const next = new Map(old);
					for (const { id, at } of fresh)
						if (!next.has(id)) next.set(id, display - at);
					return new Map([...next].slice(-500));
				});
			});
		});
		return () => cancelAnimationFrame(frame);
	}, [page]);
	return delays;
}
