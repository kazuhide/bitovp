import { screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { LOCALE_COOKIE } from "@/lib/i18n";
import { renderWithQuery } from "@/test/render";
import WorkOrderIntakePage, { generateMetadata } from "./page";

const cookie = vi.hoisted(() => new Map<string, string>());

vi.mock("next/headers", () => ({
	cookies: async () => ({
		get: (name: string) => ({ value: cookie.get(name) }),
	}),
	headers: async () => new Headers(),
}));

vi.mock("@/lib/api", async (original) => ({
	...(await original<Record<string, unknown>>()),
	apiFetch: async (path: string) =>
		path === "/api/presets" ? [] : { configured: false },
}));

it.each([
	["en", "Import work orders", "Preview work orders", "投入前に確認"],
	["ja", "作業指示を取り込む", "投入前に確認", "Preview work orders"],
] as const)("sends only the %s intake copy and matches the VOD navigation title", async (locale, title, preview, other) => {
	cookie.set(LOCALE_COOKIE, locale);
	const page = await WorkOrderIntakePage();
	const serialized = JSON.stringify(page.props);
	expect(serialized).toContain(preview);
	expect(serialized).not.toContain(other);
	expect(await generateMetadata()).toEqual({ title });
	renderWithQuery(page, locale);
	expect(screen.getByRole("heading", { name: title })).toBeVisible();
	expect(screen.getByRole("button", { name: preview })).toBeVisible();
});
