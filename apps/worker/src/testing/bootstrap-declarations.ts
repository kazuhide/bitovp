import { compileFunction } from "node:vm";
import ts from "typescript";

/** Evaluate the selected bootstrap declarations with isolated test dependencies.
 * Importing the entry point directly would start consumers and real services. */
export function bootstrapDeclarations(text: string) {
	const source = ts.createSourceFile(
		"index.ts",
		text,
		ts.ScriptTarget.Latest,
		true,
	);
	function declaration(name: string, file = source) {
		const matches: ts.Statement[] = [];
		function visit(node: ts.Node) {
			if (
				(ts.isVariableStatement(node) &&
					node.declarationList.declarations.some(
						(item) => ts.isIdentifier(item.name) && item.name.text === name,
					)) ||
				(ts.isFunctionDeclaration(node) && node.name?.text === name)
			)
				matches.push(node);
			ts.forEachChild(node, visit);
		}
		visit(file);
		if (matches.length !== 1)
			throw new Error(`Expected one bootstrap declaration for ${name}`);
		return matches[0]?.getText(file) ?? "";
	}
	function evaluate(code: string, scope: Record<string, unknown>) {
		const javascript = ts.transpileModule(code, {
			compilerOptions: {
				target: ts.ScriptTarget.ES2022,
				module: ts.ModuleKind.ESNext,
			},
		}).outputText;
		return compileFunction(
			javascript,
			Object.keys(scope),
		)(...Object.values(scope));
	}
	function load(
		names: string[],
		scope: Record<string, unknown>,
	): Record<string, unknown> {
		return evaluate(
			`${names.map((name) => declaration(name)).join("\n")}\nreturn {${names.join(",")}};`,
			scope,
		);
	}
	async function loadAsync(
		names: string[],
		scope: Record<string, unknown>,
	): Promise<Record<string, unknown>> {
		return evaluate(
			`return (async () => {${names.map((name) => declaration(name)).join("\n")}\nreturn {${names.join(",")}};})();`,
			scope,
		);
	}

	return { declaration, evaluate, load, loadAsync };
}
