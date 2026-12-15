import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	DELETE as removeVod,
	POST as verifyVodRemoval,
	GET as vod,
} from "@/app/api/encoding-jobs/[id]/resources/route";
import { GET as live } from "@/app/api/live-channels/[id]/runs/[runId]/resources/route";
import { auditedOperationCases } from "../../../../../../scripts/api-coverage-test-cases";
import diagnosticContracts from "./__fixtures__/diagnostic-contracts.json";
import encodingChildren from "./__fixtures__/encoding-children.json";
import { resourceFixture } from "./__fixtures__/journal";
import manifestChildren from "./__fixtures__/manifest-children.json";
import children from "./__fixtures__/muxing-children.json";
import parentContracts from "./__fixtures__/sdk-contracts.json";
import streamChildren from "./__fixtures__/stream-children.json";

const { job, run, access } = vi.hoisted(() => ({
	job: vi.fn(),
	run: vi.fn(),
	access: vi.fn(),
}));
vi.mock("../context", () => ({
	getServerContext: async () => ({
		tenant: { role: "OPERATOR", isImpersonating: false },
		prisma: {
			encodingJob: { findUnique: job },
			liveChannelRun: { findFirst: run },
			encodingResourceRemoval: { findMany: async () => [] },
		},
		bitmovinAccounts: { revealForEncoding: access },
	}),
}));
const transport = vi.fn();
const jobId = randomUUID(),
	channelId = randomUUID(),
	runId = randomUUID(),
	upstream = randomUUID(),
	account = randomUUID(),
	version = randomUUID(),
	childId = randomUUID();
const req = (view: string, collection: string, id?: string, offset = 0) => {
	const q = new URLSearchParams({
		step: "selected",
		attempt: "0",
		collection,
		view,
		offset: String(offset),
	});
	if (id) q.set("childId", id);
	return new Request(`http://fixture.invalid/resources?${q}`);
};
const ask = (req: Request, viaLive = false) =>
	viaLive
		? live(req, { params: Promise.resolve({ id: channelId, runId }) })
		: vod(req, { params: Promise.resolve({ id: jobId }) });
function parentContract(kind: string, protectedVariant?: string) {
	if (kind === "CREATE_ENCODING")
		return {
			kind,
			parents: {},
			detail: "/encoding/encodings/{encoding_id}",
		};
	const parent = parentContracts.find(
		(x) => x.kind === kind && x.protectedVariant === protectedVariant,
	);
	if (!parent) throw new Error("Missing recorded resource fixture");
	return parent;
}
function seed(kind: string, parentPath?: string, protectedVariant?: string) {
	const parent = parentContract(kind, protectedVariant);
	const f = resourceFixture(
		{ ...parent, detail: parentPath ?? parent.detail },
		account,
		version,
	);
	const row = {
		plan: {},
		status: "FINISHED",
		stepLog: f.steps,
		bitmovinAccountId: account,
		createdAt: new Date(100),
	};
	job.mockResolvedValue(row);
	run.mockResolvedValue({ ...row, liveChannel: row });
	return f;
}
beforeEach(() => {
	vi.clearAllMocks();
	vi.stubGlobal("fetch", transport);
	access.mockResolvedValue({
		apiKey: "fixture",
		resourceScopeVersion: version,
		resourceScopeSince: new Date(0),
		tenantOrgId: upstream,
	});
});
afterEach(() => vi.unstubAllGlobals());
const result = (value: unknown) =>
	Response.json({ status: "SUCCESS", data: { result: value } });
const model = {
	id: childId,
	name: "muxing child",
	key: "PRIVATE_TEST_VALUE",
	kid: "PRIVATE_TEST_VALUE",
	iv: "PRIVATE_TEST_VALUE",
	customData: { embedded: "PRIVATE_TEST_VALUE" },
	bytes: "PRIVATE_TEST_VALUE",
	text: "PRIVATE_TEST_VALUE",
	data: "PRIVATE_TEST_VALUE",
	license: "PRIVATE_TEST_VALUE",
	filename: "PRIVATE_TEST_VALUE",
	description: "PRIVATE_TEST_VALUE",
	input: { inputPath: "PRIVATE_TEST_VALUE" },
	type: "WIDEVINE",
};

type DiagnosticContract = {
	sdkMethod: string;
	path: string;
	kind: string;
	view: string;
	diagnostic?: string;
	collection?: string;
	listPath?: string;
	member?: object;
	offset?: number;
	paged?: boolean;
	live?: boolean;
	raw: unknown;
	expected: unknown;
};

