import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { THEMES, type Theme } from "./theme";

const css = readFileSync(resolve(process.cwd(), "src/app/globals.css"), "utf8");
const blocks = [...css.matchAll(/(:root[^{}]*)\{([^}]+)\}/g)];

function contrast(first: string, second: string) {
	function luminance(hex: string) {
		const channels = [1, 3, 5].map((offset) => {
			const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
			return value <= 0.04045
				? value / 12.92
				: ((value + 0.055) / 1.055) ** 2.4;
		});
		return [0.2126, 0.7152, 0.0722].reduce(
			(sum, weight, index) => sum + (channels[index] ?? 0) * weight,
			0,
		);
	}
	const a = luminance(first);
	const b = luminance(second);
	return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function coloursFor(
	theme: Theme,
	systemAppearance: "light" | "dark" = "light",
) {
	const defaults = {
		"zinc-100": "#f4f4f5",
		"zinc-900": "#18181b",
		"zinc-950": "#09090b",
		"zinc-400": "#a1a1aa",
		"zinc-200": "#e4e4e7",
		"zinc-300": "#d4d4d8",
		"zinc-800": "#27272a",
		"emerald-400": "#00d492",
		"red-400": "#ff6467",
	};
	const values = Object.assign(
		{},
		defaults,
		...blocks
			.filter(
				(block) =>
					block[1]?.trim() === ":root" ||
					((theme !== "system" || systemAppearance === "light") &&
						block[1]?.includes(`data-theme="${theme}"`)),
			)
			.map((block) =>
				Object.fromEntries(
					[
						...(block[2] ?? "").matchAll(/--color-([\w-]+): (#[\da-f]{6})/g),
					].map((match) => [match[1] ?? "", match[2] ?? ""]),
				),
			),
	) as Record<string, string>;
	return (key: string) => {
		const colour = values[key];
		if (!colour) throw new Error(`Missing colour token: ${key}`);
		return colour;
	};
}

function composite(foreground: string, alpha: number, background: string) {
	return `#${[1, 3, 5]
		.map((offset) =>
			Math.round(
				Number.parseInt(foreground.slice(offset, offset + 2), 16) * alpha +
					Number.parseInt(background.slice(offset, offset + 2), 16) *
						(1 - alpha),
			)
				.toString(16)
				.padStart(2, "0"),
		)
		.join("")}`;
}

it.each(
	THEMES,
)("keeps common text and action colours readable in %s", (theme) => {
	const value = coloursFor(theme);
	for (const foreground of ["zinc-400", "zinc-500", "zinc-600"]) {
		expect(
			contrast(value(foreground), value("zinc-900")),
		).toBeGreaterThanOrEqual(4.5);
		expect(
			contrast(value(foreground), value("zinc-950")),
		).toBeGreaterThanOrEqual(4.5);
	}
	for (const action of ["emerald-500", "emerald-600"]) {
		expect(contrast("#ffffff", value(action))).toBeGreaterThanOrEqual(4.5);
	}
});

it.each([
	...THEMES.map((theme) => ({ theme, systemAppearance: "light" as const })),
	{ theme: "system" as const, systemAppearance: "dark" as const },
])("keeps scene overlay contrast in $theme ($systemAppearance system)", ({
	theme,
	systemAppearance,
}) => {
	const value = coloursFor(theme, systemAppearance);
	for (const media of ["#000000", "#ffffff"]) {
		expect(
			contrast(value("zinc-100"), composite(value("zinc-950"), 0.95, media)),
		).toBeGreaterThanOrEqual(4.5);
	}
});

it.each([
	"paper",
	"neon",
] as const)("distinguishes controls, focus, text and errors in %s", (theme) => {
	const value = coloursFor(theme);
	const oldSurface = theme === "paper" ? "zinc-950" : "zinc-900";
	const previous = contrast(value("zinc-700"), value(oldSurface));
	expect(previous).toBeCloseTo(theme === "paper" ? 2.98 : 2.94, 2);
	expect(previous).toBeLessThan(3);
	const hover = value(theme === "neon" ? "action-hover" : "emerald-500");
	expect(contrast("#ffffff", hover)).toBeGreaterThanOrEqual(4.5);
	for (const surface of ["zinc-950", "zinc-900"]) {
		for (const fill of [hover, value("emerald-600")]) {
			expect(contrast(fill, value(surface))).toBeGreaterThanOrEqual(3);
		}
	}
	for (const surface of ["zinc-950", "zinc-900", "zinc-800"]) {
		for (const edge of ["control-edge", "emerald-400", "red-400"]) {
			expect(
				contrast(value(edge), value(surface)),
				edge,
			).toBeGreaterThanOrEqual(3);
		}
		for (const text of ["zinc-200", "zinc-300", "zinc-100"]) {
			expect(
				contrast(value(text), value(surface)),
				text,
			).toBeGreaterThanOrEqual(4.5);
		}
	}
	for (const surface of ["zinc-950", "zinc-900"]) {
		for (const text of ["red-400", "emerald-400", "zinc-600"]) {
			expect(
				contrast(value(text), value(surface)),
				text,
			).toBeGreaterThanOrEqual(4.5);
		}
	}
});
