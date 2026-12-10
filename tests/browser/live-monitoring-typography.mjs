import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const leanDirectory = fileURLToPath(
	new URL("../../verification/lean/encoding-resources/", import.meta.url),
);

export function assertMonitoringTypography(snapshot, label) {
	const result = spawnSync(
		process.env.BITOVP_LAYOUT_LEAN ?? "lean",
		["-DwarningAsError=true", "--run", "../MonitoringTypography.lean"],
		{
			cwd: leanDirectory,
			encoding: "utf8",
			input: JSON.stringify(snapshot),
			timeout: 30_000,
		},
	);
	if (result.error) throw result.error;
	assert.equal(
		result.status,
		0,
		`${label} typography check failed\n${result.stdout}${result.stderr}`,
	);
	return snapshot;
}

/**
 * A function evaluated in the test browser. Measure visible text nodes, so an
 * oversized span inside a correctly sized ancestor cannot hide from the check.
 */
function readTypography({ surface }) {
	const scale =
		Number.parseFloat(getComputedStyle(document.documentElement).fontSize) / 16;
	const centipixels = (value) => Math.round((100 * value) / scale);
	const visible = (element) =>
		element.getClientRects().length > 0 &&
		getComputedStyle(element).visibility === "visible" &&
		!element.closest('[aria-hidden="true"], [hidden]');
	const measure = (element, id, role) => {
		const style = getComputedStyle(element);
		const lineHeight = Number.parseFloat(style.lineHeight);
		return {
			id,
			role,
			size: centipixels(Number.parseFloat(style.fontSize)),
			lineHeight: Number.isFinite(lineHeight) ? centipixels(lineHeight) : null,
		};
	};
	const label = (element) =>
		(element.innerText ?? element.textContent ?? "")
			.trim()
			.replace(/\s+/g, " ")
			.slice(0, 60);
	const result = {
		surface,
		layoutOverflow: centipixels(
			Math.max(
				0,
				document.documentElement.scrollWidth -
					document.documentElement.clientWidth,
			),
		),
		summaryHeight: 0,
		closedDisclosures: 0,
		missing: [],
		text: [],
		headerPairs: [],
	};
	if (surface === "grafana") {
		const heading = [...document.querySelectorAll("h2")].find(
			(element) => visible(element) && label(element) === "Broadcast summary",
		);
		let panel = heading?.parentElement;
		while (
			panel &&
			!panel.querySelector('[role="table"], [role="grid"], table')
		) {
			panel = panel.parentElement;
		}
		if (!heading || !panel || panel === document.body) {
			result.missing.push("Broadcast summary panel");
			return result;
		}
		const headers = [
			...panel.querySelectorAll('[role="columnheader"], th'),
		].filter(visible);
		const cells = [
			...panel.querySelectorAll('[role="cell"], [role="gridcell"], td'),
		].filter(visible);
		if (headers.length !== 3 || cells.length !== 3) {
			result.missing.push(
				`Expected three labels and three values, found ${headers.length} / ${cells.length}`,
			);
		}
		for (const title of [
			"Broadcast state",
			"Last input observation",
			"Last push receipt",
			"Last poll receipt",
		]) {
			if (
				[...document.querySelectorAll("h2")].some(
					(element) => visible(element) && label(element) === title,
				)
			) {
				result.missing.push(`Oversized summary card: ${title}`);
			}
		}
		result.summaryHeight = centipixels(panel.getBoundingClientRect().height);
		for (const [elements, role] of [
			[headers, "grafana-column"],
			[cells, "grafana-value"],
		]) {
			for (const [index, element] of elements.entries()) {
				const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
				let node = walker.nextNode();
				let measured = false;
				while (node) {
					if (node.textContent.trim() && visible(node.parentElement)) {
						result.text.push(
							measure(node.parentElement, `${role} ${index + 1}`, role),
						);
						measured = true;
					}
					node = walker.nextNode();
				}
				if (!measured)
					result.text.push(measure(element, `${role} ${index + 1}`, role));
			}
		}
		return result;
	}
	const root = document.querySelector("[data-live-channel-detail]");
	if (!root) {
		result.missing.push("Live channel detail");
		return result;
	}
	const controls = [
		...root.querySelectorAll(
			"summary, [data-disclosure] > button[aria-expanded]",
		),
	].filter(visible);
	if (!controls.length) result.missing.push("Live detail disclosures");
	for (const control of controls) {
		const kind = control.dataset.liveDisclosureHeading;
		if (!["section", "detail", "action"].includes(kind)) {
			result.missing.push(
				`Disclosure without a typography role: ${label(control)}`,
			);
		}
		if (
			(kind === "section" &&
				!control.querySelector('[data-live-text="section-title"]')) ||
			(kind === "detail" &&
				!control.querySelector('[data-live-text="detail-title"]') &&
				control.dataset.liveText !== "detail-title")
		) {
			result.missing.push(`Disclosure without a title: ${label(control)}`);
		}
		if (
			control.tagName === "SUMMARY"
				? !control.parentElement.open
				: control.getAttribute("aria-expanded") === "false"
		) {
			result.closedDisclosures += 1;
		}
		if (kind === "action")
			result.text.push(measure(control, label(control), "live-action"));
	}

	const roles = new Set([
		"group-title",
		"section-title",
		"detail-title",
		"summary",
		"detail-value",
	]);
	for (const element of root.querySelectorAll("[data-live-text]")) {
		const role = element.dataset.liveText;
		if (roles.has(role) && visible(element)) {
			result.text.push(measure(element, label(element), `live-${role}`));
		}
	}
	for (const title of root.querySelectorAll(
		'[data-live-text="section-title"]',
	)) {
		const summary = title.parentElement.querySelector(
			':scope > [data-live-text="summary"]',
		);
		if (!summary || !visible(title) || !visible(summary)) continue;
		const bounds = (element) => {
			const { left, right, top, bottom } = element.getBoundingClientRect();
			return {
				left: centipixels(left),
				right: centipixels(right),
				top: centipixels(top),
				bottom: centipixels(bottom),
			};
		};
		result.headerPairs.push({
			id: label(title),
			title: bounds(title),
			summary: bounds(summary),
		});
	}
	const measured = new Set();
	for (const body of root.querySelectorAll("[data-live-disclosure-body]")) {
		if (!visible(body)) continue;
		const section = body.closest("details")?.querySelector(":scope > summary");
		const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
		for (let node = walker.nextNode(); node; node = walker.nextNode()) {
			const element = node.parentElement;
			if (
				measured.has(element) ||
				!node.textContent.trim() ||
				element.matches("script,style,option") ||
				!visible(element)
			)
				continue;
			measured.add(element);
			result.text.push(
				measure(
					element,
					`${section ? label(section) : "Details"} / ${label(element)}`,
					"live-body",
				),
			);
		}
	}
	return result;
}

export async function collectLiveMonitoringTypography(page) {
	await page.evaluate(() => document.fonts.ready.then(() => undefined));
	return page.evaluate(readTypography, { surface: "live" });
}

export async function assertLiveMonitoringTypography(
	page,
	{ label = "Live detail" } = {},
) {
	return assertMonitoringTypography(
		await collectLiveMonitoringTypography(page),
		label,
	);
}

export async function assertGrafanaMonitoringTypography(
	page,
	{ label = "Grafana" } = {},
) {
	await page.evaluate(() => document.fonts.ready.then(() => undefined));
	return assertMonitoringTypography(
		await page.evaluate(readTypography, { surface: "grafana" }),
		label,
	);
}