function diagnosticRequest(spec: DiagnosticContract) {
	const params = new URLSearchParams({
		step: "selected",
		attempt: "0",
		view: spec.view,
		offset: String(spec.offset ?? 0),
	});
	if (spec.collection) params.set("collection", spec.collection);
	if (spec.listPath) params.set("childId", childId);
	if (spec.diagnostic) params.set("diagnostic", spec.diagnostic);
	return new Request(`http://fixture.invalid/resources?${params}`);
}

function contractPath(
	path: string,
	kind: string,
	fixture: ReturnType<typeof seed>,
) {
	const contract = parentContract(kind);
	const ownerParam = contract.detail.match(/\{([^}]+)\}$/)?.[1];
	const ownerParameters: Record<string, string | undefined> = contract.parents;
	return (
		"/v1" +
		path.replace(/\{([^}]+)\}/g, (_match, key: string) => {
			if (key === ownerParam) return fixture.id;
			const ref = ownerParameters[key];
			if (!ref) return childId;
			const parent = fixture.steps.find((s) => s.step === `source:${ref}`);
			if (!parent?.resourceId) throw new Error("Missing fixture scope");
			return parent.resourceId;
		})
	);
}

function resolveFixture(
	value: unknown,
	fixture: ReturnType<typeof seed>,
): unknown {
	if (value === "$child") return childId;
	if (value === "$job") return jobId;
	if (value === "$selected") return fixture.id;
	if (value === "$other" || value === "$input") return randomUUID();
	if (Array.isArray(value))
		return value.map((item) => resolveFixture(item, fixture));
	if (value && typeof value === "object")
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [
				key,
				resolveFixture(item, fixture),
			]),
		);
	return value;
}

it.each(
	auditedOperationCases(
		import.meta.url,
		"recorded-job-diagnostics",
		diagnosticContracts as readonly DiagnosticContract[],
		(spec) => [`GET ${spec.path}`],
	),
)("reads the documented recorded diagnostic $sdkMethod", async (spec) => {
	const fixture = seed(spec.kind);
	const list = spec.listPath && contractPath(spec.listPath, spec.kind, fixture);
	const detail = contractPath(spec.path, spec.kind, fixture);
	const requests: string[] = [];
	const offset = spec.offset ?? 0;
	transport.mockReset();
	transport.mockImplementation(async (url: URL | string, init: RequestInit) => {
		const address = new URL(url);
		requests.push(address.pathname);
		const headers = new Headers(init.headers);
		expect(headers.get("X-Tenant-Org-Id")).toBe(upstream);
		expect(headers.get("X-Api-Key")).toBe("fixture");
		expect(init.method?.toUpperCase()).toBe("GET");
		if (address.pathname === list) {
			expect(address.searchParams.get("offset")).toBe(String(offset));
			expect(address.searchParams.get("limit")).toBe("25");
			return result({
				items: [
					{ id: childId, ...(resolveFixture(spec.member, fixture) as object) },
				],
				offset,
				totalCount: offset + 1,
			});
		}
		expect(address.pathname).toBe(detail);
		if (spec.paged) {
			expect(address.searchParams.get("offset")).toBe(String(offset));
			expect(address.searchParams.get("limit")).toBe("25");
		} else {
			expect(address.search).toBe("");
		}
		return result(resolveFixture(spec.raw, fixture));
	});
	const response = await ask(diagnosticRequest(spec), spec.live);
	const body: unknown = await response.json();
	expect(response.status).toBe(200);
	expect(body).toEqual(resolveFixture(spec.expected, fixture));
	expect(JSON.stringify(body)).not.toContain("PRIVATE_TEST_VALUE");
	expect(requests).toEqual(list ? [list, detail] : [detail]);
});

it("does not fetch recorded diagnostics after a resource-scope change", async () => {
	seed("CREATE_STREAM");
	access.mockResolvedValueOnce({
		apiKey: "fixture",
		resourceScopeVersion: randomUUID(),
		resourceScopeSince: new Date(0),
	});
	const response = await ask(
		new Request(
			"http://fixture.invalid/resources?step=selected&attempt=0&view=diagnostic&diagnostic=input",
		),
	);
	expect(response.status).toBe(409);
	expect(transport).not.toHaveBeenCalled();
});

