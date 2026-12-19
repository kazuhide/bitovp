import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { UserRole } from "@bitovp/db";
import { screen } from "@testing-library/react";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { renderWithQuery } from "@/test/render";
import { canAccess, pageAccess } from "./audience";
import type { SessionDto } from "./dto";
import {
	MUTATION_CONTROLS,
	MUTATION_SOURCE_CENSUS,
	MUTATION_WRITE_FAMILIES,
	type MutationControlContract,
	type MutationControlId,
	type MutationSourceContract,
	type MutationWriteFamily,
} from "./mutation-controls";
import { evaluateRole } from "./roles";

const apiFetch = vi.fn();
vi.mock("@/lib/api", () => ({
	apiFetch: (...args: unknown[]) => apiFetch(...args),
}));

import { RoleAccess } from "./use-role-access";

const SRC_DIR = join(__dirname, "../..");

type MutationSource = keyof typeof MUTATION_SOURCE_CENSUS;
const MUTATION_SOURCE_ENTRIES = Object.entries(MUTATION_SOURCE_CENSUS) as [
	MutationSource,
	MutationSourceContract,
][];
const MUTATION_WRITE_ENTRIES = Object.entries(MUTATION_WRITE_FAMILIES) as [
	MutationSource,
	readonly MutationWriteFamily[],
][];
const MUTATION_CONTROL_ENTRIES = Object.entries(MUTATION_CONTROLS) as [
	MutationControlId,
	MutationControlContract,
][];

const FULL_PAGE_WRITE_SOURCES = {
	"app/settings/encoding-native/operations/native-operation-client.tsx": {
		writeCalls: 1,
		page: "/settings/encoding-native/operations",
	},
	"app/settings/encoding-native/codecs/native-codec-client.tsx": {
		writeCalls: 3,
		page: "/settings/encoding-native/codecs",
	},
	"app/change-password/rotate-form.tsx": {
		writeCalls: 1,
		page: "/change-password",
	},
	"app/live/new/reserved-key-picker.tsx": { writeCalls: 1, page: "/live/new" },
	// The receipt lookup is read-only on the server, but remains an OPERATOR POST.
	"app/live/new/live-wizard.tsx": { writeCalls: 2, page: "/live/new" },
	"app/settings/reset/reset-client.tsx": {
		// Reconciliation runs internally; this page only posts the selected reset.
		writeCalls: 1,
		page: "/settings/reset",
	},
	"app/settings/tokens/tokens-client.tsx": {
		writeCalls: 2,
		page: "/settings/tokens",
	},
	"app/settings/users/users-client.tsx": {
		writeCalls: 3,
		page: "/settings/users",
	},
	"app/settings/organizations/organizations.tsx": {
		writeCalls: 3,
		page: "/settings/organizations",
	},
	"app/settings/organizations/view-as.tsx": {
		writeCalls: 1,
		page: "/settings/organizations",
	},
	"app/settings/organizations/ip-policy.tsx": {
		writeCalls: 2,
		page: "/settings/access-audit",
	},
	"app/settings/vmaf/profiles-client.tsx": {
		writeCalls: 2,
		page: "/settings/vmaf",
	},
	"app/settings/vmaf/credential-panel.tsx": {
		writeCalls: 2,
		page: "/settings/vmaf",
	},
	"app/storage/inspect-dialog.tsx": { writeCalls: 1, page: "/storage" },
	"app/storage/storage-client.tsx": { writeCalls: 2, page: "/storage" },
	"app/vod/new/intake-qc.tsx": { writeCalls: 1, page: "/vod/new" },
	"app/vod/new/audio-file-editor.tsx": { writeCalls: 1, page: "/vod/new" },
	"app/vod/new/plan-presets-panel.tsx": {
		writeCalls: 1,
		page: "/vod/new",
	},
	"app/vod/new/wizard.tsx": { writeCalls: 2, page: "/vod/new" },
} as const;

const PUBLIC_WRITE_SOURCES = {
	"app/login/login-form.tsx": 1,
	"app/setup/setup-form.tsx": 1,
} as const;

/** Authentication lifecycle writes live outside the users-mode role gate. */
const UNIVERSAL_AUTH_WRITE_SOURCES = {
	"components/session-menu.tsx": 1,
	"components/organization-menu.tsx": 2,
} as const;

function productionTsxFiles(dir: string): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(dir)) {
		const path = join(dir, entry);
		if (statSync(path).isDirectory()) {
			files.push(...productionTsxFiles(path));
		} else if (entry.endsWith(".tsx") && !entry.endsWith(".test.tsx")) {
			files.push(path);
		}
	}
	return files;
}

type ApiCall = {
	readonly endpoint: string;
	readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
	readonly node: ts.CallExpression;
};

type ParsedSource = {
	readonly file: ts.SourceFile;
	readonly declarations: ReadonlyMap<string, readonly ts.VariableDeclaration[]>;
};

// These inspectors only read ASTs. Keep one version per source in this test
// module, and compare the full text so same-name adversarial fixtures stay fresh.
const parsedSources = new Map<string, ParsedSource>();

function parseSourceText(source: string, text: string): ParsedSource {
	const cached = parsedSources.get(source);
	if (cached?.file.text === text) return cached;
	const file = ts.createSourceFile(
		source,
		text,
		ts.ScriptTarget.Latest,
		true,
		ts.ScriptKind.TSX,
	);
	const declarations = new Map<string, ts.VariableDeclaration[]>();
	const visit = (node: ts.Node) => {
		if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
			const rows = declarations.get(node.name.text) ?? [];
			rows.push(node);
			declarations.set(node.name.text, rows);
		}
		ts.forEachChild(node, visit);
	};
	visit(file);
	const parsed = { file, declarations };
	parsedSources.set(source, parsed);
	return parsed;
}

function parseSource(source: string): ParsedSource {
	return parseSourceText(source, readFileSync(join(SRC_DIR, source), "utf8"));
}

function lexicalScopes(node: ts.Node): ts.Node[] {
	const scopes: ts.Node[] = [];
	for (let cursor: ts.Node | undefined = node; cursor; cursor = cursor.parent) {
		if (
			ts.isSourceFile(cursor) ||
			ts.isBlock(cursor) ||
			ts.isFunctionLike(cursor)
		) {
			scopes.push(cursor);
		}
	}
	return scopes;
}

function declarationScope(node: ts.Node): ts.Node | undefined {
	for (let cursor = node.parent; cursor; cursor = cursor.parent) {
		if (
			ts.isSourceFile(cursor) ||
			ts.isBlock(cursor) ||
			ts.isFunctionLike(cursor)
		) {
			return cursor;
		}
	}
	return undefined;
}

function resolveIdentifier(
	identifier: ts.Identifier,
	parsed: ParsedSource,
	seen: ReadonlySet<ts.VariableDeclaration>,
): string | null {
	const scopes = lexicalScopes(identifier);
	const candidates = (parsed.declarations.get(identifier.text) ?? [])
		.filter(
			(declaration) =>
				declaration.initializer &&
				declaration.getStart(parsed.file) < identifier.getStart(parsed.file) &&
				scopes.includes(declarationScope(declaration) as ts.Node),
		)
		.sort((left, right) => {
			const leftScope = scopes.indexOf(declarationScope(left) as ts.Node);
			const rightScope = scopes.indexOf(declarationScope(right) as ts.Node);
			return (
				leftScope - rightScope ||
				right.getStart(parsed.file) - left.getStart(parsed.file)
			);
		});
	const declaration = candidates[0];
	if (!declaration?.initializer || seen.has(declaration)) {
		return null;
	}
	return resolveEndpointExpression(
		declaration.initializer,
		parsed,
		new Set([...seen, declaration]),
	);
}

function resolveEndpointExpression(
	expression: ts.Expression,
	parsed: ParsedSource,
	seen: ReadonlySet<ts.VariableDeclaration> = new Set(),
): string | null {
	if (
		ts.isStringLiteral(expression) ||
		ts.isNoSubstitutionTemplateLiteral(expression)
	) {
		return expression.text;
	}
	if (ts.isIdentifier(expression)) {
		return resolveIdentifier(expression, parsed, seen);
	}
	if (ts.isTemplateExpression(expression)) {
		let result = expression.head.text;
		for (const span of expression.templateSpans) {
			const resolved = resolveEndpointExpression(span.expression, parsed, seen);
			result += resolved?.startsWith("/api/") ? resolved : "x";
			result += span.literal.text;
		}
		return result;
	}
	return null;
}

function descendants(node: ts.Node): ts.Node[] {
	const rows: ts.Node[] = [];
	const visit = (child: ts.Node) => {
		rows.push(child);
		ts.forEachChild(child, visit);
	};
	visit(node);
	return rows;
}

/** Only the strict receipt body has read-only semantics. In particular, a
 * plan or a spread must never turn this into another creation transport. */
