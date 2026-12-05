import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { predictWizardToolbarRows } from "../../../tests/browser/wizard-toolbar-policy.ts";

test("wizard toolbar wraps entire action groups at the available width", () => {
	const group = { heading: 125, primary: 292 };
	const beside = (form, secondary) =>
		predictWizardToolbarRows({ form, ...group, secondary });

	assert.deepEqual(beside(291, undefined), {
		actionsInline: true,
		headingInline: false,
	});
	assert.deepEqual(beside(429, undefined), {
		actionsInline: true,
		headingInline: true,
	});
	assert.deepEqual(beside(389 - 1 / 64, 89), {
		actionsInline: false,
		headingInline: false,
	});
	assert.deepEqual(beside(389, 89), {
		actionsInline: true,
		headingInline: false,
	});
	assert.deepEqual(beside(526 - 1 / 64, 89), {
		actionsInline: true,
		headingInline: false,
	});
	assert.deepEqual(beside(526, 89), {
		actionsInline: true,
		headingInline: true,
	});
});

test("wizard toolbar accounts for enlarged font gaps before keeping groups together", () => {
	const group = {
		heading: 125,
		primary: 292,
		secondary: 89,
		headingGap: 18,
		actionGap: 12,
	};
	const beside = (form) => predictWizardToolbarRows({ form, ...group });

	assert.deepEqual(beside(393 - 1 / 64), {
		actionsInline: false,
		headingInline: false,
	});
	assert.deepEqual(beside(393), {
		actionsInline: true,
		headingInline: false,
	});
	assert.deepEqual(beside(536 - 1 / 64), {
		actionsInline: true,
		headingInline: false,
	});
	assert.deepEqual(beside(536), {
		actionsInline: true,
		headingInline: true,
	});
});

const ticksPerPixel = 64;
const px = (width) => width * ticksPerPixel;
const near = (width) => [width - 1, width, width + 1];

function cases(headingGap, actionGap) {
	const widths = [];
	for (const heading of [0, px(125) - 1, px(260) + 17]) {
		for (const primary of [px(80) + 3, px(292), px(520) + 7]) {
			for (const secondary of [undefined, 0, px(90) + 13, px(380)]) {
				const actionWidth =
					primary + (secondary === undefined ? 0 : secondary + actionGap);
				const forms = new Set([
					...near(primary),
					...near(actionWidth),
					...near(heading + headingGap + actionWidth),
					0,
					px(288),
					px(384),
					px(668),
					px(900),
				]);
				for (const form of forms) {
					widths.push({
						form,
						heading,
						primary,
						secondary: secondary ?? null,
						headingGap,
						actionGap,
					});
				}
			}
		}
	}
	return widths;
}

test("the browser toolbar policy agrees with Lean at whole and fractional pixel boundaries", (t) => {
	const fixtures = [...cases(px(12), px(8)), ...cases(px(18), px(12))];
	const outcomes = JSON.parse(
		execFileSync(
			"lean",
			["-DwarningAsError=true", "--run", "WizardToolbarLayout.lean"],
			{
				cwd: new URL(".", import.meta.url),
				encoding: "utf8",
				input: JSON.stringify(fixtures) + "\n",
				maxBuffer: 1024 * 1024,
				timeout: 30_000,
			},
		),
	);
	assert.equal(outcomes.length, fixtures.length);
	for (const [index, width] of fixtures.entries()) {
		const input = {
			form: width.form / ticksPerPixel,
			heading: width.heading / ticksPerPixel,
			primary: width.primary / ticksPerPixel,
			secondary:
				width.secondary === null ? undefined : width.secondary / ticksPerPixel,
			headingGap: width.headingGap / ticksPerPixel,
			actionGap: width.actionGap / ticksPerPixel,
		};
		assert.deepEqual(
			predictWizardToolbarRows(input),
			outcomes[index],
			JSON.stringify(input),
		);
	}
	t.diagnostic(fixtures.length + " Lean-checked toolbar cases");
});