it("omits the VOD start diagnostic for a recorded Live encoding", async () => {
	seed("CREATE_ENCODING");
	const index = await ask(
		new Request("http://fixture.invalid/resources"),
		true,
	);
	const body = await index.json();
	const request = new Request(
		"http://fixture.invalid/resources?step=selected&attempt=0&view=diagnostic&diagnostic=start",
	);
	const response = await ask(request, true);
	expect(index.status).toBe(200);
	expect(body.resources[0].diagnostics).toContainEqual(
		expect.objectContaining({ key: "nielsen" }),
	);
	expect(body.resources[0].diagnostics).toContainEqual(
		expect.objectContaining({ key: "kantar" }),
	);
	expect(body.resources[0].diagnostics).not.toContainEqual(
		expect.objectContaining({ key: "start" }),
	);
	expect(response.status).toBe(400);
	expect(transport).not.toHaveBeenCalled();
});

it("rejects duplicate diagnostic selectors before fetching anything", async () => {
	seed("CREATE_ENCODING");
	const response = await ask(
		new Request(
			"http://fixture.invalid/resources?step=selected&attempt=0&view=diagnostic&diagnostic=start&diagnostic=template",
		),
	);
	expect(response.status).toBe(400);
	expect(transport).not.toHaveBeenCalled();
});

it("only reads child diagnostics after an exact page membership check", async () => {
	seed("CREATE_ENCODING");
	transport.mockResolvedValueOnce(
		result({
			items: [{ id: randomUUID(), type: "FMP4" }],
			offset: 0,
			totalCount: 1,
		}),
	);
	const response = await ask(
		new Request(
			`http://fixture.invalid/resources?step=selected&attempt=0&view=childDiagnostic&diagnostic=type&collection=muxings&childId=${childId}`,
		),
	);
	expect(response.status).toBe(409);
	expect(transport).toHaveBeenCalledTimes(1);
});

it.each([
	["CREATE_MANIFEST_DASH", "HLS"],
	["CREATE_MANIFEST_SMOOTH", "DASH"],
	["CREATE_DASH_ADAPTATION_SET_VIDEO", "AUDIO"],
	["CREATE_DASH_REPRESENTATION_CMAF", "FMP4"],
	["CREATE_HLS_AUDIO_MEDIA", "VIDEO"],
])("rejects a provider type that conflicts with the recorded %s kind", async (kind, type) => {
	const fixture = seed(kind);
	transport.mockResolvedValueOnce(result({ id: fixture.id, type }));
	const response = await ask(
		new Request(
			"http://fixture.invalid/resources?step=selected&attempt=0&view=diagnostic&diagnostic=type",
		),
	);
	expect(response.status).toBe(502);
	expect(transport).toHaveBeenCalledTimes(1);
});

it.each([
	["muxings", "FMP4", "WEBM"],
	["inputStreams", "INGEST", "CONCATENATION"],
])("rejects a provider %s type that conflicts with its visible page row", async (collection, listedType, type) => {
	seed("CREATE_ENCODING");
	transport
		.mockResolvedValueOnce(
			result({
				items: [{ id: childId, type: listedType }],
				offset: 0,
				totalCount: 1,
			}),
		)
		.mockResolvedValueOnce(result({ id: childId, type }));
	const response = await ask(
		new Request(
			`http://fixture.invalid/resources?step=selected&attempt=0&view=childDiagnostic&diagnostic=type&collection=${collection}&childId=${childId}`,
		),
	);
	expect(response.status).toBe(502);
	expect(transport).toHaveBeenCalledTimes(2);
});

it.each([
	["CREATE_DASH_REPRESENTATION_FMP4", "fmp4-rep", "DRM_FMP4", "FMP4"],
	["CREATE_DASH_REPRESENTATION_MP4", "mp4-rep", "DRM_MP4", "MP4"],
])("checks the DRM subtype of a recorded %s representation", async (kind, variant, type, clearType) => {
	const fixture = seed(kind, undefined, variant);
	const path = `${fixture.expected.replace(/\/(fmp4|mp4)\/drm\//, "/")}/type`;
	transport
		.mockImplementationOnce(async (url: string) => {
			expect(new URL(url).pathname).toBe(path);
			return result({ id: fixture.id, type });
		})
		.mockResolvedValueOnce(result({ id: fixture.id, type: clearType }));
	const request = new Request(
		"http://fixture.invalid/resources?step=selected&attempt=0&view=diagnostic&diagnostic=type",
	);
	const response = await ask(request);
	const wrong = await ask(request);
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ fields: { type } });
	expect(wrong.status).toBe(502);
	expect(transport).toHaveBeenCalledTimes(2);
});