function isLiveReceiptLookup(call: ts.CallExpression, file: ts.SourceFile) {
	// A corrected relay can require two different digest checks. Their
	// shared inspector must re-authorize every HTTP request, not just the
	// outer recovery attempt. No arbitrary nested callback gets this role.
	const sender = ts.findAncestor(call, ts.isFunctionLike);
	if (
		!sender ||
		!(ts.isMethodDeclaration(sender) || ts.isArrowFunction(sender))
	)
		return false;
	const nested = ts.isArrowFunction(sender);
	if (
		nested &&
		(!ts.isVariableDeclaration(sender.parent) ||
			sender.parent.name.getText(file) !== "inspect" ||
			sender.parameters.length !== 1 ||
			sender.parameters[0]?.name.getText(file) !== "digest")
	)
		return false;
	const owner = nested
		? ts.findAncestor(sender.parent, ts.isFunctionLike)
		: sender;
	if (!sender.body || !ts.isBlock(sender.body)) return false;
	const { statements } = sender.body;
	const position = statements.findIndex(
		(statement) => statement.pos <= call.pos && statement.end >= call.end,
	);
	const guard = statements[position - 1];
	if (
		!guard ||
		!ts.isExpressionStatement(guard) ||
		guard.expression.getText(file) !== "beforeSend?.()"
	)
		return false;
	const options = call.arguments[1];
	if (
		!owner ||
		!ts.isMethodDeclaration(owner) ||
		owner.name.getText(file) !== "recoverReservedLive" ||
		!options ||
		!ts.isObjectLiteralExpression(options) ||
		options.properties.length !== 3
	)
		return false;
	const [method, headers, body] = options.properties;
	if (
		!method ||
		!ts.isPropertyAssignment(method) ||
		method.name.getText(file) !== "method" ||
		!ts.isStringLiteral(method.initializer) ||
		method.initializer.text !== "POST" ||
		!headers ||
		!ts.isPropertyAssignment(headers) ||
		headers.name.getText(file) !== "headers" ||
		!ts.isObjectLiteralExpression(headers.initializer) ||
		!body ||
		!ts.isPropertyAssignment(body) ||
		body.name.getText(file) !== "body" ||
		!ts.isCallExpression(body.initializer) ||
		body.initializer.expression.getText(file) !== "JSON.stringify" ||
		body.initializer.arguments.length !== 1
	)
		return false;
	const [forwarded, key] = headers.initializer.properties;
	const payload = body.initializer.arguments[0];
	if (!payload || !ts.isObjectLiteralExpression(payload)) return false;
	const [mode, digest] = payload.properties;
	return (
		headers.initializer.properties.length === 2 &&
		forwarded &&
		ts.isSpreadAssignment(forwarded) &&
		forwarded.expression.getText(file) === "headers" &&
		key &&
		ts.isPropertyAssignment(key) &&
		ts.isStringLiteral(key.name) &&
		key.name.text === "Idempotency-Key" &&
		key.initializer.getText(file) ===
			(nested ? "previous.requestKey" : "receipt.requestKey") &&
		payload.properties.length === 2 &&
		mode &&
		ts.isPropertyAssignment(mode) &&
		mode.name.getText(file) === "mode" &&
		ts.isStringLiteral(mode.initializer) &&
		mode.initializer.text === "inspectLiveCreation" &&
		digest &&
		(nested
			? ts.isPropertyAssignment(digest) &&
				digest.name.getText(file) === "requestDigest" &&
				digest.initializer.getText(file) === "digest"
			: ts.isShorthandPropertyAssignment(digest) &&
				digest.name.text === "requestDigest")
	);
}

/** Read the shared transport, rather than granting a hook-name exemption. */
function creationTransportEndpoints(
	client = parseSource("lib/creation-submission.ts"),
	hook = parseSource("lib/creation-submission-hook.ts"),
) {
	const nodes = descendants(client.file);
	const calls = nodes.filter(ts.isCallExpression);
	const sends = calls.filter(
		(call) =>
			ts.isIdentifier(call.expression) && call.expression.text === "send",
	);
	const endpoint = client.declarations.get("endpoint")?.[0];
	const conditional = endpoint?.initializer;
	const create = sends.find((call) => {
		const owner = ts.findAncestor(call, ts.isFunctionLike);
		return (
			owner &&
			ts.isFunctionDeclaration(owner) &&
			owner.name?.text === "sendRequest"
		);
	});
	const options = create?.arguments[1];
	const method =
		options && ts.isObjectLiteralExpression(options)
			? options.properties.find(
					(property) =>
						ts.isPropertyAssignment(property) &&
						property.name.getText(client.file) === "method",
				)
			: undefined;
	const verb =
		method && ts.isPropertyAssignment(method) ? method.initializer : undefined;
	const replayOrCreate =
		verb &&
		ts.isConditionalExpression(verb) &&
		ts.isIdentifier(verb.condition) &&
		verb.condition.text === "replayOnly" &&
		ts.isStringLiteral(verb.whenTrue) &&
		verb.whenTrue.text === "GET" &&
		ts.isStringLiteral(verb.whenFalse) &&
		verb.whenFalse.text === "POST";
	const defaultSend = nodes.find(
		(node) =>
			ts.isBindingElement(node) &&
			ts.isIdentifier(node.name) &&
			node.name.text === "send" &&
			node.initializer &&
			ts.isIdentifier(node.initializer) &&
			node.initializer.text === "apiFetch",
	);
	if (
		!defaultSend ||
		sends.length !== 2 ||
		!replayOrCreate ||
		!sends.some((call) => isLiveReceiptLookup(call, client.file)) ||
		sends.some(
			(call) =>
				call.arguments.length !== 2 ||
				call.arguments[0]?.getText(client.file) !== "endpoint",
		) ||
		!conditional ||
		!ts.isConditionalExpression(conditional)
	) {
		throw new Error(
			"Creation transport must expose one classified POST/GET and one strict live read-only receipt lookup through its apiFetch-backed send",
		);
	}
	if (
		[...calls, ...descendants(hook.file).filter(ts.isCallExpression)].some(
			(call) =>
				ts.isIdentifier(call.expression) &&
				["apiFetch", "fetch"].includes(call.expression.text),
		)
	) {
		throw new Error(
			"Creation transport contains an unclassified direct HTTP call",
		);
	}
	const condition = conditional.condition;
	if (
		!ts.isBinaryExpression(condition) ||
		condition.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken ||
		!ts.isElementAccessExpression(condition.left) ||
		condition.left.expression.getText(client.file) !== "scope" ||
		condition.left.argumentExpression?.getText(client.file) !== "2" ||
		!ts.isStringLiteral(condition.right) ||
		condition.right.text !== "live" ||
		!ts.isStringLiteral(conditional.whenTrue) ||
		!ts.isStringLiteral(conditional.whenFalse)
	) {
		throw new Error(
			"Creation transport endpoint must resolve from its exact kind slot",
		);
	}
	const hookCalls = descendants(hook.file).filter(ts.isCallExpression);
	for (const method of ["submit", "recoverReservedLive"]) {
		const forwards = hookCalls.filter(
			(call) =>
				ts.isPropertyAccessExpression(call.expression) &&
				call.expression.name.text === method &&
				ts.isCallExpression(call.expression.expression) &&
				call.expression.expression.expression.getText(hook.file) ===
					"createSubmissionClient",
		);
		const forward = forwards[0]?.expression;
		const factory =
			forward &&
			ts.isPropertyAccessExpression(forward) &&
			ts.isCallExpression(forward.expression)
				? forward.expression
				: undefined;
		const scope = factory?.arguments[0];
		const opts = factory?.arguments[1];
		const owner = factory && ts.findAncestor(factory, ts.isFunctionLike);
		if (
			forwards.length !== 1 ||
			!owner ||
			!ts.isMethodDeclaration(owner) ||
			owner.name.getText(hook.file) !== method ||
			!scope ||
			!ts.isArrayLiteralExpression(scope) ||
			scope.elements.length !== 3 ||
			scope.elements[0]?.getText(hook.file) !== "...identity" ||
			scope.elements[1]?.getText(hook.file) !== "kind" ||
			scope.elements[2]?.getText(hook.file) !== "context" ||
			!opts ||
			!ts.isObjectLiteralExpression(opts) ||
			opts.properties.length !== 3 ||
			opts.properties[0]?.getText(hook.file) !== "storage: sessionStorage" ||
			opts.properties[1]?.getText(hook.file) !== "headers" ||
			opts.properties[2]?.getText(hook.file) !== "beforeSend"
		) {
			throw new Error(
				`Creation hook must forward the authorized scope to the classified ${method} transport`,
			);
		}
	}
	return { live: conditional.whenTrue.text, vod: conditional.whenFalse.text };
}

let sharedCreationEndpoints:
	| ReturnType<typeof creationTransportEndpoints>
	| undefined;

