import { expect, type Locator, type Page } from "@playwright/test";

export type Box = { x: number; y: number; width: number; height: number };

export async function centerInWindow(locator: Locator) {
	await expect(locator).toBeVisible();
	await locator.evaluate((element) => {
		const box = element.getBoundingClientRect();
		// Scroll the document so a clipped action cannot be rescued by scrolling
		// its own overflow-hidden ancestor.
		window.scrollTo({
			top: window.scrollY + box.top + (box.height - window.innerHeight) / 2,
			behavior: "instant",
		});
	});
}

export function measureActionGeometry(locator: Locator) {
	return locator.evaluate(
		(element) =>
			new Promise<{
				box: Box;
				unclipped: boolean;
				hittable: boolean;
				documentFits: boolean;
			}>((resolve, reject) => {
				const observer = new IntersectionObserver(([entry]) => {
					observer.disconnect();
					if (!entry) {
						reject(new Error("Missing observed control"));
						return;
					}
					const observed = entry.boundingClientRect;
					const visible = entry.intersectionRect;
					const rect = element.getBoundingClientRect();
					// Stay inside rounded corners and keep consecutive probes at
					// most 8 CSS px apart, even on a wide select.
					const xSamples: number[] = [];
					const ySamples: number[] = [];
					for (const [samples, start, length] of [
						[xSamples, rect.x, rect.width],
						[ySamples, rect.y, rect.height],
					] as const) {
						const inset = Math.min(4, length / 4);
						const span = length - 2 * inset;
						const intervals = Math.max(1, Math.ceil(span / 8));
						for (let index = 0; index <= intervals; index++) {
							samples.push(start + inset + (index / intervals) * span);
						}
					}
					const hitsControl = (x: number, y: number) =>
						element.contains(document.elementFromPoint(x, y));
					resolve({
						documentFits:
							document.documentElement.scrollWidth <=
							document.documentElement.clientWidth + 1,
						box: {
							x: rect.x,
							y: rect.y + window.scrollY,
							width: rect.width,
							height: rect.height,
						},
						unclipped:
							entry.isIntersecting &&
							observed.width - visible.width <= 1 &&
							observed.height - visible.height <= 1,
						hittable:
							hitsControl(rect.x + rect.width / 2, rect.y + rect.height / 2) &&
							xSamples.every((x) => ySamples.every((y) => hitsControl(x, y))),
					});
				});
				observer.observe(element);
			}),
	);
}

export async function visibleActionBox(locator: Locator): Promise<Box> {
	await expect(locator).toBeVisible();
	const measurement = await measureActionGeometry(locator);
	expect(measurement.unclipped, `${locator} is fully visible`).toBe(true);
	expect(
		measurement.hittable,
		`${locator} is hittable at its interior sample points`,
	).toBe(true);
	return measurement.box;
}

export async function expectUsableAction(control: Locator, scenario: string) {
	await centerInWindow(control);
	await expect
		.poll(() => measureActionGeometry(control), {
			message: scenario,
			timeout: 4_000,
		})
		.toMatchObject({ documentFits: true, unclipped: true, hittable: true });
}

export async function withLargeText(page: Page, verify: () => Promise<void>) {
	const root = page.locator("html");
	const original = await root.evaluate((element) => {
		const fontSize = element.style.fontSize;
		const base = getComputedStyle(element).fontSize;
		element.style.fontSize = "150%";
		return { fontSize, scaledSize: Number.parseFloat(base) * 1.5 };
	});
	try {
		await expect(root).toHaveCSS("font-size", `${original.scaledSize}px`);
		await verify();
	} finally {
		await root.evaluate((element, fontSize) => {
			element.style.fontSize = fontSize;
		}, original.fontSize);
	}
}