it.each(
	(diagnosticContracts as readonly DiagnosticContract[]).filter(
		(spec) => spec.diagnostic === "information",
	),
)("keeps the other output metrics when $collection has no bitrate", async (spec) => {
	seed(spec.kind);
	transport
		.mockResolvedValueOnce(result({ items: [{ id: childId }], totalCount: 1 }))
		.mockResolvedValueOnce(
			result({
				fileSize: 1024,
				containerBitrate: null,
				duration: 3,
				audioTracks: [{ codec: "PRIVATE_TEST_VALUE" }],
			}),
		);
	const response = await ask(diagnosticRequest(spec), spec.live);
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({
		fields: { fileSizeBytes: 1024, durationSeconds: 3, audioTrackCount: 1 },
	});
	expect(transport).toHaveBeenCalledTimes(2);
});

it.each([
	"ERROR",
	undefined,
])("rejects a child list envelope with status %s before later reads", async (status) => {
	seed("CREATE_ENCODING");
	transport.mockResolvedValueOnce(
		Response.json({
			status,
			data: {
				result: { items: [{ id: childId, type: "FMP4" }], totalCount: 1 },
			},
		}),
	);
	const response = await ask(
		new Request(
			`http://fixture.invalid/resources?step=selected&attempt=0&view=childDiagnostic&diagnostic=type&collection=muxings&childId=${childId}`,
		),
	);
	expect(response.status).toBe(502);
	expect(transport).toHaveBeenCalledTimes(1);
});

it("limits DNS mapping diagnostics to live runs and rejects a conflicting encoding association", async () => {
	const fixture = seed("CREATE_ENCODING");
	const diagnostic = req("childDetail", "dnsMappings", childId);
	const reply = await ask(diagnostic);
	expect(reply.status).toBe(400);
	expect(transport).not.toHaveBeenCalled();
	transport.mockResolvedValueOnce(
		result({
			items: [{ id: childId, encodingId: fixture.id }],
			offset: 0,
			totalCount: 1,
		}),
	);
	transport.mockResolvedValueOnce(
		result({
			id: childId,
			encodingId: randomUUID(),
			hostname: "PRIVATE_TEST_VALUE",
		}),
	);
	const denied = await ask(diagnostic, true);
	expect(denied.status).toBe(502);
	expect(await denied.text()).not.toContain("PRIVATE_TEST_VALUE");
	expect(transport).toHaveBeenCalledTimes(2);
});

it("rejects noncanonical diagnostic response envelopes and conflicting singleton IDs", async () => {
	seed("CREATE_ENCODING");
	const diagnostic = new Request(
		"http://fixture.invalid/resources?step=selected&attempt=0&view=diagnostic&diagnostic=start",
	);
	transport.mockResolvedValueOnce(
		Response.json({
			status: "ERROR",
			data: {
				result: { encodingMode: "STANDARD", private: "PRIVATE_TEST_VALUE" },
			},
		}),
	);
	const envelope = await ask(diagnostic);
	expect(envelope.status).toBe(502);
	expect(await envelope.text()).not.toContain("PRIVATE_TEST_VALUE");
	transport.mockResolvedValueOnce(
		result({ id: randomUUID(), encodingMode: "STANDARD" }),
	);
	expect((await ask(diagnostic)).status).toBe(502);
});

it("rejects provider PSNR pagination that contradicts the requested window", async () => {
	seed("CREATE_STREAM");
	transport.mockResolvedValueOnce(
		result({
			offset: 0,
			totalCount: 26,
			items: [{ timeSpan: { from: 30, to: 40 }, psnr: 34 }],
		}),
	);
	const request = new Request(
		"http://fixture.invalid/resources?step=selected&attempt=0&view=diagnostic&diagnostic=psnr&offset=25",
	);
	expect((await ask(request)).status).toBe(502);
});

it("shows manifest totals only for formats reported by every output", async () => {
	seed("CREATE_ENCODING");
	transport.mockResolvedValueOnce(
		result([
			{ paths: { dashManifests: [{}], hlsManifests: [] } },
			{ paths: { hlsManifests: [] } },
		]),
	);
	const response = await ask(
		new Request(
			"http://fixture.invalid/resources?step=selected&attempt=0&view=diagnostic&diagnostic=outputPaths",
		),
	);
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({
		fields: { outputCount: 2, hlsManifestCount: 0 },
	});
});

it("rejects metadata claiming a different recorded resource", async () => {
	seed("CREATE_THUMBNAIL");
	transport.mockResolvedValueOnce(
		result({ id: randomUUID(), customData: { token: "PRIVATE_TEST_VALUE" } }),
	);
	const response = await ask(
		new Request(
			"http://fixture.invalid/resources?step=selected&attempt=0&view=customData",
		),
	);
	expect(response.status).toBe(502);
	expect(await response.text()).not.toContain("PRIVATE_TEST_VALUE");
});

