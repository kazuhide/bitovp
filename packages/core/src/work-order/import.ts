import { SaxesParser } from "saxes";
import { z } from "zod";

export const MAX_WORK_ORDER_BYTES = 256 * 1024;
export const MAX_WORK_ORDERS = 40;

export function isWorkOrderOutputSegment(segment: string) {
	return /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/u.test(segment);
}

const path = z
	.string()
	.max(250)
	.refine((selector) =>
		selector.startsWith("/")
			? /^(?:\/(?:[^/~\p{Cc}]|~[01])+){1,16}$/u.test(selector)
			: /^[\p{L}\p{N}_@#:-]+(?:\.[\p{L}\p{N}_@#:-]+){0,15}$/u.test(selector),
	);
const fields = z.strictObject({
	id: path,
	name: path.optional(),
	templateId: path.optional(),
	source: path.optional(),
	sources: z.record(z.string().min(1).max(100), path).optional(),
	outputPrefix: path.optional(),
	priority: path.optional(),
	durationSeconds: path.optional(),
	inputCodec: path.optional(),
	inputBitrateMbps: path.optional(),
	aisa: path.optional(),
});

export const workOrderMappingSchema = z.strictObject({
	version: z.literal(1),
	/** Path to repeating order elements or a JSON array. The empty path means the root. */
	orders: z.union([path, z.literal("")]),
	fields,
	priorityValues: z
		.record(z.string().min(1).max(40), z.number().int().min(0).max(100))
		.optional(),
	aisaValues: z.record(z.string().min(1).max(40), z.boolean()).optional(),
});

export type WorkOrderMapping = z.infer<typeof workOrderMappingSchema>;
export type WorkOrderFormat = "JSON" | "XML";
export type WorkOrder = {
	id: string;
	name: string;
	templateId: string;
	source?: string;
	sources: Record<string, string>;
	outputPrefix?: string;
	priority?: number;
	durationMs?: number;
	inputCodec?: string;
	inputBitrateMbps?: number;
	aisa: boolean;
};

const defaultFields: z.infer<typeof fields> = {
	id: "id",
	name: "name",
	templateId: "templateId",
	source: "source",
	outputPrefix: "outputPrefix",
	priority: "priority",
	durationSeconds: "durationSeconds",
	inputCodec: "inputCodec",
	inputBitrateMbps: "inputBitrateMbps",
	aisa: "aisa",
};

type DocumentValue = unknown;
const inexactJsonInteger = Symbol("inexact JSON integer");

function exactJsonInteger(value: number, source = String(value)) {
	if (!Number.isSafeInteger(value)) return false;
	if (source === String(value)) return true;
	// A rounded safe integer may still have had a nonzero fractional part.
	const [significand = "", exponent = "0"] = source.split(/[eE]/u);
	const fractionalDigits = significand.split(".")[1]?.length ?? 0;
	const scale = fractionalDigits - Number(exponent);
	return (
		scale <= 0 || /^0*$/u.test(significand.replace(/[-.]/gu, "").slice(-scale))
	);
}

function markInexactJsonIntegers(
	_key: string,
	value: DocumentValue,
	context?: { source?: string },
) {
	return typeof value === "number" && !exactJsonInteger(value, context?.source)
		? { [inexactJsonInteger]: value }
		: value;
}

type XmlFrame = {
	name: string;
	attributes: Record<string, string>;
	children: Map<string, DocumentValue[]>;
	text: string[];
};

export class WorkOrderImportError extends Error {
	constructor(
		readonly code: string,
		readonly row?: number,
		readonly field?: string,
		readonly duplicate?: { id: string; firstRow: number },
		readonly orderCount?: number,
	) {
		super(code);
	}
}

function xmlDocument(text: string): DocumentValue {
	const root = new Map<string, DocumentValue[]>();
	const stack: XmlFrame[] = [];
	let elements = 0;
	const parser = new SaxesParser();
	parser.on("doctype", () => {
		throw new WorkOrderImportError("XML_DTD_DISABLED");
	});
	parser.on("opentag", (tag) => {
		elements++;
		if (elements > 12_000 || stack.length >= 32)
			throw new WorkOrderImportError("XML_TOO_COMPLEX");
		stack.push({
			name: tag.name,
			children: new Map(),
			attributes: tag.attributes,
			text: [],
		});
	});
	const addText = (text: string) => stack.at(-1)?.text.push(text);
	parser.on("text", addText);
	parser.on("cdata", addText);
	parser.on("closetag", () => {
		const frame = stack.pop();
		if (!frame) throw new WorkOrderImportError("INVALID_XML");
		const value = frame.text.join("").trim();
		const hasStructure =
			frame.children.size > 0 || Object.keys(frame.attributes).length > 0;
		const node = hasStructure
			? Object.fromEntries([
					...frame.children,
					...Object.entries(frame.attributes).map(([key, value]) => [
						`@${key}`,
						value,
					]),
					["#text", value],
				])
			: value;
		const parent = stack.at(-1)?.children ?? root;
		const siblings = parent.get(frame.name) ?? [];
		siblings.push(node);
		parent.set(frame.name, siblings);
	});
	try {
		parser.write(text).close();
	} catch (error) {
		if (error instanceof WorkOrderImportError) throw error;
		throw new WorkOrderImportError("INVALID_XML");
	}
	return Object.fromEntries(root);
}

function flattenArray(values: DocumentValue[]): DocumentValue[] {
	return values.flatMap((value) => (Array.isArray(value) ? value : [value]));
}

function select(raw: DocumentValue, path: string): DocumentValue[] {
	let values = [raw];
	const segments = path.startsWith("/")
		? path
				.slice(1)
				.split("/")
				.map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"))
		: path === ""
			? []
			: path.split(".");
	for (const segment of segments) {
		values = flattenArray(values).flatMap((value) => {
			if (!value || typeof value !== "object" || !Object.hasOwn(value, segment))
				return [];
			return [(value as Record<string, DocumentValue>)[segment]];
		});
	}
	return flattenArray(values);
}

function stringValue(
	raw: DocumentValue,
	selector: string | undefined,
	row: number,
	field: string,
	limit: number,
) {
	if (selector === undefined) return undefined;
	const values = select(raw, selector).filter((value) => value != null);
	if (values.length === 0) return undefined;
	if (values.length !== 1)
		throw new WorkOrderImportError("NON_SCALAR_FIELD", row, field);
	const selected = values[0];
	const inexactNumber =
		selected !== null &&
		typeof selected === "object" &&
		inexactJsonInteger in selected;
	if (field === "id" && inexactNumber)
		throw new WorkOrderImportError("INVALID_FIELD", row, field);
	const value = inexactNumber ? selected[inexactJsonInteger] : selected;
	if (
		typeof value !== "string" &&
		typeof value !== "number" &&
		typeof value !== "boolean"
	)
		throw new WorkOrderImportError("NON_SCALAR_FIELD", row, field);
	const text = String(value).trim();
	if (text.length > limit || /\p{Cc}/u.test(text))
		throw new WorkOrderImportError("INVALID_FIELD", row, field);
	return text || undefined;
}

function numberField(
	text: string | undefined,
	row: number,
	field: string,
	maximum: number,
	positive = false,
) {
	if (text === undefined) return undefined;
	const value = Number(text);
	if (
		!/^\d+(?:\.\d{1,3})?$/u.test(text) ||
		!Number.isFinite(value) ||
		value > maximum ||
		(positive && value <= 0)
	)
		throw new WorkOrderImportError("INVALID_FIELD", row, field);
	return value;
}

function aisaFlag(value: string | undefined, row: number) {
	if (value === undefined || /^(false|0)$/iu.test(value)) return false;
	if (/^(true|1)$/iu.test(value)) return true;
	throw new WorkOrderImportError("INVALID_FIELD", row, "aisa");
}

function parseOrder(
	data: DocumentValue,
	mapping: WorkOrderMapping,
	row: number,
	defaultTemplateId: string | undefined,
): WorkOrder {
	const { fields } = mapping;
	const scalar = (
		field: Exclude<keyof typeof fields, "sources">,
		max: number,
	) => stringValue(data, fields[field], row, field, max);
	const id = scalar("id", 80);
	if (!id || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(id))
		throw new WorkOrderImportError("INVALID_FIELD", row, "id");
	const template = z
		.uuid()
		.safeParse(scalar("templateId", 36) ?? defaultTemplateId);
	if (!template.success)
		throw new WorkOrderImportError("INVALID_FIELD", row, "templateId");
	const source = scalar("source", 2048);
	const sources = Object.fromEntries(
		Object.entries(fields.sources ?? {}).flatMap(([siteId, selector]) => {
			const value = stringValue(data, selector, row, "sources", 2048);
			return value ? [[siteId, value]] : [];
		}),
	);
	if (!source && Object.keys(sources).length === 0)
		throw new WorkOrderImportError("INVALID_FIELD", row, "source");
	const outputPrefix = scalar("outputPrefix", 300);
	if (outputPrefix && !outputPrefix.split("/").every(isWorkOrderOutputSegment))
		throw new WorkOrderImportError("INVALID_FIELD", row, "outputPrefix");
	const priorityText = scalar("priority", 40);
	const priority =
		priorityText &&
		mapping.priorityValues &&
		Object.hasOwn(mapping.priorityValues, priorityText)
			? mapping.priorityValues[priorityText]
			: numberField(priorityText, row, "priority", 100);
	if (priority !== undefined && !Number.isInteger(priority))
		throw new WorkOrderImportError("INVALID_FIELD", row, "priority");
	const duration = numberField(
		scalar("durationSeconds", 20),
		row,
		"durationSeconds",
		604800,
		true,
	);
	const aisaText = scalar("aisa", 40);
	const aisa =
		aisaText &&
		mapping.aisaValues &&
		Object.hasOwn(mapping.aisaValues, aisaText)
			? (mapping.aisaValues[aisaText] ?? false)
			: aisaFlag(aisaText, row);
	return {
		id,
		name: scalar("name", 200) ?? id,
		templateId: template.data.toLowerCase(),
		source,
		sources,
		outputPrefix,
		priority,
		durationMs:
			duration === undefined ? undefined : Math.round(1000 * duration),
		inputCodec: scalar("inputCodec", 40),
		inputBitrateMbps: numberField(
			scalar("inputBitrateMbps", 20),
			row,
			"inputBitrateMbps",
			100_000,
		),
		aisa,
	};
}

type ImportInput = {
	format: WorkOrderFormat;
	document: string;
	mapping?: WorkOrderMapping;
	defaultTemplateId?: string;
};
function selectOrderRows({ format, document, mapping }: ImportInput) {
	if (new TextEncoder().encode(document).length > MAX_WORK_ORDER_BYTES)
		throw new WorkOrderImportError("DOCUMENT_TOO_LARGE");
	let parsed: DocumentValue;
	if (format === "XML") {
		parsed = xmlDocument(document);
	} else {
		try {
			parsed = JSON.parse(document, markInexactJsonIntegers);
		} catch {
			throw new WorkOrderImportError("INVALID_JSON");
		}
	}
	const orders =
		format === "XML"
			? select(parsed, "workOrders.order").length
				? "workOrders.order"
				: "workOrder"
			: parsed && typeof parsed === "object" && Object.hasOwn(parsed, "orders")
				? "orders"
				: "";
	const profile = mapping ?? { version: 1, orders, fields: defaultFields };
	return { rows: select(parsed, profile.orders), profile };
}

/** Non-authoritative count for the file picker. Validation stays on the server. */
export function workOrderRowCount(input: ImportInput) {
	try {
		return selectOrderRows(input).rows.length;
	} catch {
		return null;
	}
}

/** Profiles bind field names only. Incoming data never supplies executable rules or credentials. */
export function importWorkOrders(input: ImportInput): WorkOrder[] {
	const { defaultTemplateId } = input;
	const { rows, profile } = selectOrderRows(input);
	if (rows.length === 0 || rows.length > MAX_WORK_ORDERS)
		throw new WorkOrderImportError(
			"ORDER_COUNT",
			undefined,
			undefined,
			undefined,
			rows.length,
		);
	const ids = new Map<string, number>();
	return rows.map((raw, index) => {
		const row = parseOrder(raw, profile, index + 1, defaultTemplateId);
		const firstRow = ids.get(row.id);
		if (firstRow !== undefined)
			throw new WorkOrderImportError("DUPLICATE_ORDER", index + 1, "id", {
				id: row.id,
				firstRow,
			});
		ids.set(row.id, index + 1);
		return row;
	});
}
