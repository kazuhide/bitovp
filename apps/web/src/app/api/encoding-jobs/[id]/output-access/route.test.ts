import { readFileSync } from "node:fs";
import { join } from "node:path";
import { encodingPlanSchema } from "@bitovp/core";
import { beforeEach, expect, it, vi } from "vitest";
import { GET } from "./route";

const { context, browse } = vi.hoisted(() => ({
	context: vi.fn(),
	browse: vi.fn(),
}));
vi.mock("@/lib/server/context", () => ({ getServerContext: context }));
vi.mock("@/lib/server/storage", () => ({ browserForCredentialId: browse }));
const stored = encodingPlanSchema.parse(
	JSON.parse(
		readFileSync(
			join(
				__dirname,
				"../../../../../../../../packages/core/src/plan/__fixtures__/mp4-muxed-av-progressive.plan.json",
			),
			"utf8",
		),
	),
);
const path = `work-orders/${"b".repeat(32)}/episode-1/`;
const job = {
	createdAt: new Date(1000),
	plan: {
		...stored,
		muxings: stored.muxings.map((m) => ({
			...m,
			destination: { ...m.destination, path },
		})),
	},
};
const tenant = {
	role: "OPERATOR",
	organizationId: "org",
	isImpersonating: false,
};
const get = vi.fn();
const findFirst = vi.fn();
const readObjectAcl = vi.fn();
const dispose = vi.fn();
const id = "aaaaaaa1-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const read = () =>
	GET(
		new Request(
			`http://localhost/api/encoding-jobs/${id}/output-access?key=unrelated`,
		),
		{ params: Promise.resolve({ id }) },
	);
beforeEach(() => {
	vi.resetAllMocks();
	context.mockReturnValue({
		tenant,
		prisma: { encodingJob: { findFirst } },
		credentials: { get },
	});
	findFirst.mockResolvedValue(job);
	get.mockResolvedValue({
		updatedAt: new Date(0),
		organizationId: "org",
		provider: "AWS_S3",
	});
	browse.mockResolvedValue({ readObjectAcl, dispose });
});
it("reads only finished fixed outputs from this organization and returns grant counts", async () => {
	readObjectAcl.mockResolvedValue("PUBLIC_READ");
	const res = await read();
	expect(res.status).toBe(200);
	expect(res.headers.get("cache-control")).toContain("no-store");
	expect(findFirst).toHaveBeenCalledWith(
		expect.objectContaining({
			where: {
				id,
				organizationId: "org",
				status: "FINISHED",
				fileQcPublicationPhase: null,
			},
		}),
	);
	expect(readObjectAcl).toHaveBeenCalledWith(
		expect.objectContaining({ key: `${path}output.mp4` }),
	);
	const body = await res.json();
	expect(body.outputs).toEqual([
		{
			key: "origin",
			kind: "S3",
			files: 1,
			publicRead: 1,
			ownerOnly: 0,
			other: 0,
			unknown: 0,
		},
	]);
	expect(dispose).toHaveBeenCalledOnce();
});
it("queries distinct literal S3 keys and never substitutes an ambiguous path", async () => {
	const source = job.plan.muxings[0];
	if (!source) throw new Error("missing muxing");
	const muxings = ["a/b/", "a//b/", "a/./b/"].map((relative, i) => ({
		...source,
		key: `mux${i}`,
		destination: { ...source.destination, path: path + relative },
	}));
	findFirst.mockResolvedValueOnce({ ...job, plan: { ...job.plan, muxings } });
	readObjectAcl
		.mockResolvedValueOnce("OWNER_ONLY")
		.mockResolvedValueOnce("PUBLIC_READ");
	const outputs = (await (await read()).json()).outputs;
	expect(readObjectAcl.mock.calls.map(([request]) => request.key)).toEqual([
		`${path}a/b/output.mp4`,
		`${path}a//b/output.mp4`,
	]);
	expect(outputs[0]).toMatchObject({
		files: 3,
		publicRead: 1,
		ownerOnly: 1,
		unknown: 1,
	});
});
it("withholds unverifiable state on storage failure or credential rotation", async () => {
	readObjectAcl.mockRejectedValue(new Error("provider failure"));
	const output = await (await read()).json();
	expect(output.outputs[0]).toMatchObject({ ownerOnly: 0, unknown: 1 });
	expect(JSON.stringify(output)).not.toContain("provider failure");
	get.mockResolvedValue({
		updatedAt: new Date(2000),
		organizationId: "org",
		provider: "AWS_S3",
	});
	expect((await (await read()).json()).outputs[0].unknown).toBe(1);
	expect(browse).toHaveBeenCalledOnce();
});
it("skips storage for viewers, missing jobs or unrelated VOD outputs", async () => {
	context.mockReturnValueOnce({ tenant: { ...tenant, role: "VIEWER" } });
	expect((await read()).status).toBe(403);
	findFirst.mockResolvedValueOnce(null);
	expect((await read()).status).toBe(404);
	findFirst.mockResolvedValueOnce({ plan: stored, createdAt: new Date(1000) });
	expect((await read()).status).toBe(404);
	expect(browse).not.toHaveBeenCalled();
});