type RelatedCase = {
	kind: string;
	collection: string;
	parentPath?: string;
	list: string;
	get?: string;
	model?: object;
	fields?: Partial<Record<string, string | boolean | number>>;
};
const newChildren: RelatedCase[] = [
	...encodingChildren,
	...manifestChildren,
	...streamChildren,
];

it.each(
	auditedOperationCases(
		import.meta.url,
		"recorded-child-reads",
		newChildren,
		(spec) => {
			const prefix = spec.parentPath ?? parentContract(spec.kind).detail;
			return [spec.list, spec.get].flatMap((path) =>
				path ? [`GET ${prefix}/${path}`] : [],
			);
		},
	),
)("inspects the documented child transport for $kind $collection", async (spec) => {
	const parent = seed(spec.kind, spec.parentPath);
	const list = `${parent.expected}/${spec.list}`;
	const detail =
		spec.get && `${parent.expected}/${spec.get.replace(/\{[^}]+\}/g, childId)}`;
	const expected = { id: childId, ...spec.fields };
	const item = {
		...model,
		name: undefined,
		type: undefined,
		...spec.fields,
		...spec.model,
	};
	const paths: string[] = [];
	transport.mockImplementation(async (url: string, init: RequestInit) => {
		const address = new URL(url);
		paths.push(address.pathname);
		expect(new Headers(init.headers).get("X-Tenant-Org-Id")).toBe(upstream);
		expect(init.method?.toUpperCase()).toBe("GET");
		if (address.pathname === list) {
			expect(address.searchParams.get("offset")).toBe("25");
			expect(address.searchParams.get("limit")).toBe("25");
			return result({ items: [item], offset: 25, totalCount: 26 });
		}
		if (address.pathname === detail) return result(item);
		throw new Error("Unexpected provider path");
	});
	const index = await (
		await ask(new Request("http://fixture.invalid/resources"))
	).json();
	expect(index.resources.at(-1)?.childCollections).toContainEqual(
		expect.objectContaining({ key: spec.collection, hasDetail: !!spec.get }),
	);
	expect(transport).not.toHaveBeenCalled();
	const page = await ask(req("children", spec.collection, undefined, 25));
	expect(page.status).toBe(200);
	expect(await page.json()).toEqual({
		items: [expected],
		total: 26,
		available: 26,
		offset: 25,
	});
	if (detail) {
		const response = await ask(
			req("childDetail", spec.collection, childId, 25),
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ fields: expected });
	}
	expect(paths).toEqual(detail ? [list, list, detail] : [list]);
});

it("inspects packed audio AES through its exact child SDK paths without exposing metadata", async () => {
	const parent = seed("CREATE_MUXING_PACKED_AUDIO");
	const collection = "drm.aes";
	const list = `${parent.expected}/drm/aes`;
	const detail = `${list}/${childId}`;
	const paths: string[] = [];
	transport.mockImplementation(async (url: string, init: RequestInit) => {
		const address = new URL(url);
		paths.push(address.pathname);
		expect(init.method).toBe("GET");
		expect(new Headers(init.headers).get("X-Tenant-Org-Id")).toBe(upstream);
		const item = { ...model, type: "AES", method: "AES_128" };
		if (address.pathname === list) {
			expect(Object.fromEntries(address.searchParams)).toEqual({
				offset: "0",
				limit: "25",
			});
			return result({ items: [item], totalCount: 1, offset: 0 });
		}
		if (address.pathname === detail) return result(item);
		expect(address.pathname).toBe(`${detail}/customData`);
		return result({ id: childId, customData: item.customData });
	});
	const projection = { id: childId, type: "AES", method: "AES_128" };
	expect(await (await ask(req("children", collection))).json()).toEqual({
		items: [projection],
		total: 1,
		available: 1,
		offset: 0,
	});
	expect(
		await (await ask(req("childDetail", collection, childId))).json(),
	).toEqual({
		fields: projection,
	});
	expect(
		await (await ask(req("childMetadata", collection, childId))).json(),
	).toEqual({
		fields: { keyCount: 1, executionStamp: false },
	});
	expect(paths).toEqual([list, list, detail, list, `${detail}/customData`]);
});