function productionTsFiles(dir: string): string[] {
	return readdirSync(dir).flatMap((entry) => {
		const path = join(dir, entry);
		if (statSync(path).isDirectory()) return productionTsFiles(path);
		return /\.tsx?$/.test(entry) && !/\.(?:test|spec)\.tsx?$/.test(entry)
			? [path]
			: [];
	});
}

function moduleSpecifierText(
	expression: ts.Expression,
	parsed: ParsedSource,
	seen = new Set<ts.VariableDeclaration>(),
): string | null {
	if (
		ts.isStringLiteral(expression) ||
		ts.isNoSubstitutionTemplateLiteral(expression)
	)
		return expression.text;
	if (
		ts.isParenthesizedExpression(expression) ||
		ts.isAsExpression(expression) ||
		ts.isSatisfiesExpression(expression)
	)
		return moduleSpecifierText(expression.expression, parsed, seen);
	if (ts.isIdentifier(expression)) {
		const declaration = resolveLexicalDeclaration(expression, parsed, {
			allowLaterConstants: true,
		});
		if (!declaration?.initializer || seen.has(declaration)) return null;
		return moduleSpecifierText(
			declaration.initializer,
			parsed,
			new Set([...seen, declaration]),
		);
	}
	if (ts.isTemplateExpression(expression)) {
		let text = expression.head.text;
		for (const span of expression.templateSpans) {
			const value = moduleSpecifierText(span.expression, parsed, seen);
			if (value === null) return null;
			text += value + span.literal.text;
		}
		return text;
	}
	if (
		ts.isBinaryExpression(expression) &&
		expression.operatorToken.kind === ts.SyntaxKind.PlusToken
	) {
		const left = moduleSpecifierText(expression.left, parsed, seen),
			right = moduleSpecifierText(expression.right, parsed, seen);
		return left === null || right === null ? null : left + right;
	}
	return null;
}

/** All production TypeScript edges are checked, so a new proxy cannot hide the factory. */
function creationFactoryOwnershipViolations(
	source: string,
	parsed: ParsedSource,
): string[] {
	if (/\.(?:test|spec)\.tsx?$/.test(source)) return [];
	const owner = source === "lib/creation-submission-hook.ts";
	const factoryModule = resolve(SRC_DIR, "lib/creation-submission");
	const isFactoryModule = (expression: ts.Expression) => {
		const specifier = moduleSpecifierText(expression, parsed);
		const target = specifier?.startsWith("@/")
			? resolve(SRC_DIR, specifier.slice(2))
			: specifier?.startsWith(".")
				? resolve(dirname(join(SRC_DIR, source)), specifier)
				: null;
		return target?.replace(/\.[cm]?[jt]sx?$/, "") === factoryModule;
	};
	const hits: string[] = [];
	const reject = (node: ts.Node) =>
		hits.push(
			`${source}:${parsed.file.getLineAndCharacterOfPosition(node.getStart(parsed.file)).line + 1} factory access must remain inside the identity hook`,
		);
	for (const node of descendants(parsed.file)) {
		if (ts.isImportDeclaration(node) && isFactoryModule(node.moduleSpecifier)) {
			const clause = node.importClause;
			if (!clause || clause.isTypeOnly) continue;
			const bindings = clause.namedBindings;
			const factoryAccess =
				clause.name ||
				(bindings &&
					(ts.isNamespaceImport(bindings) ||
						bindings.elements.some(
							(entry) =>
								!entry.isTypeOnly &&
								(entry.propertyName?.text ?? entry.name.text) ===
									"createSubmissionClient",
						)));
			if (
				factoryAccess &&
				(!owner || !bindings || !ts.isNamedImports(bindings) || clause.name)
			)
				reject(node);
		} else if (
			ts.isExportDeclaration(node) &&
			node.moduleSpecifier &&
			isFactoryModule(node.moduleSpecifier) &&
			!node.isTypeOnly
		) {
			if (
				!node.exportClause ||
				ts.isNamespaceExport(node.exportClause) ||
				node.exportClause.elements.some(
					(entry) =>
						!entry.isTypeOnly &&
						(entry.propertyName?.text ?? entry.name.text) ===
							"createSubmissionClient",
				)
			)
				reject(node);
		} else if (
			ts.isImportEqualsDeclaration(node) &&
			ts.isExternalModuleReference(node.moduleReference) &&
			node.moduleReference.expression &&
			isFactoryModule(node.moduleReference.expression)
		) {
			reject(node);
		} else if (
			ts.isCallExpression(node) &&
			(node.expression.kind === ts.SyntaxKind.ImportKeyword ||
				(ts.isIdentifier(node.expression) &&
					node.expression.text === "require")) &&
			node.arguments[0] &&
			isFactoryModule(node.arguments[0])
		) {
			reject(node);
		}
	}
	const factory = source === "lib/creation-submission.ts";
	if (owner || factory) {
		for (const statement of parsed.file.statements) {
			// Pin both trusted modules' value exports so a new alias cannot escape
			// the import boundary. Type exports carry no runtime factory handle.
			const typeOnlyExport =
				ts.isExportDeclaration(statement) &&
				(statement.isTypeOnly ||
					(statement.exportClause &&
						ts.isNamedExports(statement.exportClause) &&
						statement.exportClause.elements.every(
							(entry) => entry.isTypeOnly,
						)));
			const allowedValue = owner
				? ts.isFunctionDeclaration(statement) &&
					statement.name?.text === "useCreationSubmission"
				: (ts.isFunctionDeclaration(statement) &&
						statement.name?.text === "createSubmissionClient") ||
					(ts.isClassDeclaration(statement) &&
						statement.name?.text === "CreationSubmissionError");
			if (
				ts.isExportAssignment(statement) ||
				(ts.isExportDeclaration(statement) && !typeOnlyExport)
			) {
				reject(statement);
			} else if (
				ts.canHaveModifiers(statement) &&
				ts
					.getModifiers(statement)
					?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) &&
				(!allowedValue ||
					ts
						.getModifiers(statement)
						?.some(
							(modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword,
						)) &&
				!ts.isTypeAliasDeclaration(statement) &&
				!ts.isInterfaceDeclaration(statement)
			) {
				reject(statement);
			}
		}
	}
	return hits;
}

function isCreationHook(
	initializer: ts.CallExpression,
	parsed: ParsedSource,
): boolean {
	if (!ts.isIdentifier(initializer.expression)) return false;
	const local = initializer.expression.text;
	return parsed.file.statements.some(
		(statement) =>
			ts.isImportDeclaration(statement) &&
			ts.isStringLiteral(statement.moduleSpecifier) &&
			statement.moduleSpecifier.text === "@/lib/creation-submission-hook" &&
			statement.importClause?.namedBindings &&
			ts.isNamedImports(statement.importClause.namedBindings) &&
			statement.importClause.namedBindings.elements.some(
				(entry) =>
					entry.name.text === local &&
					(entry.propertyName?.text ?? entry.name.text) ===
						"useCreationSubmission",
			),
	);
}

function creationEndpoint(
	receiver: ts.Identifier,
	parsed: ParsedSource,
	seen = new Set<ts.VariableDeclaration>(),
): string | null {
	const declaration = resolveLexicalDeclaration(receiver, parsed);
	if (!declaration?.initializer || seen.has(declaration)) return null;
	seen.add(declaration);
	const initializer = declaration.initializer;
	if (ts.isIdentifier(initializer))
		return creationEndpoint(initializer, parsed, seen);
	if (!ts.isCallExpression(initializer) || !isCreationHook(initializer, parsed))
		return null;
	const kind = initializer.arguments[0]
		? resolveEndpointExpression(initializer.arguments[0], parsed)
		: null;
	if (kind !== "vod" && kind !== "live")
		throw new Error("Unresolved creation kind in mutation census");
	sharedCreationEndpoints ??= creationTransportEndpoints();
	return sharedCreationEndpoints[kind];
}

