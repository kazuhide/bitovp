import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

// Source guard for direct JSX. Runtime-generated classes and actual geometry
// (including summary margins) belong to the two-theme browser measurements.
type Tag = ts.JsxOpeningElement | ts.JsxSelfClosingElement;
function attribute(tag: Tag, name: string) {
	for (const attr of tag.attributes.properties) {
		if (ts.isJsxAttribute(attr) && attr.name.getText() === name)
			return attr.initializer?.getText() ?? "";
	}
	return "";
}

const liveStart = "app/live/new/start-section.tsx";
const drmRow = "app/vod/new/drm-row-editor.tsx";
function permittedGroup(
	file: string,
	field: ts.JsxElement,
	label: ts.JsxElement | undefined,
) {
	if (!label) return false;
	const content = field.getText();
	// The number and its null override represent three states, not one boolean.
	if (
		file === liveStart &&
		label.getText().includes("ui.neverReUploadNull") &&
		/<Input\s[^>]*type="number"/.test(content)
	)
		return true;
	// SPEKE lists multiple independently selectable DRM system IDs in one field.
	return (
		file === drmRow &&
		attribute(field.openingElement, "label").includes("wizard.spekeSystems") &&
		content.includes(".map(") &&
		label.getText().includes("row.systemIds")
	);
}

function check(file: string, text: string) {
	const issues: string[] = [];
	const source = ts.createSourceFile(
		file,
		text,
		ts.ScriptTarget.Latest,
		true,
		ts.ScriptKind.TSX,
	);
	function report(tag: Tag, issue: string) {
		const line = source.getLineAndCharacterOfPosition(tag.getStart()).line + 1;
		issues.push(`${file}:${line} ${issue}`);
	}
	function visit(node: ts.Node, field?: ts.JsxElement, label?: ts.JsxElement) {
		if (ts.isJsxElement(node)) {
			const name = node.openingElement.tagName.getText();
			if (name === "Field") {
				field = node;
				label = undefined;
			}
			if (name === "label") label = node;
		}
		if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
			const name = node.tagName.getText();
			if (name === "details" && /\bspace-y-/.test(attribute(node, "className")))
				report(node, "Move space-y to the disclosure body");
			if (
				/\b[\da-fx]{8}(?:-[\da-fx]{4}){3}-[\da-fx]{12}\b/i.test(
					attribute(node, "placeholder"),
				)
			)
				report(node, "Remove the UUID example");
			if (
				field &&
				(name === "CheckboxField" ||
					(["input", "Input"].includes(name) &&
						/['"]checkbox['"]/.test(attribute(node, "type")))) &&
				!permittedGroup(file, field, label)
			) {
				report(node, "Use CheckboxField without a surrounding Field");
			}
		}
		ts.forEachChild(node, (child) => visit(child, field, label));
	}
	visit(source);
	return issues;
}

it("recognizes each regression even when a nested or conditional expression is used", () => {
	const sample = `<>
   <details className={cn("rounded",enabled && "md:space-y-3")} />
   <Field><input type="checkbox"/></Field>
   <Field><label><input type={"checkbox"}/>Duplicate</label></Field>
   <Field><CheckboxField /></Field>
   <Input placeholder={"00000000-0000-4000-8000-000000000000"}/>
 </>`;
	for (const file of ["any.tsx", liveStart, drmRow])
		expect(check(file, sample)).toHaveLength(5);
});

it("allows body spacing, standalone controls, and the two specific composite fields", () => {
	expect(
		check(
			"any.tsx",
			`<><details><summary>Options</summary><div className="space-y-3" /></details><CheckboxField /></>`,
		),
	).toEqual([]);
	const numeric = `<Field><Input type="number"/><label><input type="checkbox"/>{t("ui.neverReUploadNull")}</label></Field>`;
	const multi = `<Field label={t("wizard.spekeSystems")}>{values.map(id=><label><input type="checkbox" checked={row.systemIds.includes(id)}/></label>)}</Field>`;
	for (const [file, source] of [
		[liveStart, numeric],
		[drmRow, multi],
	] as const) {
		expect(check(file, source)).toEqual([]);
		expect(check("any.tsx", source)).toHaveLength(1);
	}
});

it("keeps direct disclosure spacing, checkbox labels and credential examples safe across web JSX", () => {
	const src = path.resolve(__dirname, "..");
	const issues: string[] = [];
	for (const file of readdirSync(src, { encoding: "utf8", recursive: true })) {
		if (
			!file.endsWith(".tsx") ||
			/(?:\.test|\.stories)\.tsx$/.test(file) ||
			file.startsWith("__tests__/")
		)
			continue;
		const text = readFileSync(path.join(src, file), "utf8");
		if (!/details|checkbox|CheckboxField|placeholder/.test(text)) continue;
		issues.push(...check(file.split(path.sep).join("/"), text));
	}
	expect(issues).toEqual([]);
});