it("reads the recorded encoding root without making it removable", async () => {
	const parent = seed("CREATE_ENCODING");
	const index = await (
		await ask(new Request("http://fixture.invalid/resources"))
	).json();
	expect(index.canRemove).toBe(true);
	expect(index.resources).toMatchObject([{ id: parent.id, readOnly: true }]);
	for (const [method, handler] of [
		["DELETE", removeVod],
		["POST", verifyVodRemoval],
	] as const) {
		const response = await handler(
			new Request("http://fixture.invalid/resources", {
				method,
				body: JSON.stringify({
					step: "selected",
					attempt: 0,
					confirmResourceId: parent.id,
				}),
			}),
			{ params: Promise.resolve({ id: jobId }) },
		);
		expect(response.status).toBe(409);
	}
	expect(access).not.toHaveBeenCalled();
	expect(transport).not.toHaveBeenCalled();
	transport.mockImplementationOnce(async (url: string, init: RequestInit) => {
		expect(new URL(url).pathname).toBe(parent.expected);
		expect(init.method?.toUpperCase()).toBe("GET");
		expect(new Headers(init.headers).get("X-Tenant-Org-Id")).toBe(upstream);
		return result({ ...model, id: parent.id, type: "VOD", status: "FINISHED" });
	});
	const response = await ask(
		new Request("http://fixture.invalid/resources?step=selected&attempt=0"),
	);
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({
		fields: {
			id: parent.id,
			name: model.name,
			type: "VOD",
			status: "FINISHED",
		},
	});
});

it("does not read a child detail when unseen rows invalidate the provider list", async () => {
	seed("CREATE_MUXING_FMP4");
	const rows = Array.from({ length: 26 }, () => ({
		...model,
		id: randomUUID(),
	}));
	rows[0] = model;
	transport.mockResolvedValueOnce(result({ items: rows, totalCount: 26 }));
	expect((await ask(req("childDetail", "drm", childId, 25))).status).toBe(409);
	rows[25] = model;
	transport.mockResolvedValueOnce(
		result({
			items: [{ ...model, id: "../not-an-id" }, ...rows.slice(1)],
			totalCount: 26,
		}),
	);
	expect((await ask(req("childDetail", "drm", childId, 25))).status).toBe(502);
	transport.mockResolvedValueOnce(result({ items: rows, totalCount: 26 }));
	expect((await ask(req("childDetail", "drm", childId, 25))).status).toBe(502);
	expect(transport).toHaveBeenCalledTimes(3);
});

it("omits numeric and enum fields with invalid provider values", async () => {
	seed("CREATE_STREAM");
	transport.mockResolvedValueOnce(
		result({
			items: [
				{
					...model,
					width: "PRIVATE_TEST_VALUE",
					aspectMode: "PRIVATE_TEST_VALUE",
				},
			],
			totalCount: 1,
		}),
	);
	const response = await ask(req("children", "bif"));
	expect(response.status).toBe(200);
	const data = await response.json();
	expect(data).toMatchObject({ items: [{ id: childId }] });
	expect(JSON.stringify(data)).not.toContain("PRIVATE_TEST_VALUE");
});

it.each([
	["CREATE_ENCODING", "muxings"],
	["CREATE_STREAM", "bif"],
	["CREATE_DASH_ADAPTATION_SET_VIDEO", "representations"],
])("refuses invalid recorded IDs before reading %s children", async (kind, collection) => {
	const f = seed(kind);
	const first = f.steps[0];
	if (!first?.resourceId) throw new Error("Fixture is missing a resource ID");
	const previous = first.resourceId;
	const invalid = "invalid/resource-id";
	first.resourceId = invalid;
	for (const step of f.steps) {
		const request = step.request;
		if (!request || typeof request !== "object" || !("refs" in request))
			continue;
		const refs = request.refs;
		if (!refs || typeof refs !== "object" || Array.isArray(refs)) continue;
		for (const [key, value] of Object.entries(refs)) {
			if (value === previous) Object.assign(refs, { [key]: invalid });
		}
	}
	const response = await ask(req("children", collection));
	expect(response.status).toBe(404);
	expect(access).not.toHaveBeenCalled();
	expect(transport).not.toHaveBeenCalled();
});

it("uses HLS custom-tag fields on list and detail", async () => {
	seed("CREATE_HLS_STREAM_INFO");
	const tag = {
		id: childId,
		positionMode: "FRAME",
		data: "PRIVATE_TEST_VALUE",
	};
	const page = { items: [tag], totalCount: 1, offset: 0 };
	transport
		.mockResolvedValueOnce(result(page))
		.mockResolvedValueOnce(result(page))
		.mockResolvedValueOnce(result(tag));
	const list = await ask(req("children", "customTags"));
	const detail = await ask(req("childDetail", "customTags", childId));
	expect(list.status).toBe(200);
	expect(detail.status).toBe(200);
	expect(await list.json()).toEqual({
		items: [{ id: childId }],
		total: 1,
		available: 1,
		offset: 0,
	});
	expect(await detail.json()).toEqual({ fields: { id: childId } });
});

