import assert from "node:assert/strict";

export const liveDisclosureButtons = [
	"[data-disclosure] > button",
	"nav[data-live-section-nav] > button",
	'button[aria-controls="feeder-new-session-form"]',
	'button[data-live-disclosure-heading="action"]',
].join(", ");

const closedDisclosures = [
	"details:not([open]) > summary:visible",
	`:is(${liveDisclosureButtons})[aria-expanded=false]:enabled:visible`,
].join(", ");

export async function settleLiveLayout(page) {
	await page.evaluate(async () => {
		await document.fonts.ready;
		await new Promise((resolve) =>
			requestAnimationFrame(() => requestAnimationFrame(resolve)),
		);
	});
}

/** Follow the browser's native disclosure behavior, including nested and per-row details. */
export async function expandLiveLayoutDisclosures(page) {
	const candidates = page.locator("main").locator(closedDisclosures);
	for (let activated = 0; activated < 500; activated++) {
		// Chromium can give descendants of a closed details a layout box. Only
		// consider the summary on the outer boundary until it has been opened.
		const index = await candidates.evaluateAll((nodes) =>
			nodes.findIndex(
				(node) =>
					!node.closest("[hidden]") &&
					!(node.matches("summary")
						? node.parentElement?.parentElement?.closest("details:not([open])")
						: node.closest("details:not([open])")),
			),
		);
		if (index === -1) {
			await settleLiveLayout(page);
			return activated;
		}
		const trigger = await candidates.nth(index).elementHandle();
		assert.ok(trigger);
		try {
			await trigger.press("Enter", { timeout: 3_000 });
			const expanded = await page.waitForFunction(
				(element) =>
					element.matches("summary")
						? element.parentElement?.hasAttribute("open")
						: element.getAttribute("aria-expanded") === "true",
				trigger,
				{ timeout: 3_000 },
			);
			await expanded.dispose();
		} finally {
			await trigger.dispose();
		}
	}
	throw new Error("The Live page did not settle after 500 disclosure actions");
}