function apiCallsFromParsed(parsed: ParsedSource): ApiCall[] {
	const calls: ApiCall[] = [];
	const visit = (node: ts.Node) => {
		if (
			ts.isCallExpression(node) &&
			ts.isPropertyAccessExpression(node.expression) &&
			["submit", "recoverReservedLive"].includes(node.expression.name.text) &&
			ts.isIdentifier(node.expression.expression)
		) {
			const endpoint = creationEndpoint(node.expression.expression, parsed);
			if (endpoint) calls.push({ endpoint, method: "POST", node });
		}
		if (
			ts.isCallExpression(node) &&
			ts.isIdentifier(node.expression) &&
			(node.expression.text === "apiFetch" || node.expression.text === "fetch")
		) {
			const endpoint = node.arguments[0]
				? resolveEndpointExpression(node.arguments[0], parsed)
				: null;
			const options = node.arguments[1];
			let method: ApiCall["method"] = "GET";
			if (options && ts.isObjectLiteralExpression(options)) {
				for (const property of options.properties) {
					if (
						ts.isPropertyAssignment(property) &&
						property.name.getText(parsed.file) === "method" &&
						ts.isStringLiteral(property.initializer) &&
						["POST", "PUT", "PATCH", "DELETE"].includes(
							property.initializer.text,
						)
					) {
						method = property.initializer.text as ApiCall["method"];
					}
				}
			}
			if (endpoint?.startsWith("/api/")) {
				calls.push({
					endpoint: endpoint.split("?")[0] as string,
					method,
					node,
				});
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(parsed.file);
	return calls;
}

function apiCalls(source: string): ApiCall[] {
	return apiCallsFromParsed(parseSource(source));
}

function writeCalls(source: string): ApiCall[] {
	return apiCalls(source).filter((call) => call.method !== "GET");
}

function allowedFor(role: UserRole, minRole: UserRole): boolean {
	return (
		minRole === "VIEWER" ||
		(minRole === "OPERATOR" && role !== "VIEWER") ||
		(minRole === "ADMIN" && role === "ADMIN")
	);
}

function roleAccessControl(node: ts.Node, file: ts.SourceFile): string | null {
	for (let cursor = node.parent; cursor; cursor = cursor.parent) {
		if (!ts.isJsxElement(cursor)) {
			continue;
		}
		const opening = cursor.openingElement;
		if (opening.tagName.getText(file) !== "RoleAccess") {
			continue;
		}
		const attribute = opening.attributes.properties.find(
			(property): property is ts.JsxAttribute =>
				ts.isJsxAttribute(property) &&
				property.name.getText(file) === "control",
		);
		if (attribute?.initializer && ts.isStringLiteral(attribute.initializer)) {
			return attribute.initializer.text;
		}
	}
	return null;
}

function permissionBindings(
	parsed: ParsedSource,
): ReadonlyMap<ts.VariableDeclaration, MutationControlId> {
	const bindings = new Map<ts.VariableDeclaration, MutationControlId>();
	for (const declarations of parsed.declarations.values()) {
		for (const declaration of declarations) {
			const initializer = declaration.initializer;
			if (
				initializer &&
				ts.isCallExpression(initializer) &&
				initializer.expression.getText(parsed.file) === "useMutationAccess" &&
				initializer.arguments[0] &&
				ts.isStringLiteral(initializer.arguments[0])
			) {
				bindings.set(
					declaration,
					initializer.arguments[0].text as MutationControlId,
				);
			}
		}
	}
	return bindings;
}

function resolveLexicalDeclaration(
	identifier: ts.Identifier,
	parsed: ParsedSource,
	options: { allowLaterConstants?: boolean } = {},
): ts.VariableDeclaration | null {
	const declarations = parsed.declarations.get(identifier.text) ?? [];
	for (const scope of lexicalScopes(identifier)) {
		const visible = declarations.filter(
			(declaration) =>
				declarationScope(declaration) === scope &&
				(declaration.getStart(parsed.file) < identifier.getStart(parsed.file) ||
					(options.allowLaterConstants === true &&
						ts.isVariableDeclarationList(declaration.parent) &&
						(declaration.parent.flags & ts.NodeFlags.Const) !== 0)),
		);
		if (visible.length > 1) {
			return null;
		}
		if (visible.length === 1) {
			return visible[0] ?? null;
		}
	}
	return null;
}

function unwrapExpression(expression: ts.Expression): ts.Expression {
	let current = expression;
	while (ts.isParenthesizedExpression(current)) {
		current = current.expression;
	}
	return current;
}

function booleanLiteral(expression: ts.Expression): boolean | null {
	const value = unwrapExpression(expression);
	if (value.kind === ts.SyntaxKind.TrueKeyword) {
		return true;
	}
	if (value.kind === ts.SyntaxKind.FalseKeyword) {
		return false;
	}
	return null;
}

function positivePermissionControl(
	expression: ts.Expression,
	branchWhenTrue: boolean,
	parsed: ParsedSource,
): MutationControlId | null {
	const value = unwrapExpression(expression);
	if (ts.isIdentifier(value)) {
		if (!branchWhenTrue) {
			return null;
		}
		const declaration = resolveLexicalDeclaration(value, parsed);
		return declaration === null
			? null
			: (permissionBindings(parsed).get(declaration) ?? null);
	}
	if (
		ts.isPrefixUnaryExpression(value) &&
		value.operator === ts.SyntaxKind.ExclamationToken
	) {
		return positivePermissionControl(value.operand, !branchWhenTrue, parsed);
	}
	if (ts.isBinaryExpression(value)) {
		const operator = value.operatorToken.kind;
		if (operator === ts.SyntaxKind.AmpersandAmpersandToken && branchWhenTrue) {
			const controls = [
				positivePermissionControl(value.left, true, parsed),
				positivePermissionControl(value.right, true, parsed),
			].filter((control): control is MutationControlId => control !== null);
			return controls.length === 1 ? (controls[0] ?? null) : null;
		}
		if (
			operator === ts.SyntaxKind.EqualsEqualsEqualsToken ||
			operator === ts.SyntaxKind.EqualsEqualsToken ||
			operator === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
			operator === ts.SyntaxKind.ExclamationEqualsToken
		) {
			const leftBoolean = booleanLiteral(value.left);
			const rightBoolean = booleanLiteral(value.right);
			if ((leftBoolean === null) === (rightBoolean === null)) {
				return null;
			}
			const compared = leftBoolean ?? rightBoolean;
			if (compared === null) {
				return null;
			}
			const operand = leftBoolean === null ? value.left : value.right;
			const equality =
				operator === ts.SyntaxKind.EqualsEqualsEqualsToken ||
				operator === ts.SyntaxKind.EqualsEqualsToken;
			const operandMustBeTrue =
				branchWhenTrue === equality ? compared : !compared;
			return positivePermissionControl(operand, operandMustBeTrue, parsed);
		}
	}
	return null;
}

function expressionMentions(
	node: ts.Node,
	names: ReadonlySet<string>,
): string | null {
	let found: string | null = null;
	const visit = (child: ts.Node) => {
		if (!found && ts.isIdentifier(child) && names.has(child.text)) {
			found = child.text;
			return;
		}
		ts.forEachChild(child, visit);
	};
	visit(node);
	return found;
}

function conditionalControl(
	node: ts.Node,
	parsed: ParsedSource,
): string | null {
	for (let cursor = node.parent; cursor; cursor = cursor.parent) {
		let condition: ts.Expression | null = null;
		let branchWhenTrue = true;
		if (ts.isConditionalExpression(cursor)) {
			if (
				node.getStart(parsed.file) >= cursor.whenTrue.getStart(parsed.file) &&
				node.getEnd() <= cursor.whenTrue.getEnd()
			) {
				condition = cursor.condition;
			} else if (
				node.getStart(parsed.file) >= cursor.whenFalse.getStart(parsed.file) &&
				node.getEnd() <= cursor.whenFalse.getEnd()
			) {
				condition = cursor.condition;
				branchWhenTrue = false;
			}
		} else if (
			ts.isBinaryExpression(cursor) &&
			cursor.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
			node.getStart(parsed.file) >= cursor.right.getStart(parsed.file) &&
			node.getEnd() <= cursor.right.getEnd()
		) {
			condition = cursor.left;
		} else if (ts.isIfStatement(cursor)) {
			if (
				node.getStart(parsed.file) >=
					cursor.thenStatement.getStart(parsed.file) &&
				node.getEnd() <= cursor.thenStatement.getEnd()
			) {
				condition = cursor.expression;
			} else if (
				cursor.elseStatement &&
				node.getStart(parsed.file) >=
					cursor.elseStatement.getStart(parsed.file) &&
				node.getEnd() <= cursor.elseStatement.getEnd()
			) {
				condition = cursor.expression;
				branchWhenTrue = false;
			}
		}
		if (condition) {
			const control = positivePermissionControl(
				condition,
				branchWhenTrue,
				parsed,
			);
			if (control) {
				return control;
			}
		}
	}
	return null;
}

function nearestJsxAttribute(node: ts.Node): ts.JsxAttribute | null {
	for (let cursor = node.parent; cursor; cursor = cursor.parent) {
		if (ts.isJsxAttribute(cursor)) {
			return cursor;
		}
	}
	return null;
}

function nearestNamedContainer(node: ts.Node): string | null {
	let crossedAnonymousFunction = false;
	for (let cursor = node.parent; cursor; cursor = cursor.parent) {
		if (ts.isFunctionDeclaration(cursor) && cursor.name) {
			return cursor.name.text;
		}
		if (ts.isArrowFunction(cursor) || ts.isFunctionExpression(cursor)) {
			crossedAnonymousFunction = true;
		}
		if (
			crossedAnonymousFunction &&
			ts.isVariableDeclaration(cursor) &&
			ts.isIdentifier(cursor.name) &&
			cursor.initializer
		) {
			return cursor.name.text;
		}
	}
	return null;
}

function containingComponent(node: ts.Node): string | null {
	for (let cursor = node.parent; cursor; cursor = cursor.parent) {
		if (ts.isFunctionDeclaration(cursor) && cursor.name) {
			return cursor.name.text;
		}
	}
	return null;
}

type TriggerProof = {
	readonly handler: string;
	readonly control: string | null;
	readonly component: string | null;
	readonly writes: readonly string[];
};

function enclosingMutationName(
	node: ts.Node,
	file: ts.SourceFile,
): string | null {
	for (let cursor = node.parent; cursor; cursor = cursor.parent) {
		if (
			!ts.isCallExpression(cursor) ||
			!["useMutation", "useWizardSubmission"].includes(
				cursor.expression.getText(file),
			)
		) {
			continue;
		}
		const declaration = cursor.parent;
		return ts.isVariableDeclaration(declaration) &&
			ts.isIdentifier(declaration.name)
			? declaration.name.text
			: null;
	}
	return null;
}

function mutationTriggerProofsFromParsed(parsed: ParsedSource): TriggerProof[] {
	const writes = apiCallsFromParsed(parsed).filter(
		(call) => call.method !== "GET",
	);
	const mutationWrites = new Map<string, ApiCall[]>();
	const directHandlerWrites = new Map<string, ApiCall[]>();
	const directTriggerNodes: {
		node: ts.Node;
		handler: string;
		writes: readonly ApiCall[];
	}[] = [];
	for (const write of writes) {
		const inlineAttribute = nearestJsxAttribute(write.node);
		const mutation = enclosingMutationName(write.node, parsed.file);
		if (mutation) {
			mutationWrites.set(mutation, [
				...(mutationWrites.get(mutation) ?? []),
				write,
			]);
		} else if (inlineAttribute) {
			directTriggerNodes.push({
				node: inlineAttribute,
				handler: write.node.expression.getText(parsed.file),
				writes: [write],
			});
		} else {
			const handler = nearestNamedContainer(write.node);
			if (handler) {
				directHandlerWrites.set(handler, [
					...(directHandlerWrites.get(handler) ?? []),
					write,
				]);
			}
		}
	}

	// Multiple useMutation callbacks can share one production write helper.
	// Capture those relationships before visiting JSX to keep declaration order
	// from determining whether a trigger is audited.
	const visitMutationHelpers = (node: ts.Node) => {
		if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
			const helpers = directHandlerWrites.get(node.expression.text);
			const mutation = helpers && enclosingMutationName(node, parsed.file);
			if (mutation) {
				const component = containingComponent(node);
				const localWrites = helpers.filter(
					(write) => containingComponent(write.node) === component,
				);
				if (localWrites.length) {
					mutationWrites.set(mutation, [
						...(mutationWrites.get(mutation) ?? []),
						...localWrites,
					]);
				}
			}
		}
		ts.forEachChild(node, visitMutationHelpers);
	};
	if (directHandlerWrites.size) visitMutationHelpers(parsed.file);

	const handlerWrites = new Map(directHandlerWrites);
	const visitMutations = (node: ts.Node) => {
		if (
			ts.isPropertyAccessExpression(node) &&
			ts.isIdentifier(node.expression) &&
			mutationWrites.has(node.expression.text) &&
			(node.name.text === "mutate" || node.name.text === "mutateAsync")
		) {
			const writesForMutation = mutationWrites.get(node.expression.text) ?? [];
			const attribute = nearestJsxAttribute(node);
			if (attribute) {
				directTriggerNodes.push({
					node: attribute,
					handler: node.getText(parsed.file),
					writes: writesForMutation,
				});
			} else {
				const handler = nearestNamedContainer(node);
				if (handler && !mutationWrites.has(handler)) {
					handlerWrites.set(handler, [
						...(handlerWrites.get(handler) ?? []),
						...writesForMutation,
					]);
				}
			}
		}
		ts.forEachChild(node, visitMutations);
	};
	visitMutations(parsed.file);

	const visitHandlers = (node: ts.Node) => {
		if (ts.isJsxAttribute(node) && node.initializer) {
			const handler = expressionMentions(
				node.initializer,
				new Set(handlerWrites.keys()),
			);
			if (handler) {
				directTriggerNodes.push({
					node,
					handler,
					writes: handlerWrites.get(handler) ?? [],
				});
			}
		}
		ts.forEachChild(node, visitHandlers);
	};
	visitHandlers(parsed.file);

	return directTriggerNodes.map(({ node, handler, writes: triggerWrites }) => ({
		handler,
		control:
			roleAccessControl(node, parsed.file) ?? conditionalControl(node, parsed),
		component: containingComponent(node),
		writes: triggerWrites.map((call) => `${call.method} ${call.endpoint}`),
	}));
}

function mutationTriggerProofs(source: string): TriggerProof[] {
	return mutationTriggerProofsFromParsed(parseSource(source));
}

function fixtureTriggerProofs(source: string): TriggerProof[] {
	return mutationTriggerProofsFromParsed(
		parseSourceText("adversarial-fixture.tsx", source),
	);
}

function writeOwnedByControls(
	source: keyof typeof MUTATION_WRITE_FAMILIES,
	write: string,
	controls: ReadonlySet<string>,
): boolean {
	return MUTATION_WRITE_FAMILIES[source].some(
		(family) =>
			family.write === write &&
			family.controls.some((control) => controls.has(control)),
	);
}

function jsxCallProtections(component: string): TriggerProof[] {
	const proofs: TriggerProof[] = [];
	for (const path of productionTsxFiles(SRC_DIR)) {
		const source = relative(SRC_DIR, path);
		const parsed = parseSource(source);
		const visit = (node: ts.Node) => {
			if (
				(ts.isJsxElement(node) &&
					node.openingElement.tagName.getText(parsed.file) === component) ||
				(ts.isJsxSelfClosingElement(node) &&
					node.tagName.getText(parsed.file) === component)
			) {
				proofs.push({
					handler: `${source}:${component}`,
					control:
						roleAccessControl(node, parsed.file) ??
						conditionalControl(node, parsed),
					component,
					writes: [],
				});
			}
			ts.forEachChild(node, visit);
		};
		visit(parsed.file);
	}
	return proofs;
}

function localJsxCallProtections(
	source: string,
	component: string,
): TriggerProof[] {
	const parsed = parseSource(source);
	const proofs: TriggerProof[] = [];
	const visit = (node: ts.Node) => {
		if (
			(ts.isJsxElement(node) &&
				node.openingElement.tagName.getText(parsed.file) === component) ||
			(ts.isJsxSelfClosingElement(node) &&
				node.tagName.getText(parsed.file) === component)
		) {
			proofs.push({
				handler: `${source}:${component}`,
				control:
					roleAccessControl(node, parsed.file) ??
					conditionalControl(node, parsed),
				component: containingComponent(node),
				writes: [],
			});
		}
		ts.forEachChild(node, visit);
	};
	visit(parsed.file);
	return proofs;
}

function users(role: UserRole): SessionDto {
	return {
		mode: "users",
		configured: true,
		authenticated: true,
		loginKind: "password-form",
		role,
	};
}

describe("mixed-page mutation control contract", () => {
	it("reuses the read-only AST for identical source text", () => {
		const source = "adversarial-cache-reuse.tsx";
		const text = "const endpoint = '/api/vmaf-jobs';";
		const parsed = parseSourceText(source, text);
		expect(parseSourceText(source, text) === parsed).toBe(true);
		const otherSource = parseSourceText("other-cache-fixture.tsx", text);
		expect(otherSource.file.fileName).toBe("other-cache-fixture.tsx");
		expect(otherSource === parsed).toBe(false);
	});

	it("invalidates reused security proofs for changed text at the same source name", () => {
		const source = "adversarial-cache-change.tsx";
		const guarded = `
			function Fixture() {
				const canWrite = useMutationAccess("qc.jobs");
				const save = useMutation({
					mutationFn: () => apiFetch("/api/vmaf-jobs", { method: "POST" }),
				});
				return canWrite && <button onClick={() => save.mutate()} />;
			}
		`;
		const unguarded = guarded.replace("canWrite &&", "canWrite ||");
		expect(unguarded).toHaveLength(guarded.length);
		const original = parseSourceText(source, guarded);
		expect(mutationTriggerProofsFromParsed(original)).toMatchObject([
			{ control: "qc.jobs", writes: ["POST /api/vmaf-jobs"] },
		]);
		const changed = parseSourceText(source, unguarded);
		expect(mutationTriggerProofsFromParsed(changed)).toMatchObject([
			{ control: null, writes: ["POST /api/vmaf-jobs"] },
		]);
		// Replacing a cached version must not mutate an earlier caller's AST.
		expect(mutationTriggerProofsFromParsed(original)).toMatchObject([
			{ control: "qc.jobs", writes: ["POST /api/vmaf-jobs"] },
		]);
		expect(
			mutationTriggerProofsFromParsed(parseSourceText(source, guarded)),
		).toMatchObject([{ control: "qc.jobs", writes: ["POST /api/vmaf-jobs"] }]);
	});

	it("keeps every production factory import and reexport owned by the identity-bound hook", () => {
		const hits = productionTsFiles(SRC_DIR).flatMap((path) => {
			const source = relative(SRC_DIR, path);
			return creationFactoryOwnershipViolations(source, parseSource(source));
		});
		expect(hits).toEqual([]);
	});

	it.each([
		[
			"direct import",
			'import { createSubmissionClient } from "@/lib/creation-submission"; const creation = createSubmissionClient(["org", "actor", "vod", "fixture"], { storage: sessionStorage });',
		],
		[
			"named import alias",
			'import { createSubmissionClient as makeCreate } from "@/lib/creation-submission"; const creation = makeCreate(["org", "actor", "vod", "fixture"], { storage: sessionStorage });',
		],
		[
			"namespace import",
			'import * as creationModule from "@/lib/creation-submission"; const creation = creationModule.createSubmissionClient(["org", "actor", "vod", "fixture"], { storage: sessionStorage });',
		],
		[
			"new TypeScript proxy",
			'export { createSubmissionClient as makeCreate } from "@/lib/creation-submission";',
		],
		["wildcard reexport", 'export * from "@/lib/creation-submission";'],
		[
			"relative import",
			'import { createSubmissionClient } from "../../lib/creation-submission.js";',
		],
		[
			"dynamic module alias",
			'const modulePath = "@/lib/creation-submission"; const creationModule = await import(modulePath);',
		],
		[
			"CommonJS module alias",
			'const modulePath = "@/lib/creation-submission"; const creationModule = require(modulePath);',
		],
	])("rejects a factory ownership bypass through %s", (_label, text) => {
		const source = "app/fixtures/unguarded.ts";
		expect(
			creationFactoryOwnershipViolations(source, parseSourceText(source, text)),
		).not.toEqual([]);
	});

	it.each([
		"import(p)",
		"require(p)",
	])("rejects a deferred factory module load through a later constant: %s", (load) => {
		const source = "app/fixtures/deferred.ts";
		const text = `const load = () => ${load}; const p = "@/lib/creation-submission"; load();`;
		expect(
			creationFactoryOwnershipViolations(source, parseSourceText(source, text)),
		).not.toEqual([]);
	});

	it.each([
		"export { createSubmissionClient as makeCreate };",
		"export default createSubmissionClient;",
		"export const makeCreate = createSubmissionClient;",
		"export function makeCreate() { return createSubmissionClient; }",
	])("rejects additional factory module value exports: %s", (extraExport) => {
		const source = "lib/creation-submission.ts";
		const original = readFileSync(join(SRC_DIR, source), "utf8");
		expect(
			creationFactoryOwnershipViolations(
				source,
				parseSourceText(source, `${original}\n${extraExport}`),
			),
		).not.toEqual([]);
	});

	it("bounds cyclic module aliases and retains ordinary lexical declaration ordering", () => {
		const source = "app/fixtures/cycle.ts";
		expect(
			creationFactoryOwnershipViolations(
				source,
				parseSourceText(source, "const p = q; const q = p; import(p);"),
			),
		).toEqual([]);
		const ordinary = parseSourceText(
			source,
			'function Fixture() { creation.submit({ plan: {} }); const creation = useCreationSubmission("vod", "fixture"); }',
		);
		expect(apiCallsFromParsed(ordinary)).toEqual([]);
	});
	it("rejects factory reexports from the otherwise trusted hook", () => {
		const source = "lib/creation-submission-hook.ts";
		expect(
			creationFactoryOwnershipViolations(
				source,
				parseSourceText(
					source,
					'export { createSubmissionClient as escape } from "./creation-submission";',
				),
			),
		).not.toEqual([]);
	});

	it("permits the exact production owner and type-only imports without hiding new proxies", () => {
		const source = "lib/creation-submission-hook.ts";
		expect(
			creationFactoryOwnershipViolations(source, parseSource(source)),
		).toEqual([]);
		expect(
			creationFactoryOwnershipViolations(
				"app/fixtures/consumer.ts",
				parseSourceText(
					"app/fixtures/consumer.ts",
					'import type { CreationBody } from "@/lib/creation-submission";',
				),
			),
		).toEqual([]);
	});

	it("classifies the shared POST transport and rejects an added unowned send", () => {
		expect(creationTransportEndpoints()).toEqual({
			vod: "/api/encoding-jobs",
			live: "/api/live-channels",
		});
		const transport = readFileSync(
			join(SRC_DIR, "lib/creation-submission.ts"),
			"utf8",
		);
		expect(() =>
			creationTransportEndpoints(
				parseSourceText(
					"lib/creation-submission.ts",
					`${transport}\nsend("/api/settings/features", { method: "PATCH" });`,
				),
			),
		).toThrow(/classified POST/);
		expect(() =>
			creationTransportEndpoints(
				parseSourceText(
					"lib/creation-submission.ts",
					transport.replace(
						'replayOnly ? "GET" : "POST"',
						'replayOnly ? "PATCH" : "POST"',
					),
				),
			),
		).toThrow(/read-only receipt lookup/);
		expect(() =>
			creationTransportEndpoints(
				parseSourceText(
					"lib/creation-submission.ts",
					`${transport}\napiFetch("/api/settings/features", { method: "PATCH" });`,
				),
			),
		).toThrow(/unclassified direct HTTP/);
	});

	it("refuses an extra plan, altered mode, or another destination on the Live receipt transport", () => {
		const source = "lib/creation-submission.ts";
		const client = readFileSync(join(SRC_DIR, source), "utf8");
		for (const invalid of [
			client.replace(
				'mode: "inspectLiveCreation"',
				'mode: "inspectLiveCreation", plan: {}',
			),
			client.replace('mode: "inspectLiveCreation"', 'mode: "create"'),
			client.replace(
				/return send\(endpoint,(?=\s*\{\s*method: "POST")/,
				'return send("/api/settings/features",',
			),
			client.replace(
				"requestDigest: digest,",
				"requestDigest: previous.digest,",
			),
			client.replace(
				'"Idempotency-Key": previous.requestKey',
				'"Idempotency-Key": newKey',
			),
			client.replace(
				/beforeSend\?\.\(\);(?=\s*return send\(endpoint,\s*\{\s*method: "POST")/,
				"",
			),
			client.replace('method: "POST"', 'method: "PATCH"'),
		]) {
			expect(() =>
				creationTransportEndpoints(parseSourceText(source, invalid)),
			).toThrow(/read-only receipt lookup/);
		}
	});

	it("requires each nested receipt lookup to use the original key and its own fresh session check", () => {
		const sender = `const inspect = (digest: string) => {
			beforeSend?.();
			return send(endpoint, {
				method: "POST",
				headers: { ...headers, "Idempotency-Key": previous.requestKey },
				body: JSON.stringify({ mode: "inspectLiveCreation", requestDigest: digest })
			});
		}`;
		const lookup = (source: string) => {
			const { file } = parseSourceText("fixture.ts", source);
			const call = descendants(file)
				.filter(ts.isCallExpression)
				.find((node) => node.expression.getText(file) === "send");
			if (!call) throw new Error("Missing send fixture");
			return isLiveReceiptLookup(call, file);
		};
		const scoped = (body: string) =>
			`({async recoverReservedLive(){ ${body} }})`;
		expect(lookup(scoped(sender))).toBe(true);
		expect(lookup(sender)).toBe(false);
		expect(lookup(scoped(sender.replace("const inspect", "const other")))).toBe(
			false,
		);
		expect(
			lookup(
				scoped(`beforeSend?.(); ${sender.replace("beforeSend?.();", "")}`),
			),
		).toBe(false);
		expect(
			lookup(
				scoped(`
			beforeSend?.();
			return send(endpoint, {
				method: "POST", headers: { ...headers, "Idempotency-Key": receipt.requestKey },
				body: JSON.stringify({ mode: "inspectLiveCreation", requestDigest })
			});`),
			),
		).toBe(true);
	});

	it("requires session forwarding on receipt recovery independently of creation", () => {
		const source = "lib/creation-submission-hook.ts";
		const hook = readFileSync(join(SRC_DIR, source), "utf8").replace(
			/(async recoverReservedLive[\s\S]*?storage: sessionStorage,\s*headers,\s*)beforeSend,/,
			"$1beforeSend: undefined,",
		);
		expect(() =>
			creationTransportEndpoints(undefined, parseSourceText(source, hook)),
		).toThrow(/recoverReservedLive transport/);
	});

	it("attributes the Live receipt POST to its wizard trigger even without a submit call", () => {
		const [proof] = fixtureTriggerProofs(`
   import { useCreationSubmission } from "@/lib/creation-submission-hook";
   function Fixture() {
    const creation = useCreationSubmission("live", "fixture");
    const recovery = useWizardSubmission(() => () => creation.recoverReservedLive());
    return <button onClick={() => recovery.mutate()} />;
   }
  `);
		expect(proof).toMatchObject({
			handler: "recovery.mutate",
			control: null,
			component: "Fixture",
			writes: ["POST /api/live-channels"],
		});
		expect(
			writeOwnedByControls(
				"app/templates/live-launch-dialog.tsx",
				proof?.writes[0] ?? "",
				new Set(),
			),
		).toBe(false);
	});

	it.each([
		["vod", "/api/encoding-jobs"],
		["live", "/api/live-channels"],
	])("discovers delegated %s creates at the owning guarded JSX trigger", (kind, endpoint) => {
		const [proof] = fixtureTriggerProofs(`
   import { useCreationSubmission as useCreate } from "@/lib/creation-submission-hook";
   function Fixture() {
    const creation = useCreate("${kind}", "fixture");
    const alias = creation;
    const launch = useMutation({ mutationFn: () => alias.submit({ plan: {} }) });
    return <RoleAccess control="templates.manage"><button onClick={() => launch.mutate()} /></RoleAccess>;
   }
  `);
		expect(proof).toMatchObject({
			component: "Fixture",
			control: "templates.manage",
			writes: [`POST ${endpoint}`],
		});
	});

	it("discovers an unguarded delegated create and rejects its missing control", () => {
		const [proof] = fixtureTriggerProofs(`
   import { useCreationSubmission } from "@/lib/creation-submission-hook";
   function Fixture() {
    const creation = useCreationSubmission("vod", "fixture");
    const launch = useMutation({ mutationFn: () => creation.submit({ plan: {} }) });
    return <button onClick={() => launch.mutate()} />;
   }
  `);
		expect(proof).toMatchObject({
			component: "Fixture",
			control: null,
			writes: ["POST /api/encoding-jobs"],
		});
		expect(
			writeOwnedByControls(
				"app/templates/launch-dialog.tsx",
				proof?.writes[0] ?? "",
				new Set(proof?.control ? [proof.control] : []),
			),
		).toBe(false);
	});

	it("rejects a new unguarded inline creation trigger instead of losing it behind the helper", () => {
		const proofs = fixtureTriggerProofs(`
   import { useCreationSubmission } from "@/lib/creation-submission-hook";
   function Fixture() {
    const creation = useCreationSubmission("live", "fixture");
    return <button onClick={() => creation.submit({ plan: {} })} />;
   }
  `);
		expect(proofs).toHaveLength(1);
		expect(proofs[0]).toMatchObject({
			control: null,
			component: "Fixture",
			writes: ["POST /api/live-channels"],
		});
		expect(
			writeOwnedByControls(
				"app/templates/live-launch-dialog.tsx",
				proofs[0]?.writes[0] ?? "",
				new Set(),
			),
		).toBe(false);
	});

	it("resolves creation receivers lexically instead of attributing a shadowed unrelated submit", () => {
		expect(
			fixtureTriggerProofs(`
   import { useCreationSubmission } from "@/lib/creation-submission-hook";
   function Fixture() {
    const creation = useCreationSubmission("vod", "fixture");
    {
     const creation = { submit: () => Promise.resolve() };
     return <button onClick={() => creation.submit()} />;
    }
   }
  `),
		).toEqual([]);
	});

	it("fails closed when a delegated create's kind cannot be resolved", () => {
		expect(() =>
			fixtureTriggerProofs(`
   import { useCreationSubmission } from "@/lib/creation-submission-hook";
   function Fixture({ kind }) {
    const creation = useCreationSubmission(kind, "fixture");
    return <button onClick={() => creation.submit({ plan: {} })} />;
   }
  `),
		).toThrow(/creation kind/);
	});

	it("keeps the independent startup cancellation trigger inside the OPERATOR lifecycle gate", () => {
		const triggers = mutationTriggerProofs(
			"app/live/[id]/channel-actions.tsx",
		).filter((proof) => proof.handler === "cancel.mutate");
		expect(triggers).toHaveLength(1);
		expect(triggers[0]).toMatchObject({
			component: "ChannelLifecycleActions",
			writes: ["POST /api/live-channels/x/actions"],
		});
		expect(MUTATION_CONTROLS["live.channel.lifecycle"].minRole).toBe(
			"OPERATOR",
		);
		const callSites = jsxCallProtections("ChannelLifecycleActions");
		expect(callSites.length).toBeGreaterThan(0);
		expect(
			callSites.every((site) => site.control === "live.channel.lifecycle"),
		).toBe(true);
	});

	it("accepts only the positive permission branch that encloses a JSX trigger", () => {
		const proofFor = (condition: string) =>
			fixtureTriggerProofs(`
				function Fixture() {
					const canOperate = useMutationAccess("qc.jobs");
					const save = useMutation({
						mutationFn: () => apiFetch("/api/vmaf-jobs", { method: "POST" }),
					});
					return ${condition};
				}
			`)[0]?.control ?? null;

		expect(
			proofFor("canOperate && <button onClick={() => save.mutate()} />"),
		).toBe("qc.jobs");
		expect(
			proofFor("!canOperate && <button onClick={() => save.mutate()} />"),
		).toBeNull();
		expect(
			proofFor(
				"canOperate === false ? <button onClick={() => save.mutate()} /> : null",
			),
		).toBeNull();
		expect(
			proofFor("canOperate ? null : <button onClick={() => save.mutate()} />"),
		).toBeNull();
	});

	it("resolves permission bindings by lexical declaration identity and fails closed on ambiguity", () => {
		const [operatorProof, adminProof] = fixtureTriggerProofs(`
			function OperatorFixture() {
				const canWrite = useMutationAccess("qc.jobs");
				const save = useMutation({
					mutationFn: () => apiFetch("/api/vmaf-jobs", { method: "POST" }),
				});
				return canWrite && <button onClick={() => save.mutate()} />;
			}
			function AdminFixture() {
				const canWrite = useMutationAccess("settings.features");
				const save = useMutation({
					mutationFn: () => apiFetch("/api/settings/features", { method: "PATCH" }),
				});
				return canWrite && <button onClick={() => save.mutate()} />;
			}
		`);
		expect(operatorProof?.control).toBe("qc.jobs");
		expect(adminProof?.control).toBe("settings.features");

		const shadowed = fixtureTriggerProofs(`
			function Fixture() {
				const canWrite = useMutationAccess("qc.jobs");
				const save = useMutation({
					mutationFn: () => apiFetch("/api/vmaf-jobs", { method: "POST" }),
				});
				{
					const canWrite = false;
					return canWrite && <button onClick={() => save.mutate()} />;
				}
			}
		`);
		expect(shadowed[0]?.control ?? null).toBeNull();

		const ambiguous = fixtureTriggerProofs(`
			function Fixture() {
				const canWrite = useMutationAccess("qc.jobs");
				const canWrite = useMutationAccess("settings.features");
				const save = useMutation({
					mutationFn: () => apiFetch("/api/vmaf-jobs", { method: "POST" }),
				});
				return canWrite && <button onClick={() => save.mutate()} />;
			}
		`);
		expect(ambiguous[0]?.control ?? null).toBeNull();
	});

	it("rejects an OPERATOR control substituted for an ADMIN endpoint even when both are valid catalogue ids", () => {
		expect(
			writeOwnedByControls(
				"app/settings/features/features-client.tsx",
				"PATCH /api/settings/features",
				new Set(["settings.live.alerts"]),
			),
		).toBe(false);
		expect(
			writeOwnedByControls(
				"app/settings/features/features-client.tsx",
				"PATCH /api/settings/features",
				new Set(["settings.features"]),
			),
		).toBe(true);
	});

	it("binds every declared id to the exact number of production gates", () => {
		for (const [id, contract] of MUTATION_CONTROL_ENTRIES) {
			const source = readFileSync(join(SRC_DIR, contract.source), "utf8");
			const roleAccessBindings =
				source.match(new RegExp(`control=["']${id}["']`, "g"))?.length ?? 0;
			const hookBindings =
				source.match(new RegExp(`useMutationAccess\\(["']${id}["']\\)`, "g"))
					?.length ?? 0;
			expect(
				roleAccessBindings + hookBindings,
				`${id} production bindings in ${contract.source}`,
			).toBe(contract.bindings);
		}
	});

	it("censuses every production write call, including additions to existing files", () => {
		const actual = Object.fromEntries(
			productionTsxFiles(SRC_DIR)
				.map((path) => {
					return [
						relative(SRC_DIR, path),
						writeCalls(relative(SRC_DIR, path)).length,
					] as const;
				})
				.filter(([, count]) => count > 0),
		);
		const expected = Object.fromEntries([
			...MUTATION_SOURCE_ENTRIES.map(
				([source, contract]) => [source, contract.writeCalls] as const,
			),
			...Object.entries(FULL_PAGE_WRITE_SOURCES).map(
				([source, contract]) => [source, contract.writeCalls] as const,
			),
			...Object.entries(PUBLIC_WRITE_SOURCES),
			...Object.entries(UNIVERSAL_AUTH_WRITE_SOURCES),
		]);

		expect(actual).toEqual(expected);
		for (const [source, contract] of MUTATION_SOURCE_ENTRIES) {
			expect(writeCalls(source).length, source).toBe(contract.writeCalls);
		}
	});

	it("ties every mutation source to at least one declared production control", () => {
		for (const [source, contract] of MUTATION_SOURCE_ENTRIES) {
			expect(contract.controls.length, source).toBeGreaterThan(0);
			for (const control of contract.controls) {
				expect(
					MUTATION_CONTROLS[control],
					`${source} -> ${control}`,
				).toBeDefined();
			}
		}
	});

	it("pins every actual write family to its invoked endpoint and owning control", () => {
		expect(Object.keys(MUTATION_WRITE_FAMILIES)).toEqual(
			Object.keys(MUTATION_SOURCE_CENSUS),
		);
		for (const [source, families] of MUTATION_WRITE_ENTRIES) {
			const actual = writeCalls(source)
				.map((call) => `${call.method} ${call.endpoint}`)
				.sort();
			const declared = families.map((family) => family.write).sort();
			expect(actual, `${source} exact write families`).toEqual(declared);
			for (const family of families) {
				for (const control of family.controls) {
					expect(
						(
							MUTATION_SOURCE_CENSUS[source].controls as readonly string[]
						).includes(control),
						`${source} ${family.write} -> ${control}`,
					).toBe(true);
				}
			}
		}
	});

	it("mechanically encloses every actual JSX write trigger in its declared production gate", () => {
		for (const [source, contract] of MUTATION_SOURCE_ENTRIES) {
			const proofs = mutationTriggerProofs(source);
			if (source === "app/settings/live/dns-mappings-settings-panel.tsx") {
				expect(
					proofs
						.filter(({ writes }) =>
							writes.includes("DELETE /api/live/dns-mappings"),
						)
						.map(({ handler, control }) => ({ handler, control })),
					"both grouped DNS deletes must trace from their JSX handler to the same role gate",
				).toEqual([
					{ handler: "removeAll.mutate", control: "settings.live.dns" },
					{ handler: "clearCollection.mutate", control: "settings.live.dns" },
				]);
			}
			expect(
				proofs.length,
				`${source} exposes a discoverable JSX write trigger`,
			).toBeGreaterThan(0);
			const delegated = new Map(
				(contract.delegatedExports ?? []).map((entry) => [
					entry.name,
					new Set<string>(entry.controls),
				]),
			);
			for (const proof of proofs) {
				const effectiveControls = new Set<string>();
				if (proof.control) {
					effectiveControls.add(proof.control);
				}
				if (proof.component) {
					for (const control of delegated.get(proof.component) ?? []) {
						effectiveControls.add(control);
					}
				}
				const locallyAllowed =
					proof.control !== null &&
					(contract.controls as readonly string[]).includes(proof.control);
				const delegatedAllowed =
					proof.component !== null && delegated.has(proof.component);
				const localCallSites = proof.component
					? localJsxCallProtections(source, proof.component)
					: [];
				const localComponentAllowed =
					localCallSites.length > 0 &&
					localCallSites.every(
						(callSite) =>
							callSite.control !== null &&
							(contract.controls as readonly string[]).includes(
								callSite.control,
							),
					);
				for (const callSite of localCallSites) {
					if (callSite.control) {
						effectiveControls.add(callSite.control);
					}
				}
				expect(
					locallyAllowed || delegatedAllowed || localComponentAllowed,
					`${source} ${proof.handler} is gated (got ${proof.control ?? "none"})`,
				).toBe(true);
				expect(
					proof.writes.length,
					`${source} ${proof.handler} traces to an actual write`,
				).toBeGreaterThan(0);
				for (const write of proof.writes) {
					const endpointOwnedByGate = writeOwnedByControls(
						source,
						write,
						effectiveControls,
					);
					expect(
						endpointOwnedByGate,
						`${source} ${proof.handler}: ${write} belongs to ${[
							...effectiveControls,
						].join(", ")}`,
					).toBe(true);
				}
			}
			for (const [component, controls] of delegated) {
				const callSites = jsxCallProtections(component);
				expect(
					callSites.length,
					`${component} has a production call site`,
				).toBeGreaterThan(0);
				for (const callSite of callSites) {
					expect(
						callSite.control !== null && controls.has(callSite.control),
						`${callSite.handler} is enclosed by one of ${[...controls].join(", ")}`,
					).toBe(true);
				}
			}
		}
	});

	it("matches every actual write endpoint to its production control floor", () => {
		for (const [source, sourceContract] of MUTATION_SOURCE_ENTRIES) {
			const floors = new Set(
				sourceContract.controls.map(
					(control) => MUTATION_CONTROLS[control].minRole,
				),
			);
			expect(floors.size, `${source} has one effective write floor`).toBe(1);
			const minRole = [...floors][0] as UserRole;
			for (const call of writeCalls(source)) {
				for (const role of ["VIEWER", "OPERATOR", "ADMIN"] as const) {
					expect(
						evaluateRole(role, call.endpoint, call.method).allowed,
						`${source}: ${role} ${call.method} ${call.endpoint}`,
					).toBe(allowedFor(role, minRole));
				}
			}
		}
	});

	it("proves every full-page exclusion has a sufficient page floor", () => {
		for (const [source, contract] of Object.entries(FULL_PAGE_WRITE_SOURCES)) {
			const access = pageAccess(contract.page);
			for (const call of writeCalls(source)) {
				for (const role of ["VIEWER", "OPERATOR", "ADMIN"] as const) {
					const pageAllowed = canAccess(access, { kind: "role", role });
					if (pageAllowed) {
						expect(
							evaluateRole(role, call.endpoint, call.method).allowed,
							`${source}: ${role} reaches ${contract.page} then ${call.method} ${call.endpoint}`,
						).toBe(true);
					}
				}
			}
		}
	});

	it("matches navigation controls and higher-floor reads to their real floors", () => {
		for (const [id, contract] of MUTATION_CONTROL_ENTRIES) {
			for (const destination of contract.destinations ?? []) {
				for (const role of ["VIEWER", "OPERATOR", "ADMIN"] as const) {
					expect(
						canAccess(pageAccess(destination), { kind: "role", role }),
						`${id}: ${role} -> ${destination}`,
					).toBe(allowedFor(role, contract.minRole));
				}
			}
			for (const read of contract.reads ?? []) {
				expect(readFileSync(join(SRC_DIR, read.source), "utf8")).toContain(
					read.api === "/api/live/stream-keys/key-1"
						? "/api/live/stream-keys"
						: read.api,
				);
				for (const role of ["VIEWER", "OPERATOR", "ADMIN"] as const) {
					expect(
						evaluateRole(role, read.api, "GET").allowed,
						`${id}: ${role} GET ${read.api}`,
					).toBe(allowedFor(role, contract.minRole));
				}
			}
		}
	});

	it("renders every catalog gate for ADMIN/OPERATOR/VIEWER and hides all from VIEWER", async () => {
		for (const id of Object.keys(MUTATION_CONTROLS) as MutationControlId[]) {
			const contract = MUTATION_CONTROLS[id];
			for (const role of ["VIEWER", "OPERATOR", "ADMIN"] as const) {
				apiFetch.mockResolvedValueOnce(users(role));
				const rendered = renderWithQuery(
					<RoleAccess control={id}>
						<button type="button">{`${id}:${role}`}</button>
					</RoleAccess>,
				);
				const name = `${id}:${role}`;
				const shouldRender =
					(contract.minRole === "OPERATOR" && role !== "VIEWER") ||
					(contract.minRole === "ADMIN" && role === "ADMIN");
				if (shouldRender) {
					expect(await screen.findByRole("button", { name })).toBeVisible();
				} else {
					await vi.waitFor(() => expect(apiFetch).toHaveBeenCalled());
					expect(screen.queryByRole("button", { name })).toBeNull();
				}
				rendered.unmount();
			}
		}
	});

	it("keeps every control available in single-owner mode", async () => {
		for (const id of Object.keys(MUTATION_CONTROLS) as MutationControlId[]) {
			apiFetch.mockResolvedValueOnce({
				mode: "password",
				configured: true,
				authenticated: true,
				loginKind: "password-form",
			} satisfies SessionDto);
			const rendered = renderWithQuery(
				<RoleAccess control={id}>
					<button type="button">{id}</button>
				</RoleAccess>,
			);
			expect(await screen.findByRole("button", { name: id })).toBeVisible();
			rendered.unmount();
		}
	});
});