it("omits free-form provider fields from generic HDR10+ stream inspection", async () => {
	seed("CREATE_ENCODING");
	const stream = {
		id: childId,
		type: "HDR10_PLUS",
		name: "PRIVATE_TEST_VALUE",
		description: "PRIVATE_TEST_VALUE",
		videoInputPath: "PRIVATE_TEST_VALUE",
		metadataInputPath: "PRIVATE_TEST_VALUE",
		customData: { secret: "PRIVATE_TEST_VALUE" },
	};
	const page = { items: [stream], totalCount: 1, offset: 0 };
	transport
		.mockResolvedValueOnce(result(page))
		.mockResolvedValueOnce(result(page))
		.mockResolvedValueOnce(result(stream));
	const list = await ask(req("children", "inputStreams"));
	const detail = await ask(req("childDetail", "inputStreams", childId));
	const fields = { id: childId, type: "HDR10_PLUS" };
	expect(list.status).toBe(200);
	expect(detail.status).toBe(200);
	expect((await list.json()).items).toEqual([fields]);
	expect((await detail.json()).fields).toEqual(fields);
});

it.each([
	{
		kind: "CREATE_ENCODING",
		collection: "muxings.mp3",
		key: "type",
		value: "MP3",
		wrong: "FMP4",
	},
	{
		kind: "CREATE_ENCODING",
		collection: "sidecars.webvtt",
		key: "type",
		value: "WEB_VTT",
		wrong: "UNSUPPORTED_TYPE",
	},
	{
		kind: "CREATE_DASH_REPRESENTATION_CMAF",
		collection: "contentProtection",
		key: "typeDiscriminator",
		value: "CONTENT_PROTECTION",
		wrong: "FMP4",
	},
])("checks the $collection discriminator before SDK mapping", async ({
	kind,
	collection,
	key,
	value,
	wrong,
}) => {
	seed(kind);
	const item = { id: childId };
	const valid = { items: [item], totalCount: 1 };
	const invalid = { id: childId, [key]: wrong };
	transport.mockResolvedValueOnce(result({ items: [invalid], totalCount: 1 }));
	expect((await ask(req("childDetail", collection, childId))).status).toBe(502);
	expect(transport).toHaveBeenCalledTimes(1);
	transport
		.mockResolvedValueOnce(result(valid))
		.mockResolvedValueOnce(result(invalid));
	expect((await ask(req("childDetail", collection, childId))).status).toBe(502);
	expect(transport).toHaveBeenCalledTimes(3);
	transport
		.mockResolvedValueOnce(result(valid))
		.mockResolvedValueOnce(result(item));
	const compatible = await ask(req("childDetail", collection, childId));
	expect(compatible.status).toBe(200);
	expect(await compatible.json()).toEqual({
		fields: { id: childId, [key]: value },
	});
});

