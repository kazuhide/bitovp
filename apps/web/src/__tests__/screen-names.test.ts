import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const MESSAGES = join(__dirname, "../lib/i18n/messages");

function read(file: string): string {
	return readFileSync(join(MESSAGES, file), "utf8");
}

function value(text: string, section: string, key: string): string {
	const start = text.indexOf(`\n\t${section}: {`);
	if (start === -1) throw new Error(`no ${section} section`);
	const end = text.indexOf("\n\t},", start);
	const body = text.slice(start, end);
	const match = new RegExp(`\\n\\t\\t${key}: "([^"]*)"`).exec(body);
	if (!match) throw new Error(`no ${section}.${key}`);
	return match[1] ?? "";
}

function trackedText(paths: RegExp): { rel: string; text: string }[] {
	const root = join(__dirname, "../../../..");
	return execFileSync("git", ["ls-files", "-z"], {
		cwd: root,
		encoding: "utf8",
	})
		.split("\0")
		.filter((rel) => paths.test(rel) && !rel.endsWith("screen-names.test.ts"))
		.map((rel) => ({ rel, text: readFileSync(join(root, rel), "utf8") }));
}

describe("the credentials screen has one name", () => {
	it.each([
		"en.ts",
		"ja.ts",
	])("%s: the tab title matches the heading", (file) => {
		const text = read(file);

		expect(value(text, "pageTitles", "storageCredentials")).toBe(
			value(text, "settings", "storageCredentials"),
		);
	});

	const STALE_POINTERS = [
		"Settings → Storage credentials",
		"設定 → ストレージ資格情報",
	];

	it("no tracked file routes anybody to the old name", () => {
		const files = trackedText(/\.(?:ts|tsx|md)$/);
		expect(
			files.length,
			"the walk found nothing — it is broken",
		).toBeGreaterThan(100);
		const offenders: string[] = [];
		for (const { rel, text } of files) {
			text.split("\n").forEach((raw, i) => {
				const line = raw.trim();

				if (line.startsWith("//") || line.startsWith("*")) return;
				for (const stale of STALE_POINTERS) {
					if (line.includes(stale)) offenders.push(`${rel}:${i + 1} ${line}`);
				}
			});
		}
		expect(offenders, "point these at the screen's actual name").toEqual([]);
	});

	it("the heading itself is not the old name — otherwise both halves agree, wrongly", () => {
		expect(value(read("en.ts"), "settings", "storageCredentials")).toBe(
			"Credentials",
		);
		expect(value(read("ja.ts"), "settings", "storageCredentials")).toBe(
			"認証情報",
		);
	});
});

it("uses lowercase bitovp for the project name", () => {
	const formerName = /\b(?:Bit(?:OVP|Ovp|ovp)|Bitmovin OVP)\b/;
	// Preserve compatibility names, protocol headers, provider identities and Lean namespaces.
	const headers = /\bX-Bit(?:OVP|Ovp|ovp)-[\w-]+/g;
	const stableText = new Map<string, RegExp>([
		[
			"apps/worker/src/webhooks/per-encoding-heartbeat.ts",
			/Bitmovin OVP \$\{config\.registrationId\}/g,
		],
		[
			"apps/worker/src/webhooks/per-encoding-heartbeat.test.ts",
			/Bitmovin OVP \$\{config\.registrationId\}/g,
		],
		["apps/worker/src/webhooks/provider.test.ts", /"Bitmovin OVP reg"/g],
		[
			"apps/web/src/lib/server/native-codec-provider.ts",
			/BitOVP \$\{reference\}/g,
		],
		[
			"apps/web/src/app/api/encoding-native/codecs/route.integration.test.ts",
			/BitOVP \[0-9a-f\]\{24\}/g,
		],
		[
			"packages/core/src/content-library/editing-namespace.test.ts",
			/"exports\/BitOVP-Editing\/video\.mp4"/g,
		],
		["apps/site/src/shims/navigation.test.ts", /\/Bitovp\|BitOVP\//g],
		["scripts/site-smoke.mjs", /bodyText\.includes\("Bitovp"\)/g],
		// The caption alignment model manifest pins the script's SHA-256.
		[
			"apps/worker/scripts/caption-forced-align.py",
			/belongs to BitOVP UI jobs\./g,
		],
		["packages/core/src/settings/branding.ts", /name === "Bitmovin OVP"/g],
		[
			"packages/core/src/settings/branding.test.ts",
			/displayName: "Bitmovin OVP", iconDataUrl: PNG/g,
		],
	]);
	const offenders: string[] = [];
	const files = trackedText(
		/\.(?:css|html|inc|js|json|lean|md|mdx|mjs|py|sh|sql|svg|ts|tsx|yaml|yml)$/,
	);
	for (const { rel, text } of files) {
		// Applied migrations and captured provider evidence preserve their bytes.
		if (
			rel.startsWith("packages/db/prisma/migrations/") ||
			(rel.startsWith("docs/research/") && rel.endsWith(".json")) ||
			!formerName.test(text)
		)
			continue;
		text.split("\n").forEach((line, index) => {
			const compatible = stableText.get(rel);
			let prose = line.replace(headers, "");
			if (compatible) prose = prose.replace(compatible, "");
			if (rel.endsWith(".lean"))
				prose = prose.replace(/\bBitOVP\.(?=[A-Z])/g, "");
			if (formerName.test(prose)) offenders.push(`${rel}:${index + 1}`);
		});
	}
	expect(offenders, "use bitovp in UI text, source and documentation").toEqual(
		[],
	);
});
