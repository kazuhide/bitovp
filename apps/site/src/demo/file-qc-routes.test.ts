import { qcProfileRulesSchema, standardFileQcStageChecks } from "@bitovp/core";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { reviewMetadata } from "@/app/qc/files/[id]/review-clock";
import type {
	FileQcDetail,
	FileQcListItem,
} from "@/app/qc/files/file-qc-shared";
import { createDemoTransport } from "./transport";

const jobs = "/api/file-qc/jobs";
const profiles = "/api/file-qc/profiles";
const change = (data: unknown, method = "PATCH") => ({
	method,
	body: JSON.stringify(data),
});

it("opens the local File QC queue, inspects findings and reviews them until reset", async () => {
	const assetFetch = vi.fn<typeof fetch>();
	const demo = createDemoTransport({ assetFetch });
	async function queue(): Promise<FileQcListItem[]> {
		const result = await demo.fetch(`${jobs}?includeSummary=1`);
		expect(result.status).toBe(200);
		return (await result.json()).items;
	}
	const list = await queue();
	expect(list.map((j) => j.verdict)).toEqual([
		"FAIL",
		"PASS_WITH_WARNINGS",
		"PASS",
	]);
	const path = `${jobs}/${list[0]?.id}`;
	const detail: FileQcDetail = await (await demo.fetch(path)).json();
	expect(detail.findings.map((f) => f.ruleId)).toEqual([
		"VIDEO_BLACK",
		"AUDIO_SILENCE",
		"VIDEO_FREEZE",
	]);
	expect(list[0]?.queueSummary?.count).toBe(detail.findings.length);
	expect(reviewMetadata(detail)).toMatchObject({
		durationMs: 10_000,
		fps: 24,
		video: { width: 1920, height: 1080 },
		tracks: [{ stream: 1 }],
	});
	expect(detail.provenance).toMatchObject({ simulated: true });
	expect((await demo.fetch(`${path}/remediations`)).status).toBe(200);
	const finding = `${path}/findings/${detail.findings[0]?.id}`;
	const review = { reviewStatus: "WAIVED", expectedReviewedAt: null };
	expect((await demo.fetch(finding, change(review))).status).toBe(400);
	const reason = { ...review, reviewNote: "Intentional fade" };
	expect((await demo.fetch(finding, change(reason))).status).toBe(200);
	expect((await demo.fetch(finding, change(reason))).status).toBe(409);
	expect((await (await demo.fetch(path)).json()).findings[0]).toMatchObject({
		reviewStatus: "WAIVED",
		reviewNote: "Intentional fade",
	});
	expect((await queue())[0]).toMatchObject({
		verdict: "PASS_WITH_WARNINGS",
		queueSummary: { count: 3, reviewStatus: "WAIVED" },
	});
	expect((await demo.fetch(`${jobs}/unknown`)).status).toBe(404);
	demo.reset();
	expect(await queue()).toMatchObject([
		{ verdict: "FAIL", queueSummary: { reviewStatus: "OPEN" } },
		{},
		{},
	]);
	expect(assetFetch).not.toHaveBeenCalled();
});

it("uses full signal checks without requiring unavailable perceptual scores for passing outputs", async () => {
	const demo = createDemoTransport();
	const { items }: { items: FileQcListItem[] } = await (
		await demo.fetch(jobs)
	).json();
	const outputs = items.filter((item) => item.direction === "OUTPUT");
	expect(outputs.map((item) => item.verdict)).toEqual([
		"PASS_WITH_WARNINGS",
		"PASS",
	]);
	for (const item of outputs) {
		const detail: FileQcDetail = await (
			await demo.fetch(`${jobs}/${item.id}`)
		).json();
		const { rules } = z
			.object({ rules: qcProfileRulesSchema })
			.parse(detail.profileSnapshot);
		expect(
			standardFileQcStageChecks(rules.standardProfile, item.direction),
		).toMatchObject({
			signalScan: "FULL",
			perceptualQuality: "BY_POLICY",
		});
		expect(detail.verdict).toBe(item.verdict);
	}
});

it("lets a visitor copy a standard profile and edit only their in-memory copy", async () => {
	const demo = createDemoTransport();
	const source = await demo.fetch(profiles);
	expect(source.status).toBe(200);
	const { standards } = await source.json();
	expect(standards).toContain("FULL_SIGNAL_REVIEW");
	const data = {
		slug: "my-master",
		name: "Master",
		direction: "INTAKE",
		rules: { formatVersion: 1, standardProfile: "FULL_SIGNAL_REVIEW" },
	};
	const result = await demo.fetch(profiles, change(data, "POST"));
	expect(result.status).toBe(201);
	const { id } = await result.json();
	expect((await demo.fetch(profiles, change(data, "POST"))).status).toBe(409);
	const edit = { name: "New master", expectedRevision: 1 };
	const path = `${profiles}/${id}`;
	expect(
		(await demo.fetch(path, change({ ...edit, isBuiltIn: true }))).status,
	).toBe(400);
	expect(await (await demo.fetch(path, change(edit))).json()).toMatchObject({
		name: "New master",
		revision: 2,
	});
	expect((await demo.fetch(path, change(edit))).status).toBe(409);
	demo.reset();
	expect((await (await demo.fetch(profiles)).json()).items).toEqual([]);
	expect((await demo.fetch(path, change(edit))).status).toBe(404);
});