it.each(
	children,
)("inspects $kind $collection through its documented nested transport", async (spec) => {
	const parent = seed(spec.kind),
		paths: string[] = [];
	const list = `${parent.expected}/${spec.list}`;
	const expected = (path: string) =>
		`${parent.expected}/${path.replace(/\{[^}]+\}/g, childId)}`;
	const id3 = spec.collection.startsWith("id3");
	const item = {
		...model,
		type: id3 ? "FRAME_ID" : "WIDEVINE",
		...(id3 ? { positionMode: "TIME", time: 3 } : {}),
	};
	transport.mockImplementation(async (url: string, init: RequestInit) => {
		const address = new URL(url);
		paths.push(address.pathname);
		expect(new Headers(init.headers).get("X-Tenant-Org-Id")).toBe(upstream);
		expect(init.method?.toUpperCase()).toBe("GET");
		if (address.pathname === list) {
			expect(address.searchParams.get("limit")).toBe(
				spec.collection === "drm" ? null : "25",
			);
			return result({ items: [item], offset: 0, totalCount: 1 });
		}
		if (spec.get && address.pathname === expected(spec.get))
			return result(item);
		if (spec.metadata && address.pathname === expected(spec.metadata))
			return result({
				customData: { bitovp: { job: jobId }, secret: "PRIVATE_TEST_VALUE" },
			});
		throw new Error("Unexpected provider path");
	});
	const index = await (
		await ask(new Request("http://fixture.invalid/resources"))
	).json();
	expect(index.resources.at(-1).childCollections).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				key: spec.collection,
				hasDetail: !!spec.get,
				hasMetadata: !!spec.metadata,
			}),
		]),
	);
	expect(transport).not.toHaveBeenCalled();
	const page = await ask(req("children", spec.collection), id3);
	expect(page.status).toBe(200);
	const p = await page.json();
	expect(p).toMatchObject({
		items: [{ id: childId, name: "muxing child" }],
		total: 1,
	});
	expect(JSON.stringify(p)).not.toContain("PRIVATE_TEST_VALUE");
	const expectedPaths = [list];
	if (spec.get) {
		const response = await ask(
			req("childDetail", spec.collection, childId),
			true,
		);
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body.fields).toMatchObject({ id: childId });
		expect(JSON.stringify(body)).not.toContain("PRIVATE_TEST_VALUE");
		expectedPaths.push(list, expected(spec.get));
	}
	if (spec.metadata) {
		const response = await ask(req("childMetadata", spec.collection, childId));
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			fields: { keyCount: 2, executionStamp: true },
		});
		expectedPaths.push(list, expected(spec.metadata));
	}
	expect(paths).toEqual(expectedPaths);
});
it("refuses cross-parent, stale-account and out-of-page child requests", async () => {
	const f = seed("CREATE_MUXING_FMP4");
	expect((await ask(req("children", "id3.frameId"))).status).toBe(400);
	expect(
		(await ask(req("childDetail", "drm.widevine", "../other"))).status,
	).toBe(400);
	access.mockResolvedValueOnce(null);
	expect((await ask(req("children", "drm.widevine"))).status).toBe(409);
	run.mockResolvedValueOnce(null);
	expect(
		(await ask(req("childDetail", "drm.widevine", childId), true)).status,
	).toBe(404);
	expect(transport).not.toHaveBeenCalled();
	transport.mockResolvedValue(
		result({ items: [], totalCount: 25, offset: 25 }),
	);
	expect(
		(await ask(req("childMetadata", "drm.widevine", childId, 25))).status,
	).toBe(409);
	expect(transport).toHaveBeenCalledTimes(1);
	expect(new URL(String(transport.mock.calls.at(0)?.[0])).pathname).toBe(
		`${f.expected}/drm/widevine`,
	);
});
it("rejects partial lists and wrong detail identity before revealing fields", async () => {
	seed("CREATE_MUXING_FMP4");
	transport.mockResolvedValueOnce(
		result({ items: [model], totalCount: 5, offset: 0 }),
	);
	expect((await ask(req("children", "drm.widevine"))).status).toBe(502);
	transport.mockResolvedValueOnce(
		result({ items: [model], totalCount: 1, offset: 0 }),
	);
	transport.mockResolvedValueOnce(result({ ...model, id: randomUUID() }));
	expect((await ask(req("childDetail", "drm.widevine", childId))).status).toBe(
		502,
	);
});

it("rejects a recorded encoding parent from a different credential generation, including a legacy child", async () => {
	const f = seed("CREATE_MUXING_FMP4");
	const parent = f.steps[0],
		child = f.steps.at(-1);
	if (!parent || !child) throw new Error("Fixture is missing its encoding");
	parent.resourceAccount = { id: account, version: randomUUID() };
	expect((await ask(req("children", "drm.widevine"))).status).toBe(409);
	delete child.resourceAccount;
	expect((await ask(req("children", "drm.widevine"))).status).toBe(409);
	expect(transport).not.toHaveBeenCalled();
});
it("returns only the available DRM prefix and pages through complete unfiltered results locally", async () => {
	seed("CREATE_MUXING_FMP4");
	const rows = Array.from({ length: 26 }, () => ({
		...model,
		id: randomUUID(),
	}));
	transport.mockResolvedValueOnce(
		result({ items: rows.slice(0, 2), totalCount: 93, offset: 0 }),
	);
	const prefix = await (await ask(req("children", "drm"))).json();
	expect(prefix).toMatchObject({
		total: 93,
		available: 2,
		items: [{ type: "WIDEVINE" }, { type: "WIDEVINE" }],
	});
	transport.mockResolvedValueOnce(result({ items: rows, totalCount: 26 }));
	const second = await (
		await ask(req("children", "drm", undefined, 25))
	).json();
	expect(second).toMatchObject({
		offset: 25,
		available: 26,
		items: [{ id: rows.at(-1)?.id }],
	});
	transport.mockResolvedValueOnce(
		result({ items: [model, model], totalCount: 2 }),
	);
	expect((await ask(req("children", "drm"))).status).toBe(502);
});
