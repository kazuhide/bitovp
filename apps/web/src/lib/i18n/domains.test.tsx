import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { render, screen } from "@testing-library/react";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { LOCALES, type MessageKey, messagesFor } from ".";
import { LocaleProvider, useNamespace, useT } from "./context";
import { type Domain, domainMessages } from "./domains";

const domains = [
	"live",
	"library",
	"qc",
	"vod",
	"presets",
	"settings",
	"storage",
] as const satisfies Domain[];

describe("server locale payloads", () => {
	it.each(
		LOCALES,
	)("sends only shared text and the requested %s domain", (locale) => {
		const catalogue = messagesFor(locale);
		const shared = domainMessages(locale, "shared");
		expect(shared.nav).toBe(catalogue.nav);
		expect(JSON.stringify(shared).length).toBeLessThan(
			JSON.stringify(catalogue).length / 2,
		);
		const combined = { ...shared };
		for (const domain of domains) {
			const extra = domainMessages(locale, domain);
			expect(Object.keys(extra).length).toBeGreaterThan(0);
			for (const name of Object.keys(extra))
				expect(Object.hasOwn(shared, name)).toBe(false);
			Object.assign(combined, extra);
		}
		expect(combined).toEqual(catalogue);
		expect(domainMessages(locale, "live").moqPlayback).toBe(
			catalogue.moqPlayback,
		);
		expect(domainMessages(locale, "settings").moqPlayback).toBeUndefined();
		expect(domainMessages(locale, "live").vmafSetup).toBeUndefined();
	});

	it("retains the shell and changes only the domain during navigation", () => {
		function Probe({ name }: { name: MessageKey }) {
			const { t } = useT();
			return (
				<span>
					{t("nav.settings")} · {t(name)} ·{" "}
					{useNamespace("fileQc").compare.toggle}
				</span>
			);
		}
		function Page({ domain, name }: { domain: Domain; name: MessageKey }) {
			return (
				<LocaleProvider locale="ja" messages={domainMessages("ja", "shared")}>
					<LocaleProvider locale="ja" messages={domainMessages("ja", domain)}>
						<Probe name={name} />
					</LocaleProvider>
				</LocaleProvider>
			);
		}
		const ja = messagesFor("ja");
		const view = render(<Page domain="live" name="moqPlayback.title" />);
		expect(
			screen.getByText(
				`設定 · ${ja.moqPlayback.title} · ${ja.fileQc.compare.toggle}`,
			),
		).toBeInTheDocument();
		view.rerender(<Page domain="settings" name="vmafSetup.step1" />);
		expect(
			screen.getByText(
				`設定 · ${ja.vmafSetup.step1} · ${ja.fileQc.compare.toggle}`,
			),
		).toBeInTheDocument();
	});
});

// A page can use a shared helper or a dynamically imported panel from
// another feature. Check reachable translation literals, not just files
// under its directory. Computed keys still need component tests.
const root = join(import.meta.dirname, "../..");
const sources = new Set(
	readdirSync(root, { recursive: true, encoding: "utf8" }).filter(
		(file) => /\.tsx?$/.test(file) && !file.includes(".test."),
	),
);
const catalogue = messagesFor("en");
function readReferences(file: string) {
	const imports = new Set<string>();
	const names = new Set<string>();
	const tree = ts.createSourceFile(
		file,
		readFileSync(join(root, file), "utf8"),
		ts.ScriptTarget.Latest,
	);
	function visit(node: ts.Node) {
		let spec: ts.Expression | undefined;
		if (
			(ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) ||
			(ts.isExportDeclaration(node) && !node.isTypeOnly)
		)
			spec = node.moduleSpecifier;
		if (
			ts.isCallExpression(node) &&
			node.expression.kind === ts.SyntaxKind.ImportKeyword
		)
			spec = node.arguments[0];
		if (spec && ts.isStringLiteral(spec) && /^(?:\.|@\/)/.test(spec.text)) {
			const base = spec.text.startsWith("@/")
				? spec.text.slice(2)
				: join(dirname(file), spec.text);
			for (const suffix of [".tsx", ".ts", "/index.ts", "/index.tsx"]) {
				if (sources.has(base + suffix)) {
					imports.add(base + suffix);
					break;
				}
			}
		}
		if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node)) {
			const [namespace, leaf] = node.text.split(".");
			if (
				namespace &&
				leaf !== undefined &&
				Object.hasOwn(catalogue, namespace) &&
				(!leaf ||
					Object.hasOwn(catalogue[namespace as keyof typeof catalogue], leaf))
			)
				names.add(namespace);
		}
		if (
			ts.isCallExpression(node) &&
			ts.isIdentifier(node.expression) &&
			node.expression.text === "useNamespace"
		) {
			const key = node.arguments[0];
			if (key && ts.isStringLiteral(key)) names.add(key.text);
		}
		ts.forEachChild(node, visit);
	}
	visit(tree);
	return { imports, names };
}

it("covers every reachable page and shell namespace through its own layout", () => {
	const refs = new Map<string, ReturnType<typeof readReferences>>();
	const missing = new Set<string>();
	for (const domain of domains) {
		const file = join(root, "app", domain, "layout.tsx");
		expect(readFileSync(file, "utf8")).toContain(
			`localizedLayout("${domain}")`,
		);
	}
	for (const entry of sources) {
		if (
			!/^app\/(?!api\/)(?:.*\/)?(?:page|layout|error|loading|not-found)\.tsx$/.test(
				entry,
			)
		)
			continue;
		const domain = domains.find((name) => entry.startsWith(`app/${name}/`));
		const messages = {
			...domainMessages("en", "shared"),
			...(domain && domainMessages("en", domain)),
		};
		const pending = new Set([entry]);
		for (const file of pending) {
			const ref = refs.get(file) ?? readReferences(file);
			refs.set(file, ref);
			for (const name of ref.names)
				if (!Object.hasOwn(messages, name))
					missing.add(`${entry} → ${file} → ${name}`);
			for (const dependency of ref.imports) pending.add(dependency);
		}
	}
	expect([...missing]).toEqual([]);
});
