import { matchLocalPattern } from "next/dist/shared/lib/match-local-pattern";
import { matchRemotePattern } from "next/dist/shared/lib/match-remote-pattern";
import { describe, expect, it } from "vitest";
import {
	assertSupportedImagePatterns,
	UnsupportedImagePatternError,
} from "../../config/image-pattern-policy";

describe("Next image pattern policy", () => {
	it("accepts the current default image configuration and empty lists", () => {
		for (const config of [
			{},
			{ images: {} },
			{ images: { remotePatterns: [] } },
			{ images: { localPatterns: [], remotePatterns: [] } },
		]) {
			expect(() => assertSupportedImagePatterns(config)).not.toThrow();
		}
	});

	it("rejects unconstrained remote patterns with an actionable typed error", () => {
		const check = () =>
			assertSupportedImagePatterns({
				images: { remotePatterns: [{ hostname: "images.example.com" }] },
			});

		expect(check).toThrow(UnsupportedImagePatternError);
		expect(check).toThrow(
			expect.objectContaining({
				code: "ERR_UNSUPPORTED_NEXT_IMAGE_PATTERNS",
				message: expect.stringContaining("images.remotePatterns"),
			}),
		);
		expect(check).toThrow(/literal hostname/);
	});

	it("rejects URL-form remote patterns before Next compiles them", () => {
		expect(() =>
			assertSupportedImagePatterns({
				images: { remotePatterns: [new URL("https://images.example.com/**")] },
			}),
		).toThrow(UnsupportedImagePatternError);
	});

	const remote = {
		protocol: "https" as const,
		hostname: "images.example.com",
		port: "",
		pathname: "/assets/**",
		search: "",
	};

	it("allows a literal image and scoped directory with Next’s actual matcher", () => {
		const local = { pathname: "/logos/icon.png" };
		expect(() =>
			assertSupportedImagePatterns({
				images: {
					localPatterns: [local, { pathname: "/assets/**" }],
					remotePatterns: [remote],
				},
			}),
		).not.toThrow();
		expect(
			matchLocalPattern(local, new URL("https://example.org/logos/icon.png")),
		).toBe(true);
		expect(
			matchLocalPattern(local, new URL("https://example.org/logos/iconXpng")),
		).toBe(false);
		expect(
			matchRemotePattern(
				remote,
				new URL("https://images.example.com/assets/sub/name.png"),
			),
		).toBe(true);
		expect(
			matchRemotePattern(
				remote,
				new URL("https://images.example.com/other/name.png"),
			),
		).toBe(false);
		expect(
			matchRemotePattern(
				remote,
				new URL("https://images.example.com/assets/foo.png?x=1"),
			),
		).toBe(false);
	});

	it.each([
		"/**",
		"/assets/*/logo",
		"/assets/../secret",
		"/assets//file",
		"/assets/{a,b}",
		"/icons/?",
		"/logo[0]",
	])("disallows custom path grammar %s", (pathname) => {
		expect(() =>
			assertSupportedImagePatterns({
				images: { localPatterns: [{ pathname }] },
			}),
		).toThrow(/images.localPatterns/);
		expect(() =>
			assertSupportedImagePatterns({
				images: { remotePatterns: [{ ...remote, pathname }] },
			}),
		).toThrow(/images.remotePatterns/);
	});

	it.each([
		{ protocol: "http" as const },
		{ hostname: "*.example.com" },
		{ hostname: "images..com" },
		{ port: "8080" },
		{ search: undefined },
	])("rejects unscoped hosts, protocols and query strings", (override) => {
		expect(() =>
			assertSupportedImagePatterns({
				images: { remotePatterns: [{ ...remote, ...override }] },
			}),
		).toThrow(UnsupportedImagePatternError);
	});

	it("rejects repeated extglobs without compiling or testing the pattern", () => {
		expect(() =>
			assertSupportedImagePatterns({
				images: { localPatterns: [{ pathname: "/+(*a)" }] },
			}),
		).toThrow(UnsupportedImagePatternError);
	});

	it("does not let unoptimized mode bypass the configuration boundary", () => {
		expect(() =>
			assertSupportedImagePatterns({
				images: {
					unoptimized: true,
					remotePatterns: [{ hostname: "images.example.com" }],
				},
			}),
		).toThrow(UnsupportedImagePatternError);
	});
});
