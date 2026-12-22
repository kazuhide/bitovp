import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	encodingPlanSchema,
	mapDestinationPaths,
	renderWatchOutputPrefix,
	type SubmitOutcome,
	watchDeliveryId,
} from "@bitovp/core";
import {
	type AppPrismaClient,
	type AppTransactionClient,
	createPrismaClient,
	createTenantPrismaClient,
	dbSql,
	ENCODING_ATTEMPT_LEASE_MS,
	watchMeasurementOutput,
} from "@bitovp/db";
import {
	listenForDatabaseNotifications,
	parseInboundWebhookNotification,
} from "@bitovp/db/notifications";
import type { Queue } from "bullmq";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { createInboundWakePump } from "../notify/inbound-wake";
import type { SdkOps } from "../orchestrator/sdk-ops";
import { tenantQueue } from "../tenant/queue";
import { runInOrganization } from "../tenant/scope";
import { claimMeasurement, createMeasurement } from "../vmaf/measurement";
import { watchQueueState } from "./queue-state";
import {
	claimStableWatchObjects,
	createWatchEncodingJob,
	createWatchSweep,
	markWatchEnqueueFailed,
	type WatchSweepDeps,
} from "./sweep";

const runtimeUrl = process.env.BITOVP_MONITORING_TEST_DATABASE_URL;
const adminUrl = process.env.BITOVP_MONITORING_TEST_ADMIN_URL;

function barrier() {
	let release!: () => void;
	const ready = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { ready, release };
}

async function bounded<T>(pending: Promise<T>, message: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			pending,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => reject(new Error(message)), 4_000);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

async function pid(tx: AppTransactionClient) {
	const [row] = await tx.$queryRaw<
		{ pid: number }[]
	>`SELECT pg_backend_pid() AS pid`;
	if (!row) throw new Error("Missing PostgreSQL backend");
	return row.pid;
}

function observeRuleLock(
	base: AppPrismaClient,
	before: (tx: AppTransactionClient) => Promise<void>,
	after: () => Promise<void> = async () => {},
): AppPrismaClient {
	return new Proxy(base, {
		get(target, key) {
			if (key === "$transaction")
				return (
					run: (tx: AppTransactionClient) => Promise<unknown>,
					options: unknown,
				) =>
					target.$transaction(
						async (tx) =>
							run(
								new Proxy(tx, {
									get(transaction, property) {
										if (property === "$queryRaw")
											return async (
												query: TemplateStringsArray,
												...values: unknown[]
											) => {
												const ruleLock = query
													.join("")
													.includes('FROM "WatchRule"');
												if (ruleLock) await before(transaction);
												const result = await transaction.$queryRaw(
													query,
													...values,
												);
												if (ruleLock) await after();
												return result;
											};
										const value = Reflect.get(transaction, property);
										return typeof value === "function"
											? value.bind(transaction)
											: value;
									},
								}),
							),
						options as never,
					);
			const value = Reflect.get(target, key);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

describe.runIf(Boolean(runtimeUrl && adminUrl))(
	"real PostgreSQL watch-folder capacity reservations",
	() => {
		const organizations = [randomUUID(), randomUUID()];
		const now = new Date();
		let admin: AppPrismaClient;
		let runtimeA: AppPrismaClient;
		let runtimeB: AppPrismaClient;
		let first: AppPrismaClient;
		let second: AppPrismaClient;
		let otherTenant: AppPrismaClient;

		beforeAll(async () => {
			for (const value of [runtimeUrl, adminUrl]) {
				if (!value) throw new Error("Missing dedicated PostgreSQL URL");
				const url = new URL(value);
				if (
					!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
					!/^\/bitovp_integration_[a-f0-9]{32}$/.test(url.pathname)
				)
					throw new Error(
						"Watch capacity tests require dedicated loopback PostgreSQL",
					);
			}
			admin = createPrismaClient(adminUrl);
			runtimeA = createPrismaClient(runtimeUrl);
			runtimeB = createPrismaClient(runtimeUrl);
			first = createTenantPrismaClient(runtimeA, organizations[0] as string);
			second = createTenantPrismaClient(runtimeB, organizations[0] as string);
			otherTenant = createTenantPrismaClient(
				runtimeB,
				organizations[1] as string,
			);
			for (const id of organizations)
				await admin.organization.create({
					data: { id, name: "Watch capacity test", slug: id },
				});
		});

		beforeEach(async () => {
			await first.watchRule.updateMany({
				data: { enabled: false, eventEnabled: false },
			});
			// Earlier fixtures have no real consumer. Finish their linked
			// synthetic jobs so later recovery cases see only their own work.
			await first.encodingJob.updateMany({
				where: {
					name: { in: ["Synthetic event job", "Synthetic watch job"] },
					status: { in: ["QUEUED", "RUNNING"] },
				},
				data: { status: "FINISHED" },
			});
		});

		afterAll(async () => {
			try {
				if (admin) {
					const where = { organizationId: { in: organizations } };
					await admin.$transaction(async (tx) => {
						await tx.watchedObject.deleteMany({ where });
						await tx.watchRule.deleteMany({ where });
						await tx.encodingJob.deleteMany({ where });
					});
					await admin.bitmovinAccount.deleteMany({ where });
					await admin.preset.deleteMany({ where });
					await admin.credential.deleteMany({ where });
					await admin.organization.deleteMany({
						where: { id: { in: organizations } },
					});
				}
			} finally {
				if (runtimeA) await runtimeA.$disconnect();
				if (runtimeB) await runtimeB.$disconnect();
				if (admin) await admin.$disconnect();
			}
		});

		async function fixture(
			cap = 1,
			keys = ["a.mp4", "b.mp4"],
			triggerMode:
				| "POLL"
				| "AWS_S3_EVENT"
				| "GCS_PUBSUB"
				| "AZURE_EVENT_GRID" = "POLL",
		) {
			const credential = await first.credential.create({
				data: {
					label: randomUUID(),
					provider:
						triggerMode === "GCS_PUBSUB"
							? "GCS_SERVICE_ACCOUNT"
							: triggerMode === "AZURE_EVENT_GRID"
								? "AZURE_BLOB"
								: "AWS_S3",
					encryptedSecret: "synthetic-not-decrypted",
				},
			});
			const body = JSON.parse(
				readFileSync(
					join(
						__dirname,
						"../../../../packages/core/src/plan/__fixtures__/fixed-bitrate-dash-hls-streamcondition-on-aws.plan.json",
					),
					"utf8",
				),
			);
			body.bitmovin.accountId = randomUUID();
			if (triggerMode === "AZURE_EVENT_GRID") {
				body.inputs[0].kind = "AZURE";
				body.inputs[0].container = "template";
				delete body.inputs[0].bucket;
			}
			if (triggerMode === "GCS_PUBSUB") {
				body.inputs[0].kind = "GCS_SERVICE_ACCOUNT";
				const destination = await first.credential.create({
					data: {
						label: randomUUID(),
						provider: "AZURE_BLOB",
						config: { accountName: "deliveryacct" },
						encryptedSecret: "synthetic-not-decrypted",
					},
				});
				body.outputs = [
					{
						key: "origin",
						kind: "AZURE",
						container: "out",
						credentialId: destination.id,
					},
				];
			}
			const preset = await first.preset.create({
				data: { name: randomUUID(), kind: "FULL_PLAN", body },
			});
			const rule = await first.watchRule.create({
				data: {
					name: randomUUID(),
					credentialId: credential.id,
					bucket: "synthetic-only",
					presetId: preset.id,
					outputPrefixTemplate: "out/{basename}/{uuid}",
					maxConcurrentJobs: cap,
					triggerMode,
					azureAccountName:
						triggerMode === "AZURE_EVENT_GRID" ? "sample" : null,
					enabled: triggerMode === "POLL",
					eventEnabled: triggerMode !== "POLL",
				},
			});
			const objects = [];
			for (const [index, objectKey] of keys.entries())
				objects.push(
					await first.watchedObject.create({
						data: {
							watchRuleId: rule.id,
							objectKey,
							contentId: randomUUID(),
							...(triggerMode === "POLL" ? pollObservation : {}),
							state: "STABLE",
							stableCount: 2,
							...(triggerMode === "AWS_S3_EVENT" ? s3Upload(index) : {}),
							createdAt: new Date(now.getTime() + index),
							updatedAt: now,
						},
					}),
				);
			return { rule, objects };
		}

		const pollObservation = {
			size: 200n,
			mtimeMs: now.getTime(),
			contentId: `200:${now.getTime()}`,
		};
		const headPoll = async () => ({
			size: 200,
			lastModified: now.toISOString(),
		});
		const eventEtag = "0123456789abcdef0123456789abcdef-2";

		function s3Upload(index: number) {
			return {
				contentId: `s3:${index}`,
				size: 200n,
				s3Event: { etag: eventEtag, versionId: `version-${index}` },
			};
		}

		function rendered(
			rule: { presetId: string; outputPrefixTemplate: string },
			prefix: string,
			pollClaimedAt?: Date,
		) {
			return {
				pollClaimedAt,
				prefix,
				outputPrefixTemplate: rule.outputPrefixTemplate,
				presetId: rule.presetId,
				presetRevision: 1,
			};
		}

		async function queuedJob(objectId?: string): Promise<SubmitOutcome> {
			const data = {
				name: "Synthetic watch job",
				plan: {},
				stepLog: {},
				status: "QUEUED" as const,
			};
			const claimed =
				objectId &&
				(await first.watchedObject.findUniqueOrThrow({
					where: { id: objectId },
					select: {
						updatedAt: true,
						watchRule: {
							select: { presetId: true, outputPrefixTemplate: true },
						},
					},
				}));
			const job =
				objectId && claimed
					? await createWatchEncodingJob(
							first,
							data,
							objectId,
							"POLL",
							rendered(claimed.watchRule, `out/${objectId}`, claimed.updatedAt),
						)
					: await first.encodingJob.create({ data });
			return { ok: true, id: job.id, plan: {} as never, issues: [] };
		}

		async function reserve() {
			const { rule } = await fixture();
			const [claim] = await claimStableWatchObjects(first, rule.id);
			if (!claim) throw new Error("missing poll reservation");
			const job = await queuedJob(claim.id);
			if (!job.ok) throw new Error("missing poll job");
			return { rule, claim, job };
		}
		it.each([
			"POLL",
			"AWS_S3_EVENT",
		] as const)("serializes rendered outputs of distinct keys under one %s rule", async (trigger) => {
			const { rule, objects } = await fixture(
				2,
				["in/a/film.mp4", "in/b/film.mp4"],
				trigger,
			);
			const [a, b] = objects;
			if (!a || !b) throw Error("missing collision fixtures");
			let currentRule = await first.watchRule.update({
				where: { id: rule.id },
				data: { outputPrefixTemplate: "out/{basename}" },
			});
			const mode = trigger === "POLL" ? "POLL" : "EVENT";
			const stamps = new Map<string, Date>();
			if (mode === "POLL") {
				for (const [client, row] of [
					[first, a],
					[second, b],
				] as const) {
					const [claim] = await claimStableWatchObjects(client, rule.id);
					if (!claim) throw Error("Missing POLL claim");
					expect(claim.id).toBe(row.id);
					stamps.set(row.id, claim.updatedAt);
				}
			}
			const admit = (client: AppPrismaClient, objectId: string, root: string) =>
				createWatchEncodingJob(
					client,
					{ name: "Output collision", status: "QUEUED", plan: {}, stepLog: {} },
					objectId,
					mode,
					rendered(currentRule, root, stamps.get(objectId)),
				);
			const attempts = await Promise.allSettled([
				admit(first, a.id, "out/film"),
				admit(second, b.id, "out/film"),
			]);
			expect(
				attempts.filter(({ status }) => status === "fulfilled"),
			).toHaveLength(1);
			const [owner, other] =
				attempts[0]?.status === "fulfilled" ? [a, b] : [b, a];
			const receipt = await first.watchedObject.findUniqueOrThrow({
				where: { id: owner.id },
			});
			expect(receipt.watchOutputPrefix).toBe("out/film");
			const id = receipt.encodingJobId;
			if (!id) throw Error("owner not linked");
			const job = await first.encodingJob.update({
				where: { id },
				data: { status: "FINISHED" },
			});
			const report = await createMeasurement(
				first,
				id,
				{
					watch: true,
					status: "FINISHED",
					queueGeneration: job.queueGeneration,
				},
				{ encodingJobId: id, mode: "VOD", status: "PENDING", model: "local" },
			);
			if (!report) throw Error("missing pending measurement");
			try {
				for (const prefix of ["out/film", "out/film/video", "out"])
					await expect(admit(second, other.id, prefix)).rejects.toThrow(
						/output directory/,
					);
				expect(
					await first.watchedObject.findUniqueOrThrow({
						where: { id: other.id },
					}),
				).toMatchObject({ encodingJobId: null, watchOutputPrefix: null });
				currentRule = await first.watchRule.update({
					where: { id: rule.id },
					data: { outputPrefixTemplate: "out/{basename}-{uuid}" },
				});
				const newer = await admit(second, other.id, "out/film-2");
				await first.encodingJob.update({
					where: { id: newer.id },
					data: { status: "FINISHED" },
				});
				const ownership = () =>
					first.$transaction((tx) => watchMeasurementOutput(tx, id));
				expect(await ownership()).toBe("current");
				// Reproduce an overlap written before directory tracking existed.
				await first.watchedObject.update({
					where: { id: other.id },
					data: { watchOutputPrefix: null },
				});
				expect(await ownership()).toBe("superseded");
				await first.watchedObject.update({
					where: { id: other.id },
					data: { watchOutputPrefix: "out/film/child" },
				});
				expect(await ownership()).toBe("superseded");
			} finally {
				await first.vmafJob.update({
					where: { id: report.id },
					data: { status: "ERROR" },
				});
				await first.vmafJob.delete({ where: { id: report.id } });
			}
		});
		it("uses a legacy job's submitted destinations and QC mirror across keys and template changes", async () => {
			const { rule, objects } = await fixture(
				2,
				["in/a.mts", "in/am.ts"],
				"AWS_S3_EVENT",
			);
			const [a, b] = objects;
			if (!a || !b) throw Error("Missing legacy fixtures");
			const template = "out/{basename}{ext}";
			const render = (pattern: string, objectKey: string) =>
				renderWatchOutputPrefix(pattern, {
					objectKey,
					ruleName: rule.name,
					now,
					uuid: randomUUID(),
				});
			const prefix = render(template, a.objectKey);
			expect(prefix).toBe("out/amts");
			expect(render(template, b.objectKey)).toBe(prefix);
			const preset = await first.preset.findUniqueOrThrow({
				where: { id: rule.presetId },
			});
			const body = encodingPlanSchema.parse(preset.body);
			const plan = (key: string, root: string, mirrorPath: string) =>
				encodingPlanSchema.parse(
					mapDestinationPaths(
						{
							...body,
							ingest: body.ingest
								.slice(0, 1)
								.map((input) => ({ ...input, inputPath: key })),
							renditions: body.renditions.slice(0, 1),
							muxings: body.muxings.slice(0, 1),
							manifests: [],
							qc: { vmaf: true, mirrorPath },
						},
						() => `${root}/video`,
					),
				);
			const legacy = await first.encodingJob.create({
				data: {
					name: "Legacy",
					plan: plan(a.objectKey, prefix, "out/legacy-meter"),
					stepLog: {},
					status: "FINISHED",
				},
			});
			await first.watchedObject.update({
				where: { id: a.id },
				data: {
					state: "SUBMITTED",
					encodingJobId: legacy.id,
					watchOutputPrefix: null,
				},
			});
			const report = await first.vmafJob.create({
				data: {
					mode: "VOD",
					encodingJobId: legacy.id,
					status: "PENDING",
					model: "CAMBI",
					params: { kind: "BANDING" },
				},
			});
			try {
				const changed = await first.watchRule.update({
					where: { id: rule.id },
					data: { outputPrefixTemplate: "out/new-{basename}" },
				});
				const admit = (root: string) =>
					createWatchEncodingJob(
						second,
						{
							name: "Synthetic event job",
							status: "QUEUED",
							stepLog: {},
							plan: plan(b.objectKey, root, `${root}/meter`),
						},
						b.id,
						"EVENT",
						rendered(changed, root),
					);
				for (const proposed of [
					prefix,
					"out/amts/video/child",
					"out/legacy-meter",
					"out/legacy-meter/child",
				]) {
					await expect(admit(proposed)).rejects.toThrow(/output directory/);
				}
				expect(
					await first.watchedObject.findUniqueOrThrow({ where: { id: b.id } }),
				).toMatchObject({
					state: "STABLE",
					encodingJobId: null,
					watchOutputPrefix: null,
				});
				const separate = render(changed.outputPrefixTemplate, b.objectKey);
				// A legacy directory by itself does not prove where the writer
				// placed its child files. Check both single files and patterns.
				const original = plan(a.objectKey, prefix, "out/legacy-meter");
				const relative = `../${separate.split("/").at(-1)}/video/part.mp4`;
				const base = original.muxings[0];
				if (!base) throw Error("missing legacy muxing");
				const uncertain = [
					{
						key: "file",
						kind: "MP4",
						streamKey: "v360",
						filename: relative,
						destination: { outputKey: "origin", path: "out/video" },
					},
					{ ...base, segmentNaming: "../other/segment_%number%.m4s" },
				].map((muxing) =>
					encodingPlanSchema.parse({ ...original, muxings: [muxing] }),
				);
				const updatePlan = (value: typeof original) =>
					first.encodingJob.update({
						where: { id: legacy.id },
						data: { plan: value },
					});
				for (const problem of uncertain) {
					await updatePlan(problem);
					await expect(admit(separate)).rejects.toThrow(/output directory/);
				}
				await updatePlan(original);
				const newer = await admit(separate);
				await second.encodingJob.update({
					where: { id: newer.id },
					data: { status: "FINISHED" },
				});
				const checkBoth = async (expected: "current" | "superseded") => {
					for (const id of [legacy.id, newer.id]) {
						expect(
							await first.$transaction((tx) => watchMeasurementOutput(tx, id), {
								isolationLevel: "ReadCommitted",
							}),
						).toBe(expected);
					}
				};
				await checkBoth("current");
				for (const problem of uncertain) {
					await updatePlan(problem);
					await checkBoth("superseded");
				}
				await updatePlan(original);
				await checkBoth("current");
				// Simulate a directory a prior release already allowed to overlap.
				for (const root of [prefix, "out/legacy-meter/child"]) {
					await first.watchedObject.update({
						where: { id: b.id },
						data: { watchOutputPrefix: root },
					});
					await checkBoth("superseded");
				}
				await first.watchedObject.update({
					where: { id: b.id },
					data: { watchOutputPrefix: separate },
				});
				await first.encodingJob.update({
					where: { id: legacy.id },
					data: { plan: {} },
				});
				await checkBoth("superseded");
			} finally {
				await first.vmafJob.update({
					where: { id: report.id },
					data: { status: "ERROR" },
				});
				await first.vmafJob.delete({ where: { id: report.id } });
			}
		});

		it("overrides a repeatable-read default for both POLL and event output admission", async () => {
			for (const trigger of ["POLL", "AWS_S3_EVENT"] as const) {
				const { rule, objects } = await fixture(
					2,
					["in/a.mts", "in/am.ts"],
					trigger,
				);
				const [a, b] = objects;
				if (!a || !b) throw Error("Missing isolation fixtures");
				const mode = trigger === "POLL" ? "POLL" : "EVENT";
				const stamps = new Map<string, Date>();
				if (mode === "POLL") {
					for (const row of [a, b]) {
						const [claim] = await claimStableWatchObjects(first, rule.id);
						if (!claim) throw Error("Missing POLL claim");
						expect(claim.id).toBe(row.id);
						stamps.set(row.id, claim.updatedAt);
					}
				}
				const admit = (client: AppPrismaClient, id: string) =>
					createWatchEncodingJob(
						client,
						{
							name: "Synthetic watch job",
							status: "QUEUED",
							plan: {},
							stepLog: {},
						},
						id,
						mode,
						rendered(rule, "out/amts", stamps.get(id)),
					);
				let isolation: string | undefined;
				const waiter = new Proxy(second, {
					get(target, key) {
						if (key !== "$transaction") return Reflect.get(target, key);
						return (
							run: (tx: AppTransactionClient) => Promise<unknown>,
							options?: { isolationLevel?: "ReadCommitted" | "RepeatableRead" },
						) =>
							target.$transaction(
								async (tx) => {
									// Establish the waiter's snapshot before the competing commit.
									const [row] = await tx.$queryRaw<
										{ level: string }[]
									>`SELECT current_setting('transaction_isolation') AS level`;
									isolation = row?.level;
									await admit(first, a.id);
									return run(tx);
								},
								{ isolationLevel: "RepeatableRead", ...options },
							);
					},
				});
				await expect(admit(waiter, b.id)).rejects.toThrow(/output directory/);
				expect(isolation).toBe("read committed");
				expect(
					await first.watchedObject.count({
						where: { watchRuleId: rule.id, encodingJobId: { not: null } },
					}),
				).toBe(1);
			}
		});

		it("protects a measuring job's key in POLL and event admission while unrelated keys can still encode", async () => {
			for (const mode of ["POLL", "AWS_S3_EVENT"] as const) {
				const { rule, objects } = await fixture(1, ["a.mp4", "b.mp4"], mode);
				const [original, other] = objects;
				if (!original || !other) throw Error("Missing fixture uploads");
				const job = await first.encodingJob.create({
					data: {
						name: "Synthetic watch job",
						plan: {},
						stepLog: {},
						status: "FINISHED",
						createdBy: "worker:watch-sweep",
					},
				});
				await first.watchedObject.update({
					where: { id: original.id },
					data: {
						state: "SUBMITTED",
						encodingJobId: job.id,
						watchOutputPrefix: "out/a",
					},
				});
				const report = await createMeasurement(
					first,
					job.id,
					{
						watch: true,
						status: "FINISHED",
						queueGeneration: job.queueGeneration,
					},
					{
						encodingJobId: job.id,
						mode: "VOD",
						status: "PENDING",
						model: "fixture",
					},
				);
				if (!report) throw Error("Missing measurement of current output");
				const claimReport = () =>
					claimMeasurement(
						second,
						{
							id: report.id,
							status: "PENDING",
							mode: "VOD",
							triggerKey: null,
							encodingJobId: job.id,
							encodingJob: {
								watchSourceDetached: false,
								watchedObjects: [{ id: original.id }],
							},
						},
						{},
						job.queueGeneration,
						"FINISHED",
					);
				try {
					expect(await claimReport()).toBe("claimed");
					const sibling = await first.watchedObject.create({
						data: {
							watchRuleId: rule.id,
							objectKey: original.objectKey,
							contentId: `${original.contentId}#rearm-2`,
							state: "STABLE",
							stableCount: 2,
							size: original.size,
							mtimeMs: original.mtimeMs,
							createdAt: now,
						},
					});
					const reserveEvent = (objectId: string) =>
						createWatchEncodingJob(
							second,
							{
								name: "Synthetic event job",
								status: "QUEUED",
								plan: {},
								stepLog: {},
							},
							objectId,
							"EVENT",
							rendered(rule, `out/${objectId}`),
						);
					for (const status of ["PENDING", "RUNNING"] as const) {
						await first.vmafJob.update({
							where: { id: report.id },
							data: { status },
						});
						if (mode === "POLL") {
							expect(
								await claimStableWatchObjects(second, rule.id),
							).toMatchObject([{ id: other.id }]);
							await second.watchedObject.update({
								where: { id: other.id },
								data: { state: "STABLE" },
							});
						} else {
							await expect(reserveEvent(sibling.id)).rejects.toThrow(
								/claim is no longer active/,
							);
						}
						expect(
							(
								await first.watchedObject.findUniqueOrThrow({
									where: { id: sibling.id },
								})
							).state,
						).toBe("STABLE");
					}
					if (mode !== "POLL") {
						const unrelated = await reserveEvent(other.id);
						await second.encodingJob.update({
							where: { id: unrelated.id },
							data: { status: "FINISHED" },
						});
					}
					await first.vmafJob.update({
						where: { id: report.id },
						data: { status: "ERROR" },
					});
					if (mode === "POLL") {
						expect(
							await claimStableWatchObjects(second, rule.id),
						).toMatchObject([{ id: sibling.id }]);
						await first.watchedObject.update({
							where: { id: sibling.id },
							data: { state: "ERROR" },
						});
					} else {
						const released = await reserveEvent(sibling.id);
						await second.encodingJob.update({
							where: { id: released.id },
							data: { status: "FINISHED" },
						});
					}
					// A pre-upgrade queue entry may arrive after a newer admission.
					// It must not score the replacement even with the same upload.
					await first.vmafJob.update({
						where: { id: report.id },
						data: { status: "PENDING" },
					});
					expect(await claimReport()).toBe("superseded");
					expect(
						await first.vmafJob.findUnique({ where: { id: report.id } }),
					).toMatchObject({
						status: "ERROR",
						error: expect.stringContaining("original Watch Folder output"),
					});
				} finally {
					await first.vmafJob.update({
						where: { id: report.id },
						data: { status: "ERROR" },
					});
					await first.vmafJob.delete({ where: { id: report.id } });
				}
			}
		});
		it("preserves a claimed, completed, canceled or retried poll job after losing the Redis acknowledgement", async () => {
			for (const progress of [
				{ attemptClaimedAt: now },
				{ status: "RUNNING" as const },
				{ status: "FINISHED" as const },
				{ status: "CANCELED" as const },
				{ queueGeneration: 1 },
			]) {
				const { job, claim } = await reserve();
				const where = { id: job.id };
				const before = await second.encodingJob.update({
					where,
					data: progress,
				});
				expect(await markWatchEnqueueFailed(first, job.id, claim.id)).toBe(
					"retained",
				);
				expect(await first.encodingJob.findUnique({ where })).toEqual(before);
			}
			const { job, claim, rule } = await reserve();
			await expect(
				markWatchEnqueueFailed(first, job.id, randomUUID()),
			).rejects.toThrow();
			expect(
				await second.encodingJob.findUnique({ where: { id: job.id } }),
			).toMatchObject({ status: "QUEUED" });
			expect(
				await markWatchEnqueueFailed(otherTenant, job.id, claim.id),
			).toBeUndefined();
			expect(
				await second.encodingJob.findUnique({ where: { id: job.id } }),
			).toMatchObject({ status: "QUEUED" });
			await expect(
				markWatchEnqueueFailed(first, job.id, claim.id),
			).rejects.toThrow("Enqueue failed");
			expect(
				await second.watchedObject.findUnique({ where: { id: claim.id } }),
			).toMatchObject({
				state: "ERROR",
				encodingJobId: job.id,
				error: "Enqueue failed — retry the job",
			});
			expect(
				await first.encodingJob.findUnique({ where: { id: job.id } }),
			).toMatchObject({
				status: "ERROR",
				attemptClaimedAt: null,
				queueGeneration: 0,
			});
			expect(
				await markWatchEnqueueFailed(first, randomUUID(), claim.id),
			).toBeUndefined();
			await first.encodingJob.update({
				where: { id: job.id },
				data: { status: "QUEUED", queueGeneration: 1 },
			});
			expect(await claimStableWatchObjects(second, rule.id)).toEqual([]);

			// A retained terminal entry must release exactly the unclaimed
			// generation. Simulate a retry and a lease taken during Redis reads.
			const failed = await reserve();
			const leased = await reserve();
			const retried = await reserve();
			await first.watchRule.updateMany({ data: { enabled: false } });
			await first.watchedObject.updateMany({
				where: {
					id: { in: [failed.claim.id, leased.claim.id, retried.claim.id] },
				},
				data: { updatedAt: new Date(now.getTime() - 60_000) },
			});
			const enqueueEventJob = vi.fn(async () => {});
			const emitEvent = vi.fn(async () => {});
			const reconcile = (prisma: AppPrismaClient) =>
				createWatchSweep({
					prisma,
					enqueueEventJob,
					emitEvent,
					submitPlan: async () => {
						throw new Error("Unexpected new submission");
					},
					listPage: async () => {
						throw new Error("Unexpected scan");
					},
					watchQueueState: async (id) => {
						if (id === leased.job.id)
							await first.encodingJob.update({
								where: { id },
								data: { attemptClaimedAt: now },
							});
						if (id === retried.job.id)
							await first.encodingJob.update({
								where: { id },
								data: { queueGeneration: 1 },
							});
						return "TERMINAL";
					},
					now: () => now,
					uuid: randomUUID,
				});
			await reconcile(otherTenant)();
			expect(emitEvent).not.toHaveBeenCalled();
			await Promise.all([reconcile(first)(), reconcile(second)()]);
			expect(enqueueEventJob).not.toHaveBeenCalled();
			expect(emitEvent).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					kind: "WATCH_ERROR",
					watchFolderId: failed.rule.id,
					error: expect.stringContaining("Retry"),
				}),
			);
			for (const item of [failed, leased, retried]) {
				expect(
					await first.encodingJob.findUnique({ where: { id: item.job.id } }),
				).toMatchObject({
					status: item === failed ? "ERROR" : "QUEUED",
					queueGeneration: item === retried ? 1 : 0,
					attemptClaimedAt: item === leased ? now : null,
				});
				expect(
					await first.watchedObject.findUnique({
						where: { id: item.claim.id },
					}),
				).toMatchObject({
					state: item === failed ? "ERROR" : "SUBMITTED",
					encodingJobId: item.job.id,
				});
			}
		});
		it("recovers a POLL commit on a surviving scheduler through lost replies, concurrent workers and a manual retry", async () => {
			// A lost COMMIT reply leaves one linked, unclaimed generation zero.
			// Another creator cannot overwrite it, even after a long outage.
			const pending = await reserve();
			const where = { id: pending.job.id };
			// A history reset or a rule cascade cannot orphan an accepted job
			// while recovery still depends on the poll receipt.
			await expect(
				second.watchedObject.delete({ where: { id: pending.claim.id } }),
			).rejects.toMatchObject({ code: "P2003" });
			await expect(
				second.watchRule.delete({ where: { id: pending.rule.id } }),
			).rejects.toMatchObject({ code: "P2003" });
			const settled = await reserve();
			for (const status of ["RUNNING", "AWAITING_QC"] as const) {
				await first.encodingJob.update({
					where: { id: settled.job.id },
					data: { status },
				});
				await expect(
					second.watchRule.delete({ where: { id: settled.rule.id } }),
				).rejects.toMatchObject({ code: "P2003" });
			}
			await first.encodingJob.update({
				where: { id: settled.job.id },
				data: { status: "FINISHED" },
			});
			await expect(
				second.watchRule.delete({ where: { id: settled.rule.id } }),
			).resolves.toMatchObject({ id: settled.rule.id });
			const before = await second.encodingJob.count();
			await expect(queuedJob(pending.claim.id)).rejects.toThrow(
				"no longer active",
			);
			expect(await second.encodingJob.count()).toBe(before);
			await first.watchedObject.update({
				where: { id: pending.claim.id },
				data: { updatedAt: new Date(now.getTime() - 16 * 60_000) },
			});
			await first.watchRule.updateMany({ data: { enabled: false } });
			const enqueueEventJob = vi.fn(async (_jobId: string) => {});
			const submitPlan = vi.fn(async () => {
				throw new Error("Unexpected new submission");
			});
			const listPage = vi.fn(async () => {
				throw new Error("Unexpected scan");
			});
			let clock = now;
			const emitEvent = vi.fn(async () => {});
			const controller = createWatchSweep({
				prisma: second,
				enqueueEventJob,
				submitPlan,
				listPage,
				now: () => clock,
				uuid: randomUUID,
				emitEvent,
				headObject: headPoll,
				watchQueueState: async () => {
					if (enqueueEventJob.mock.calls.length === 2) {
						// A manual retry takes ownership during the queue read.
						await first.encodingJob.update({
							where,
							data: { queueGeneration: 1 },
						});
					}
					return "MISSING";
				},
			});
			// No wake hint, listener reconnect, or restart. Only scheduled
			// sweeps in the surviving worker see this disabled POLL rule.
			enqueueEventJob.mockRejectedValueOnce(new Error("Lost queue reply"));
			expect(await controller()).toMatchObject({ rulesSwept: 0, errors: 1 });
			expect(
				await second.watchedObject.findUnique({
					where: { id: pending.claim.id },
				}),
			).toMatchObject({
				state: "SUBMITTED",
				encodingJobId: pending.job.id,
			});
			expect(enqueueEventJob).toHaveBeenCalledExactlyOnceWith(pending.job.id);
			await controller();
			expect(enqueueEventJob).toHaveBeenCalledOnce();
			clock = new Date(clock.getTime() + 60_000);
			await Promise.all([controller(), controller()]);
			expect(enqueueEventJob.mock.calls).toEqual([
				[pending.job.id],
				[pending.job.id],
			]);
			// Neither the failed acknowledgement nor the reaper freed capacity.
			await first.watchRule.update({
				where: { id: pending.rule.id },
				data: { enabled: true },
			});
			expect(await claimStableWatchObjects(first, pending.rule.id)).toEqual([]);
			await first.watchRule.update({
				where: { id: pending.rule.id },
				data: { enabled: false },
			});
			clock = new Date(clock.getTime() + 60_000);
			await controller();
			expect(await first.encodingJob.findUnique({ where })).toMatchObject({
				queueGeneration: 1,
			});
			expect(enqueueEventJob).toHaveBeenCalledTimes(2);
			expect(emitEvent).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					kind: "WATCH_SUBMITTED",
					jobId: pending.job.id,
				}),
			);
			expect(submitPlan).not.toHaveBeenCalled();
			expect(listPage).not.toHaveBeenCalled();
			expect(await second.encodingJob.count()).toBe(before);
		});

		it("rotates a full page of queued jobs and skips consumer leases while recovering later disabled POLL receipts", async () => {
			const { rule } = await fixture(1, []);
			await first.watchRule.update({
				where: { id: rule.id },
				data: { enabled: false },
			});
			const ids = Array.from({ length: 68 }, () => randomUUID());
			const [lost, claimed, uncertain, another] = ids.slice(64);
			if (!lost || !claimed || !uncertain || !another)
				throw new Error("Missing watch fixture");
			await first.encodingJob.createMany({
				data: ids.map((id) => ({
					id,
					name: "Synthetic watch job",
					plan: {},
					stepLog: {},
					status: "QUEUED" as const,
				})),
			});
			await first.watchedObject.createMany({
				data: ids.map((encodingJobId, i) => ({
					watchRuleId: rule.id,
					objectKey: `${encodingJobId}.mp4`,
					...pollObservation,
					encodingJobId,
					state: "SUBMITTED" as const,
					updatedAt: new Date(now.getTime() - 60_000 + i),
				})),
			});
			const present = new Set<string>(ids.slice(0, 64));
			const watchQueueState = vi.fn(async (id: string) => {
				if (id === claimed)
					await first.encodingJob.update({
						where: { id },
						data: { attemptClaimedAt: now },
					});
				if (id === uncertain && !present.has(id)) {
					present.add(id);
					throw new Error("Uncertain Redis read");
				}
				return present.has(id) ? ("ACTIVE" as const) : ("MISSING" as const);
			});
			const enqueueEventJob = vi.fn(async (id: string) => {
				present.add(id);
			});
			const emitEvent = vi.fn(async () => {});
			let clock = now;
			const run = createWatchSweep({
				prisma: second,
				watchQueueState,
				headObject: headPoll,
				enqueueEventJob,
				emitEvent,
				listPage: async () => {
					throw new Error("Unexpected scan");
				},
				submitPlan: async () => {
					throw new Error("Unexpected submit");
				},
				now: () => clock,
				uuid: randomUUID,
			});
			expect(await run()).toMatchObject({ rulesSwept: 0, errors: 0 });
			expect(watchQueueState).toHaveBeenCalledTimes(64);
			expect(enqueueEventJob).not.toHaveBeenCalled();
			expect(emitEvent).not.toHaveBeenCalled();
			for (let round = 1; round <= 4; round++) {
				clock = new Date(clock.getTime() + 31_000);
				expect(await run()).toMatchObject({
					rulesSwept: 0,
					errors: round === 1 ? 1 : 0,
				});
				expect(enqueueEventJob.mock.calls).toEqual([[lost], [another]]);
				expect(emitEvent).toHaveBeenCalledTimes(2);
			}
			expect(
				await first.encodingJob.findUnique({ where: { id: claimed } }),
			).toMatchObject({ attemptClaimedAt: now });
			expect(
				await first.watchedObject.count({
					where: { watchRuleId: rule.id, state: "SUBMITTED" },
				}),
			).toBe(68);
		});

		it.each([
			"deleted",
			"overwritten",
			"untouched",
		] as const)("reconciles the %s POLL sighting without dropping current work across six scans", async (scenario) => {
			const { rule } = await fixture(1, []);
			const key = "candidate.mp4";
			const upload = { key, size: 200, lastModified: now.toISOString() };
			let current: typeof upload | undefined = upload;
			let clock = now;
			const headObject = vi.fn(async () => {
				if (!current)
					throw Object.assign(new Error("Not found"), {
						name: "NotFound",
						$metadata: { httpStatusCode: 404 },
					});
				return current;
			});
			const submitPlan = vi.fn<WatchSweepDeps["submitPlan"]>((_, __, id) =>
				queuedJob(id),
			);
			const run = createWatchSweep({
				prisma: first,
				listPage: async () => ({ objects: current ? [current] : [] }),
				headObject,
				submitPlan,
				now: () => clock,
				uuid: randomUUID,
			});
			// Exercise the deployed stop condition, including the positive control
			// for a current file that is still waiting for a second sighting.
			const source = join(
				__dirname,
				"../../../../deploy/aws-cpu-demo/host-scripts/workload.mjs",
			);
			const { conditions } = await import(pathToFileURL(source).href);
			const blocksStop = dbSql([conditions.WatchedObject]);
			const where = { watchRuleId: rule.id };
			const blockers: number[] = [];
			for (let pass = 1; pass <= 6; pass++) {
				if (pass === 2) {
					if (scenario === "deleted") current = undefined;
					if (scenario === "overwritten") current = { ...upload, size: 201 };
				}
				expect(await run()).toMatchObject({ rulesSwept: 1, errors: 0 });
				// Finish the synthetic job before inspecting the outstanding receipts.
				await second.encodingJob.updateMany({
					where: { name: "Synthetic watch job", status: "QUEUED" },
					data: { status: "FINISHED" },
				});
				const [pending] = await second.$queryRaw<
					{ n: number }[]
				>`SELECT count(*)::int AS n FROM "WatchedObject" j WHERE j."watchRuleId" = ${rule.id}::uuid AND (${blocksStop})`;
				blockers.push(pending?.n ?? -1);
				clock = new Date(clock.getTime() + rule.pollIntervalSec * 1000);
			}
			expect(blockers).toEqual([
				1,
				scenario === "overwritten" ? 1 : 0,
				0,
				0,
				0,
				0,
			]);
			expect(submitPlan).toHaveBeenCalledTimes(scenario === "deleted" ? 0 : 1);
			expect(
				await second.watchedObject.findFirst({
					where: { ...where, contentId: pollObservation.contentId },
				}),
			).toMatchObject(
				scenario === "untouched"
					? { state: "SUBMITTED", encodingJobId: expect.any(String) }
					: {
							state: "SKIPPED",
							encodingJobId: null,
							error: expect.any(String),
						},
			);
			expect(await otherTenant.watchedObject.count({ where })).toBe(0);
		});

		it("protects in-flight POLL sightings and rotates past unverifiable legacy rows", async () => {
			const { rule } = await fixture(1, []);
			const legacyKey = (i: number) => `legacy-${i}.mp4`;
			const rows = Array.from({ length: 10 }, (_, i) => ({
				watchRuleId: rule.id,
				objectKey: legacyKey(i),
				...pollObservation,
				state: "SEEN" as const,
				stableCount: 1,
				updatedAt: new Date(now.getTime() - 60_000 + i),
			}));
			await first.watchedObject.createMany({ data: rows });
			const where = { watchRuleId: rule.id };
			let clock = now;
			const headObject = vi.fn<NonNullable<WatchSweepDeps["headObject"]>>(
				async ({ key }) => {
					if (key === legacyKey(0)) {
						await second.watchedObject.updateMany({
							where: { ...where, objectKey: key },
							data: { stableCount: { increment: 1 } },
						});
					}
					if (key !== legacyKey(0) && key !== legacyKey(9))
						throw new Error("HEAD unavailable");
					throw Object.assign(new Error("Not found"), {
						statusCode: 404,
						name: "NotFound",
					});
				},
			);
			const run = createWatchSweep({
				prisma: first,
				listPage: async () => ({ objects: [] }),
				headObject,
				submitPlan: async () => {
					throw new Error("No stable work");
				},
				now: () => clock,
				uuid: randomUUID,
			});
			await run();
			const reads = headObject.mock.calls.length;
			expect(reads).toBeGreaterThan(0);
			expect(reads).toBeLessThan(rows.length);
			expect(
				await second.watchedObject.count({
					where: { ...where, state: "SEEN" },
				}),
			).toBe(10);
			clock = new Date(clock.getTime() + rule.pollIntervalSec * 1000);
			await run();
			expect(
				await second.watchedObject.findMany({
					where: { ...where, state: "SKIPPED" },
					select: { objectKey: true },
				}),
			).toEqual([{ objectKey: legacyKey(9) }]);
			expect(
				await second.watchedObject.count({
					where: { ...where, state: "SEEN" },
				}),
			).toBe(9);
		});

		it("rejects changed uploads before initial and recovered POLL delivery, retaining transient HEAD failures", async () => {
			const { objects } = await fixture(1, ["initial.mp4"]);
			const enqueueEventJob = vi.fn(async () => {});
			const emitEvent = vi.fn(async () => {});
			let clock = now;
			const headObject = vi.fn(headPoll);
			headObject.mockResolvedValueOnce({
				size: 200,
				lastModified: new Date(now.getTime() + 1).toISOString(),
			});
			const dispatch = createWatchSweep({
				prisma: first,
				enqueueEventJob,
				headObject,
				emitEvent,
				watchQueueState: async () => "MISSING",
				listPage: async () => ({ objects: [] }),
				submitPlan: (_plan, _provenance, objectId) => queuedJob(objectId),
				now: () => clock,
				uuid: randomUUID,
			});
			const linked = (id: string) =>
				first.watchedObject.findUniqueOrThrow({
					where: { id },
					include: { encodingJob: true },
				});
			expect(await dispatch()).toMatchObject({ errors: 1, submitted: 0 });
			const initial = objects[0];
			if (!initial) throw new Error("Missing initial POLL fixture");
			expect(await linked(initial.id)).toMatchObject({
				state: "ERROR",
				encodingJob: { status: "ERROR" },
			});
			const lost = await reserve();
			await first.watchRule.updateMany({ data: { enabled: false } });
			clock = new Date(now.getTime() + 120_000);
			headObject.mockRejectedValueOnce({ statusCode: 503 });
			expect(await dispatch()).toMatchObject({ errors: 1, submitted: 0 });
			expect(await linked(lost.claim.id)).toMatchObject({
				state: "SUBMITTED",
				encodingJob: { id: lost.job.id, status: "QUEUED" },
			});
			clock = new Date(clock.getTime() + 60_000);
			headObject.mockResolvedValueOnce({
				size: 201,
				lastModified: now.toISOString(),
			});
			expect(await dispatch()).toMatchObject({ errors: 1, submitted: 0 });
			expect(await linked(lost.claim.id)).toMatchObject({
				state: "ERROR",
				encodingJob: { id: lost.job.id, status: "ERROR" },
			});
			const stale = await reserve();
			await first.watchRule.updateMany({ data: { enabled: false } });
			await second.watchedObject.create({
				data: {
					watchRuleId: stale.rule.id,
					objectKey: stale.claim.objectKey,
					state: "SEEN",
					contentId: `201:${clock.getTime()}`,
					size: 201n,
					mtimeMs: clock.getTime(),
					createdAt: clock,
				},
			});
			expect(await dispatch()).toMatchObject({ errors: 1, submitted: 0 });
			expect(await linked(stale.claim.id)).toMatchObject({
				state: "ERROR",
				encodingJob: { id: stale.job.id, status: "ERROR" },
			});
			expect(headObject).toHaveBeenCalledTimes(3);
			expect(emitEvent).toHaveBeenCalledTimes(3);
			expect(enqueueEventJob).not.toHaveBeenCalled();
		});

		it("reconciles only interrupted Watch retries or overrides under the exact generation, marker, lease and grace period", async () => {
			const { rule } = await fixture(1, []);
			await first.watchRule.update({
				where: { id: rule.id },
				data: { enabled: false },
			});
			const earlier = new Date(now.getTime() - 90_000);
			const create = async (
				marker: "RETRY" | "QC_OVERRIDE" | null,
				updatedAt = earlier,
			) => {
				const row = await first.encodingJob.create({
					data: {
						name: "Synthetic watch job",
						plan: {},
						stepLog: {},
						status: "QUEUED",
						queueGeneration: 2,
						watchHandoff: marker,
						updatedAt,
						qcOverriddenAt: marker === "QC_OVERRIDE" ? earlier : null,
					},
				});
				const receipt = await first.watchedObject.create({
					data: {
						watchRuleId: rule.id,
						objectKey: `${row.id}.mp4`,
						...pollObservation,
						encodingJobId: row.id,
						updatedAt: earlier,
						state: marker === "RETRY" ? "ERROR" : "SUBMITTED",
					},
				});
				return { jobId: row.id, receiptId: receipt.id };
			};
			const missing = await create("RETRY");
			const rejected = await create("QC_OVERRIDE");
			const terminal = await create("RETRY");
			const interrupted = await create("QC_OVERRIDE");
			const active = await create("RETRY");
			const recent = await create("RETRY", now);
			const leased = await create("RETRY");
			const retried = await create("RETRY");
			const changed = await create("RETRY");
			const refreshed = await create("RETRY");
			const ordinary = await create(null);
			const unknown = await create("RETRY");
			const watchQueueState = vi.fn(async (id: string, generation: number) => {
				if (generation !== 2) throw new Error("Unexpected generation");
				if (id === active.jobId) return "ACTIVE" as const;
				if (id === unknown.jobId) throw new Error("Redis unavailable");
				if (id === leased.jobId)
					await first.encodingJob.update({
						where: { id },
						data: { attemptClaimedAt: now, updatedAt: earlier },
					});
				if (id === retried.jobId)
					await first.encodingJob.update({
						where: { id },
						data: { queueGeneration: 3, updatedAt: earlier },
					});
				if (id === changed.jobId)
					await first.encodingJob.update({
						where: { id },
						data: { watchHandoff: null, updatedAt: earlier },
					});
				if (id === refreshed.jobId)
					await first.encodingJob.update({
						where: { id },
						data: { updatedAt: now },
					});
				return id === terminal.jobId || id === rejected.jobId
					? ("TERMINAL" as const)
					: ("MISSING" as const);
			});
			const enqueueEventJob = vi.fn(async () => {});
			const emitEvent = vi.fn(async () => {});
			const headObject = vi.fn(headPoll);
			const run = (prisma: AppPrismaClient) =>
				createWatchSweep({
					prisma,
					watchQueueState,
					enqueueEventJob,
					emitEvent,
					headObject,
					now: () => now,
					uuid: randomUUID,
					submitPlan: async () => {
						throw new Error("Unexpected resubmission");
					},
					listPage: async () => {
						throw new Error("Unexpected listing");
					},
				})();
			await run(otherTenant);
			expect(watchQueueState).not.toHaveBeenCalled();
			await Promise.all([run(first), run(second)]);
			expect(watchQueueState).not.toHaveBeenCalledWith(recent.jobId, 2);
			expect(watchQueueState).not.toHaveBeenCalledWith(ordinary.jobId, 2);
			expect(watchQueueState).toHaveBeenCalledWith(missing.jobId, 2);
			expect(watchQueueState).toHaveBeenCalledWith(terminal.jobId, 2);
			const job = (id: string) =>
				first.encodingJob.findUniqueOrThrow({ where: { id } });
			for (const item of [missing, terminal, rejected, interrupted]) {
				expect(await job(item.jobId)).toMatchObject({
					status: item === missing || item === terminal ? "ERROR" : "QC_FAILED",
					queueGeneration: 2,
					watchHandoff: null,
					qcOverriddenAt: null,
				});
				expect(
					await first.watchedObject.findUnique({
						where: { id: item.receiptId },
					}),
				).toMatchObject({
					state: "ERROR",
					encodingJobId: item.jobId,
					error: expect.stringContaining("interrupted"),
				});
			}
			for (const item of [
				active,
				recent,
				leased,
				retried,
				changed,
				ordinary,
				unknown,
				refreshed,
			]) {
				expect((await job(item.jobId)).status).toBe("QUEUED");
			}
			await run(first);
			expect(emitEvent).toHaveBeenCalledTimes(4);
			expect(headObject).not.toHaveBeenCalled();
			expect(enqueueEventJob).not.toHaveBeenCalled();
		});

		it("releases abandoned QUEUED claims only for the exact expired owner and a lost or terminal delivery", async () => {
			const { rule } = await fixture(1, []);
			await first.watchRule.update({
				where: { id: rule.id },
				data: { enabled: false },
			});
			const boundary = new Date(now.getTime() - ENCODING_ATTEMPT_LEASE_MS);
			const expired = new Date(boundary.getTime() - 1);
			const create = async (
				generation: number,
				options: {
					lease?: Date;
					override?: boolean;
					running?: boolean;
					stopping?: boolean;
					continuation?: boolean;
				} = {},
			) => {
				const job = await first.encodingJob.create({
					data: {
						name: "Synthetic watch job",
						plan: {},
						stepLog: options.stopping ? [{ roleDeliveryBlocked: true }] : [],
						status: options.running ? "RUNNING" : "QUEUED",
						queueGeneration: generation,
						watchHandoff: null,
						watchContinuationId: options.continuation ? randomUUID() : null,
						attemptClaimedAt: options.lease ?? expired,
						qcOverriddenAt: options.override ? expired : null,
						updatedAt: expired,
					},
				});
				const receipt = await first.watchedObject.create({
					data: {
						watchRuleId: rule.id,
						objectKey: `${job.id}.mp4`,
						...pollObservation,
						encodingJobId: job.id,
						updatedAt: expired,
						state: generation > 0 && !options.override ? "ERROR" : "SUBMITTED",
					},
				});
				return { id: job.id, receipt: receipt.id };
			};
			const initial = await create(0);
			const failed = await create(0);
			const retry = await create(3);
			const override = await create(4, { override: true });
			const busy = await create(2);
			const unknown = await create(0);
			const renewed = await create(2);
			const retryRace = await create(2);
			const receiptRace = await create(0);
			const stampRace = await create(2, { override: true });
			const protectedClaims = [
				await create(0, { lease: boundary }),
				await create(2, { lease: now }),
				await create(2, { running: true }),
				await create(2, { stopping: true }),
				await create(2, { continuation: true }),
			];
			const watchQueueState = vi.fn(async (id: string, generation: number) => {
				if (id === busy.id) return "ACTIVE" as const;
				if (id === unknown.id) throw new Error("Queue state unknown");
				if (id === renewed.id)
					await first.encodingJob.update({
						where: { id },
						data: {
							attemptClaimedAt: new Date(expired.getTime() - 1),
							updatedAt: expired,
						},
					});
				if (id === retryRace.id)
					await first.encodingJob.update({
						where: { id },
						data: { queueGeneration: generation + 1, updatedAt: expired },
					});
				if (id === stampRace.id)
					await first.encodingJob.update({
						where: { id },
						data: { qcOverriddenAt: null, updatedAt: expired },
					});
				if (id === receiptRace.id)
					await first.watchedObject.update({
						where: { id: receiptRace.receipt },
						data: { updatedAt: new Date(now.getTime() + 1) },
					});
				return id === override.id || id === failed.id
					? ("TERMINAL" as const)
					: ("MISSING" as const);
			});
			const emitEvent = vi.fn(async () => {});
			const enqueueEventJob = vi.fn(async () => {});
			const forbidden = vi.fn(async (): Promise<never> => {
				throw new Error("Unexpected input or job creation");
			});
			const run = (prisma: AppPrismaClient) =>
				createWatchSweep({
					prisma,
					watchQueueState,
					enqueueEventJob,
					emitEvent,
					headObject: forbidden,
					now: () => now,
					uuid: randomUUID,
					submitPlan: forbidden,
					listPage: forbidden,
				})();
			await run(otherTenant);
			expect(watchQueueState).not.toHaveBeenCalled();
			await Promise.all([run(first), run(second)]);
			await run(first);
			const job = (id: string) =>
				first.encodingJob.findUniqueOrThrow({ where: { id } });
			for (const item of [initial, failed, retry, override]) {
				expect(await job(item.id)).toMatchObject({
					status: item === override ? "QC_FAILED" : "ERROR",
					attemptClaimedAt: null,
					watchHandoff: null,
					qcOverriddenAt: null,
					queueGeneration: item === override ? 4 : item === retry ? 3 : 0,
				});
				expect(
					await first.watchedObject.findUnique({ where: { id: item.receipt } }),
				).toMatchObject({
					state: "ERROR",
					encodingJobId: item.id,
					error: expect.stringContaining("interrupted"),
				});
			}
			for (const item of protectedClaims)
				expect(watchQueueState).not.toHaveBeenCalledWith(
					item.id,
					expect.anything(),
				);
			for (const item of [
				busy,
				unknown,
				renewed,
				retryRace,
				receiptRace,
				stampRace,
			]) {
				const row = await job(item.id);
				expect(row.status).toBe("QUEUED");
				expect(row.attemptClaimedAt).not.toBeNull();
			}
			expect(watchQueueState).toHaveBeenCalledWith(initial.id, 0);
			expect(watchQueueState).toHaveBeenCalledWith(override.id, 4);
			expect(emitEvent).toHaveBeenCalledTimes(4);
			expect(enqueueEventJob).not.toHaveBeenCalled();
			expect(forbidden).not.toHaveBeenCalled();
		});

		it("reconciles lost RUNNING Watch deliveries under their expired lease and stops only an owned remote encoding", async () => {
			const { rule } = await fixture(1, []);
			await first.watchRule.update({
				where: { id: rule.id },
				data: { enabled: false },
			});
			const { id: accountId } = await first.bitmovinAccount.create({
				data: {
					label: "Synthetic orphan fixture",
					encryptedApiKey: "not-decrypted",
				},
			});
			const expired = new Date(now.getTime() - ENCODING_ATTEMPT_LEASE_MS - 1);
			const create = async (generation: number, kind = "ordinary") => {
				const resourceId = randomUUID();
				const job = await first.encodingJob.create({
					data: {
						name: "Synthetic watch job",
						status: "RUNNING",
						createdBy:
							kind === "unrelated" ? "user:fixture" : "worker:watch-sweep",
						queueGeneration: generation,
						watchContinuationId: kind === "continuation" ? randomUUID() : null,
						attemptClaimedAt: kind === "live" ? now : expired,
						updatedAt: expired,
						remoteStopRequestedAt: kind === "stop" ? now : null,
						cancelRequested: kind === "cancel" || kind === "role-cancel",
						qcOverriddenAt: kind === "override" ? expired : null,
						plan: {
							outputs: [
								{ kind: kind === "role-cancel" ? "S3_ROLE_BASED" : "S3" },
							],
						},
						bitmovinAccountId: accountId,
						bitmovinEncodingId: resourceId,
						encoderStoppedConfirmedFor:
							kind === "confirmed" ? resourceId : null,
						stepLog:
							kind === "pre-start"
								? []
								: [
										{
											step: "encoding",
											kind: "CREATE_ENCODING",
											payload: {},
											refs: {},
											status: "DONE",
											resourceId,
											...(kind === "manifest" && { roleDeliveryBlocked: true }),
										},
									],
					},
				});
				if (kind !== "unrelated")
					await first.watchedObject.create({
						data: {
							watchRuleId: rule.id,
							objectKey: `${job.id}.mp4`,
							...pollObservation,
							encodingJobId: job.id,
							updatedAt: expired,
							state: generation ? "ERROR" : "SUBMITTED",
						},
					});
				return {
					id: job.id,
					resourceId,
					generation,
					key: watchDeliveryId(job.id, generation),
				};
			};
			const interrupted = await create(0, "pre-start");
			const canceled = await create(0, "cancel");
			const manual = await create(4, "override");
			const confirmed = await create(1, "confirmed");
			const retryWins = await create(3);
			const active = await create(0);
			const uncertain = await create(1);
			const wrongAttempt = await create(2);
			const foreign = await create(1);
			const renewed = await create(4);
			const lost = await create(0);
			const signedStop = await create(0);
			const untouched = [
				await create(0, "live"),
				await create(3, "continuation"),
				await create(2, "manifest"),
				await create(0, "role-cancel"),
				await create(1, "stop"),
				await create(0, "unrelated"),
			];
			const attempts = [
				interrupted,
				canceled,
				manual,
				confirmed,
				retryWins,
				active,
				uncertain,
				wrongAttempt,
				foreign,
				renewed,
				lost,
				signedStop,
			];
			const getJob = vi.fn(async (key: string) => {
				const row = attempts.find((x) => x.key === key);
				if (!row) throw new Error("Unknown delivery");
				// Renew or transfer ownership after the sweep's first read.
				if (row === renewed || row === lost || row === signedStop)
					await first.encodingJob.update({
						where: { id: row.id },
						data: {
							updatedAt: expired,
							...(row === renewed
								? { attemptClaimedAt: new Date(expired.getTime() - 1) }
								: row === lost
									? { queueGeneration: 1 }
									: { remoteStopRequestedAt: now }),
						},
					});
				if (row === interrupted || row === manual) return undefined;
				return {
					id: key,
					name: "orchestrate",
					data: {
						organizationId:
							row === foreign ? organizations[1] : organizations[0],
						payload: {
							encodingJobId: row.id,
							queueGeneration:
								row === wrongAttempt ? row.generation - 1 : row.generation,
						},
					},
					getState: async () =>
						row === active
							? "active"
							: row === uncertain
								? "unknown"
								: row === confirmed
									? "completed"
									: "failed",
				};
			});
			const queue = tenantQueue({ getJob } as unknown as Queue);
			const getEncodingStatus = vi.fn(async (id: string) => {
				// The queue loss was real, but a new authorization won the race
				// between reading ERROR and writing the irreversible stop intent.
				if (id === retryWins.resourceId)
					await first.encodingJob.update({
						where: { id: retryWins.id },
						data: {
							queueGeneration: 4,
							status: "QUEUED",
							watchHandoff: "RETRY",
						},
					});
				return { status: "RUNNING" };
			});
			const stopEncoding = vi.fn(async (_id: string) => {});
			const makeSdk = vi.fn(
				() => ({ getEncodingStatus, stopEncoding }) as unknown as SdkOps,
			);
			const forbidden = vi.fn(async (): Promise<never> => {
				throw new Error("Unexpected job, upload or queue operation");
			});
			const emitEvent = vi.fn(async () => {});
			const run = (
				prisma: AppPrismaClient,
				organizationId = organizations[0] as string,
			) =>
				runInOrganization(organizationId, () =>
					createWatchSweep({
						prisma,
						emitEvent,
						now: () => now,
						uuid: randomUUID,
						submitPlan: forbidden,
						listPage: forbidden,
						headObject: forbidden,
						enqueueEventJob: forbidden,
						watchQueueState: (id, generation) =>
							watchQueueState(queue, id, generation),
						stopRemoteDeps: () => ({
							prisma,
							makeSdk,
							revealBitmovinAccount: async () => ({
								apiKey: "synthetic",
								tenantOrgId: null,
							}),
						}),
					})(),
				);
			await run(otherTenant, organizations[1]);
			expect(getJob).not.toHaveBeenCalled();
			await Promise.all([run(first), run(second)]);
			await run(first);
			const read = (id: string) =>
				first.encodingJob.findUniqueOrThrow({ where: { id } });
			for (const item of [interrupted, canceled, manual, confirmed]) {
				expect(await read(item.id)).toMatchObject({
					status: "ERROR",
					queueGeneration: item.generation,
					attemptClaimedAt: null,
					cancelRequested: item === canceled,
					qcOverriddenAt: item === manual ? expired : null,
					remoteStopRequestedAt:
						item === canceled || item === manual ? expect.any(Date) : null,
				});
				expect(
					await first.watchedObject.findFirst({
						where: { encodingJobId: item.id },
					}),
				).toMatchObject({
					state: "ERROR",
					error: expect.stringContaining("interrupted"),
				});
			}
			expect(await read(retryWins.id)).toMatchObject({
				status: "QUEUED",
				queueGeneration: 4,
				remoteStopRequestedAt: null,
			});
			for (const item of [
				...untouched,
				active,
				uncertain,
				wrongAttempt,
				foreign,
				renewed,
				lost,
				signedStop,
			])
				expect((await read(item.id)).status).toBe("RUNNING");
			for (const item of untouched)
				expect(getJob).not.toHaveBeenCalledWith(item.key);
			for (const item of attempts)
				expect(getJob).toHaveBeenCalledWith(item.key);
			expect(emitEvent).toHaveBeenCalledTimes(5);
			expect(forbidden).not.toHaveBeenCalled();
			expect(makeSdk).toHaveBeenCalledWith(
				expect.objectContaining({
					orphanStopOnly: true,
					bitmovinAccountId: accountId,
				}),
			);
			expect(getEncodingStatus).toHaveBeenCalledTimes(3);
			expect(stopEncoding).toHaveBeenCalledTimes(2);
			expect(stopEncoding).toHaveBeenCalledWith(canceled.resourceId);
			expect(stopEncoding).toHaveBeenCalledWith(manual.resourceId);
		});

		const queueEventJob =
			(prisma: AppPrismaClient): WatchSweepDeps["submitPlan"] =>
			async (_plan, _provenance, objectId, _mode, output) => {
				if (!objectId)
					throw new Error("An event dispatch must identify its claim");
				const job = await createWatchEncodingJob(
					prisma,
					{
						name: "Synthetic event job",
						plan: {},
						stepLog: {},
						status: "QUEUED",
					},
					objectId,
					"EVENT",
					output,
				);
				return { ok: true, id: job.id, plan: {} as never, issues: [] };
			};

		it.each([
			"admission",
			"validation",
			"refusal",
		] as const)("holds managed receipts after a revision race at %s", async (phase) => {
			const {
				rule,
				objects: [receipt],
			} = await fixture(1, ["in/show.mp4"], "AWS_S3_EVENT");
			if (!receipt) throw Error("Missing fixture");
			await first.watchRule.update({
				where: { id: rule.id },
				data: { awsManagedEventRouting: true },
			});
			await first.watchedObject.update({
				where: { id: receipt.id },
				data: { acceptedConfigRevision: 1, acceptedEventTime: now },
			});
			if (phase === "validation")
				await first.preset.update({
					where: { id: rule.presetId },
					data: { body: {} },
				});
			let stale = true;
			const edit = async () => {
				if (!stale) return;
				stale = false;
				await second.watchRule.update({
					where: { id: rule.id },
					data: { configRevision: { increment: 1 } },
				});
			};
			const submit = queueEventJob(first);
			const controller = createWatchSweep({
				prisma: phase === "validation" ? observeRuleLock(first, edit) : first,
				listPage: async () => {
					throw Error("Not a polling rule");
				},
				headObject: async () => ({
					size: 200,
					etag: eventEtag,
					versionId: "version-0",
				}),
				submitPlan: async (...args) => {
					await edit();
					if (phase === "refusal")
						return {
							ok: false,
							message: "Refused",
							code: "VALIDATION",
							issues: [],
						};
					return submit(...args);
				},
				now: () => now,
				uuid: randomUUID,
			});
			const before = await first.encodingJob.count();
			await controller.processEventRule(rule.id);
			expect(stale).toBe(false);
			expect(await first.encodingJob.count()).toBe(before);
			expect(
				await first.watchedObject.findUnique({ where: { id: receipt.id } }),
			).toMatchObject({
				state: "ERROR",
				holdReason: "WATCH_CONFIG_REVISION_CHANGED",
				acceptedConfigRevision: 1,
				encodingJobId: null,
			});
		});
		it("defers stale event plans and checks output collisions after refreshing the rule", async () => {
			const keys = ["in/a/film.mp4", "in/b/film.mov", "in/c/other.mp4"];
			const { rule } = await fixture(3, keys, "AWS_S3_EVENT");
			let change: (() => Promise<unknown>) | undefined;
			const enqueueEventJob = vi.fn(async () => {});
			const controller = createWatchSweep({
				prisma: first,
				listPage: async () => {
					throw Error("no list");
				},
				submitPlan: queueEventJob(first),
				enqueueEventJob,
				headObject: async ({ key }) => {
					const edit = change;
					change = undefined;
					await edit?.();
					return {
						size: 200,
						etag: eventEtag,
						versionId: `version-${keys.indexOf(key)}`,
					};
				},
				now: () => now,
				uuid: randomUUID,
			});
			const before = await first.encodingJob.count();
			for (const update of [
				() =>
					second.watchRule.update({
						where: { id: rule.id },
						data: { outputPrefixTemplate: "out/{basename}" },
					}),
				() =>
					second.preset.update({
						where: { id: rule.presetId },
						data: { revision: { increment: 1 } },
					}),
			]) {
				// Another operator saved a new launch target while HEAD was in flight.
				change = update;
				expect(await controller.processEventRule(rule.id)).toEqual({
					submitted: 0,
					errors: 0,
				});
				expect(change).toBeUndefined();
				expect(enqueueEventJob).not.toHaveBeenCalled();
				expect(await first.encodingJob.count()).toBe(before);
				expect(
					await first.watchedObject.count({
						where: {
							watchRuleId: rule.id,
							state: "STABLE",
							encodingJobId: null,
						},
					}),
				).toBe(3);
			}
			expect(await controller.processEventRule(rule.id)).toMatchObject({
				submitted: 2,
				errors: 1,
			});
			expect(enqueueEventJob).toHaveBeenCalledTimes(2);
			expect(
				await first.watchedObject.findMany({
					where: { watchRuleId: rule.id },
					orderBy: { objectKey: "asc" },
				}),
			).toMatchObject([
				{ state: "SUBMITTED", watchOutputPrefix: "out/film" },
				{
					state: "ERROR",
					encodingJobId: null,
					watchOutputPrefix: null,
					error: expect.stringContaining("output directory"),
				},
				{ state: "SUBMITTED", watchOutputPrefix: "out/other" },
			]);
		});

		function sweep(
			prisma: AppPrismaClient,
			submit = queuedJob,
			list: WatchSweepDeps["listPage"] = async () => ({ objects: [] }),
		) {
			return createWatchSweep({
				prisma,
				listPage: list,
				submitPlan: (_plan, _provenance, objectId) => submit(objectId),
				now: () => now,
				uuid: randomUUID,
			});
		}

		it.each([
			"GCS_PUBSUB",
			"AZURE_EVENT_GRID",
		] as const)("recovers %s and submits only the current object, without a scan", async (triggerMode) => {
			const { rule } = await fixture(2, [], triggerMode);
			const azure = triggerMode === "AZURE_EVENT_GRID";
			const source = azure
				? { provider: "AZURE_BLOB", accountName: "sample" }
				: { provider: "GCS_SERVICE_ACCOUNT" };
			const s3Event = azure
				? { provider: "AZURE_BLOB", accountName: "sample", etag: "0x123" }
				: { provider: "GCS_SERVICE_ACCOUNT", generation: "123" };
			for (const [index, objectKey] of ["changed.mp4", "fresh.mp4"].entries()) {
				await first.watchedObject.create({
					data: {
						watchRuleId: rule.id,
						objectKey,
						state: "STABLE",
						size: 200n,
						contentId: "cloud-upload",
						s3Event,
						createdAt: new Date(now.getTime() + index),
					},
				});
			}
			const submitPlan = vi.fn(queueEventJob(first));
			const listPage = vi.fn(async () => ({ objects: [] }));
			const controller = createWatchSweep({
				prisma: first,
				listPage,
				submitPlan,
				headObject: async ({ key, source: actual }) => {
					expect(actual).toEqual(source);
					const version = key === "fresh.mp4" ? "123" : "456";
					return azure
						? { size: 200, etag: `"0x${version}"`, versionId: "optional" }
						: { size: 200, generation: version };
				},
				now: () => now,
				uuid: randomUUID,
			});
			await controller.recoverEventRules();
			expect(submitPlan).toHaveBeenCalledTimes(1);
			expect(submitPlan.mock.calls[0]?.[0]).toMatchObject({
				...(!azure && {
					outputs: [
						{
							kind: "AZURE",
							container: "out",
							expectedAccountName: "deliveryacct",
						},
					],
				}),
				inputs: [
					azure
						? {
								kind: "AZURE",
								container: rule.bucket,
								expectedAccountName: "sample",
							}
						: { kind: "GCS_SERVICE_ACCOUNT", bucket: rule.bucket },
				],
				ingest: expect.arrayContaining([
					expect.objectContaining({ inputPath: "fresh.mp4" }),
				]),
			});
			expect(
				await first.watchedObject.findMany({
					where: { watchRuleId: rule.id },
					orderBy: { objectKey: "asc" },
					select: { state: true },
				}),
			).toEqual([{ state: "SKIPPED" }, { state: "SUBMITTED" }]);
			expect(listPage).not.toHaveBeenCalled();
		});

		it("wakes from a committed S3 receipt and job completion without listing storage", async () => {
			const { rule } = await fixture(1, [], "AWS_S3_EVENT");
			expect(rule).toMatchObject({ enabled: false, eventEnabled: true });
			// The previous worker selected all enabled rules by this predicate.
			expect(
				await first.watchRule.findMany({
					where: { enabled: true, id: rule.id },
					select: { id: true },
				}),
			).toEqual([]);
			await expect(
				first.watchRule.update({
					where: { id: rule.id },
					data: { enabled: true },
				}),
			).rejects.toThrow("WatchRule_trigger_arming_check");
			const firstSubmitted = barrier();
			const secondSubmitted = barrier();
			const fences = new Map<string, ReturnType<typeof barrier>>();
			const hints: string[] = [];
			const drainPriorHints = async () => {
				const id = randomUUID();
				const seen = barrier();
				fences.set(id, seen);
				await first.$executeRaw`SELECT bitovp_notify_watch_rule(${rule.organizationId}::uuid,${id}::uuid)`;
				await bounded(seen.ready, "Watch notification fence was lost");
			};
			const ready = barrier();
			const listPage = vi.fn(async () => ({ objects: [] }));
			const headObject = vi.fn(async ({ key }: { key: string }) => ({
				size: 200,
				etag: `"${eventEtag}"`,
				versionId: key === "a.mp4" ? "version-0" : "version-1",
			}));
			const submitPlan = vi.fn(queueEventJob(first));
			const controller = createWatchSweep({
				prisma: first,
				listPage,
				headObject,
				submitPlan,
				now: () => now,
				uuid: randomUUID,
				emitEvent: async (event) => {
					if (event.kind === "WATCH_SUBMITTED")
						(event.objectPath === "a.mp4"
							? firstSubmitted
							: secondSubmitted
						).release();
				},
			});
			const failed = vi.fn();
			const wake = createInboundWakePump({
				dispatch: async ({ eventId }) => {
					await controller.processEventRule(eventId);
				},
				recover: controller.recoverEventRules,
				failed,
			});
			const close = listenForDatabaseNotifications({
				databaseUrl: runtimeUrl as string,
				channel: "bitovp_watch_folder",
				ready() {
					wake.recover();
					ready.release();
				},
				unavailable: failed,
				message(payload) {
					const hint = parseInboundWebhookNotification(payload);
					if (hint?.organizationId !== rule.organizationId) return;
					if (fences.has(hint.eventId)) {
						fences.get(hint.eventId)?.release();
						return;
					}
					hints.push(hint.eventId);
					wake.message(hint);
				},
			});
			try {
				await bounded(ready.ready, "Watch listener did not connect");
				await first.$transaction(async (tx) => {
					for (const [index, objectKey] of ["a.mp4", "b.mp4"].entries()) {
						await tx.watchedObject.create({
							data: {
								watchRuleId: rule.id,
								objectKey,
								state: "STABLE",
								createdAt: new Date(now.getTime() + index),
								...s3Upload(index),
							},
						});
					}
				});
				await bounded(
					firstSubmitted.ready,
					"S3 receipt did not wake the worker",
				);
				expect(submitPlan).toHaveBeenCalledTimes(1);
				expect(headObject).toHaveBeenCalledTimes(1);
				const a = await first.watchedObject.findFirstOrThrow({
					where: { watchRuleId: rule.id, objectKey: "a.mp4" },
				});
				if (!a.encodingJobId) throw new Error("Watch job was not linked");
				await first.encodingJob.update({
					where: { id: a.encodingJobId },
					data: { status: "RUNNING" },
				});
				await drainPriorHints();
				hints.length = 0;
				await first.encodingJob.update({
					where: { id: a.encodingJobId },
					data: { status: "AWAITING_QC" },
				});
				await drainPriorHints();
				expect(hints).toEqual([]);
				await controller.processEventRule(rule.id);
				expect(submitPlan).toHaveBeenCalledTimes(1);
				expect(headObject).toHaveBeenCalledTimes(1);
				await first.encodingJob.update({
					where: { id: a.encodingJobId },
					data: { status: "FINISHED" },
				});
				await bounded(
					secondSubmitted.ready,
					"Completion did not release the pending S3 upload",
				);
				expect(hints).toContain(rule.id);
				expect(submitPlan).toHaveBeenCalledTimes(2);
				expect(listPage).not.toHaveBeenCalled();
				expect(failed).not.toHaveBeenCalled();
			} finally {
				await close();
				await wake.close();
			}
		});

		it.each([
			"GCS_PUBSUB",
			"AZURE_EVENT_GRID",
		] as const)("admits a healthy %s key at capacity one while an older HEAD times out", async (mode) => {
			const { rule } = await fixture(1, [], mode);
			const azure = mode === "AZURE_EVENT_GRID";
			const s3Event = azure
				? { provider: "AZURE_BLOB", accountName: "sample", etag: "0x123" }
				: { provider: "GCS_SERVICE_ACCOUNT", generation: "123" };
			const keys = ["slow.mp4", "ready.mp4"];
			await first.watchedObject.createMany({
				data: keys.map((objectKey, index) => ({
					watchRuleId: rule.id,
					objectKey,
					state: "STABLE" as const,
					size: 200n,
					contentId: "upload",
					s3Event,
					createdAt: new Date(now.getTime() + index),
					updatedAt: now,
				})),
			});
			const submitPlan = vi.fn(queueEventJob(first));
			const listPage = vi.fn(async () => ({ objects: [] }));
			let unavailable = true;
			const seen: string[] = [];
			const dispatch = createWatchSweep({
				prisma: first,
				submitPlan,
				listPage,
				headObject: async ({ key }) => {
					seen.push(key);
					if (key === "slow.mp4" && unavailable)
						throw new Error("HEAD timed out");
					return azure
						? { size: 200, etag: '"0x123"' }
						: { size: 200, generation: "123" };
				},
				now: () => now,
				uuid: randomUUID,
			});
			await expect(dispatch.processEventRule(rule.id)).rejects.toThrow(
				"HEAD timed out",
			);
			expect(seen).toEqual(keys);
			const receipts = () =>
				first.watchedObject.findMany({
					where: { watchRuleId: rule.id },
					orderBy: { createdAt: "asc" },
				});
			const [slow, ready] = await receipts();
			expect(slow).toMatchObject({
				state: "STABLE",
				encodingJobId: null,
				s3Event,
				error: null,
			});
			expect(ready).toMatchObject({
				state: "SUBMITTED",
				encodingJobId: expect.any(String),
			});
			await dispatch.processEventRule(rule.id);
			expect(seen).toEqual(keys);
			if (!ready?.encodingJobId) throw new Error("Missing admitted job");
			await first.encodingJob.update({
				where: { id: ready.encodingJobId },
				data: { status: "FINISHED" },
			});
			unavailable = false;
			await dispatch.recoverEventRules();
			expect((await receipts())[0]).toMatchObject({
				state: "SUBMITTED",
				encodingJobId: expect.any(String),
			});
			expect(submitPlan).toHaveBeenCalledTimes(2);
			expect(listPage).not.toHaveBeenCalled();
		});

		it("rotates a bounded page of unreachable event keys across workers", async () => {
			const keys = ["first.mp4", "second.mp4", "ready.mp4"];
			const { rule } = await fixture(1, keys, "AWS_S3_EVENT");
			const seen: string[] = [];
			const dispatch = (prisma: AppPrismaClient) =>
				createWatchSweep({
					prisma,
					submitPlan: queueEventJob(prisma),
					listPage: async () => ({ objects: [] }),
					headObject: async ({ key }) => {
						seen.push(key);
						if (key !== "ready.mp4") throw new Error("HEAD unavailable");
						return { size: 200, etag: eventEtag, versionId: "version-2" };
					},
					now: () => now,
					uuid: randomUUID,
				});
			await expect(dispatch(first).processEventRule(rule.id)).rejects.toThrow(
				"HEAD unavailable",
			);
			expect(seen).toEqual(keys.slice(0, 2));
			await expect(
				dispatch(second).processEventRule(rule.id),
			).resolves.toMatchObject({ submitted: 1 });
			expect(seen).toEqual(keys);
			expect(
				await first.watchedObject.count({
					where: { watchRuleId: rule.id, state: "STABLE", encodingJobId: null },
				}),
			).toBe(2);
		});

		it("keeps an interrupted linked event intact while filling another free slot", async () => {
			const { rule, objects } = await fixture(
				2,
				["linked.mp4", "ready.mp4"],
				"AWS_S3_EVENT",
			);
			const [linked, ready] = objects;
			if (!linked || !ready) throw new Error("Missing test inputs");
			const job = await createWatchEncodingJob(
				first,
				{
					name: "Synthetic event job",
					status: "QUEUED",
					plan: {},
					stepLog: {},
				},
				linked.id,
				"EVENT",
				rendered(rule, `out/${linked.id}`),
			);
			const enqueueEventJob = vi.fn(async () => {});
			const dispatch = createWatchSweep({
				prisma: first,
				submitPlan: queueEventJob(first),
				enqueueEventJob,
				listPage: async () => ({ objects: [] }),
				headObject: async ({ key }) => {
					if (key === "linked.mp4") throw new Error("HEAD unavailable");
					return { size: 200, etag: eventEtag, versionId: "version-1" };
				},
				now: () => now,
				uuid: randomUUID,
			});
			await expect(dispatch.processEventRule(rule.id)).rejects.toThrow(
				"HEAD unavailable",
			);
			expect(
				await first.watchedObject.findUnique({ where: { id: linked.id } }),
			).toMatchObject({ state: "SUBMITTED", encodingJobId: job.id });
			const current = await first.watchedObject.findUniqueOrThrow({
				where: { id: ready.id },
			});
			expect(current).toMatchObject({
				state: "SUBMITTED",
				encodingJobId: expect.any(String),
			});
			expect(enqueueEventJob).toHaveBeenCalledExactlyOnceWith(
				current.encodingJobId,
			);
		});

		it("recovers a transient S3 failure without claiming a stale or deleted version", async () => {
			const { objects, rule } = await fixture(
				3,
				["replaced.mp4", "deleted.mp4", "transient.mp4"],
				"AWS_S3_EVENT",
			);
			const [replaced, deleted, transient] = objects;
			if (!replaced || !deleted || !transient)
				throw new Error("Missing uploads");
			let serviceError = true;
			const listPage = vi.fn(async () => ({ objects: [] }));
			const submitPlan = vi.fn(queueEventJob(first));
			const controller = createWatchSweep({
				prisma: first,
				listPage,
				submitPlan,
				headObject: async ({ key }) => {
					if (key === "deleted.mp4")
						throw { $metadata: { httpStatusCode: 404 } };
					if (key === "transient.mp4" && serviceError)
						throw Object.assign(new Error("S3 temporarily unavailable"), {
							$metadata: { httpStatusCode: 503 },
						});
					return {
						size: 200,
						etag: eventEtag,
						versionId: key === "replaced.mp4" ? "newer" : "version-2",
					};
				},
				now: () => now,
				uuid: randomUUID,
			});
			expect(await controller()).toMatchObject({ rulesSwept: 0, submitted: 0 });
			await expect(controller.processEventRule(rule.id)).rejects.toThrow(
				"S3 temporarily unavailable",
			);
			const object = (id: string) =>
				first.watchedObject.findUniqueOrThrow({ where: { id } });
			expect(await object(replaced.id)).toMatchObject({ state: "SKIPPED" });
			expect(await object(deleted.id)).toMatchObject({ state: "SKIPPED" });
			expect(await object(transient.id)).toMatchObject({ state: "STABLE" });
			expect(submitPlan).not.toHaveBeenCalled();
			serviceError = false;
			await controller.recoverEventRules();
			expect(await object(transient.id)).toMatchObject({
				state: "SUBMITTED",
				encodingJobId: expect.any(String),
			});
			expect(listPage).not.toHaveBeenCalled();
			expect(submitPlan).toHaveBeenCalledTimes(1);
		});

		it("reserves a verified S3 receipt once across workers and respects tenant scope", async () => {
			const { rule } = await fixture(1, ["a.mp4", "b.mp4"], "AWS_S3_EVENT");
			const submit = vi.fn(
				(
					prisma: AppPrismaClient,
					...args: Parameters<WatchSweepDeps["submitPlan"]>
				) => queueEventJob(prisma)(...args),
			);
			const bothVerified = barrier();
			const storage = vi.fn(async () => {
				if (storage.mock.calls.length === 2) bothVerified.release();
				await bounded(
					bothVerified.ready,
					"Workers did not verify concurrently",
				);
				return { size: 200, etag: eventEtag, versionId: "version-0" };
			});
			const watch = (prisma: AppPrismaClient) =>
				createWatchSweep({
					prisma,
					listPage: async () => {
						throw new Error("Unexpected list");
					},
					headObject: storage,
					submitPlan: (...args) => submit(prisma, ...args),
					now: () => now,
					uuid: randomUUID,
				});
			await watch(otherTenant).processEventRule(rule.id);
			expect(storage).not.toHaveBeenCalled();
			await Promise.all([
				watch(first).processEventRule(rule.id),
				watch(second).processEventRule(rule.id),
			]);
			expect(submit).toHaveBeenCalledTimes(2);
			expect(
				await first.watchedObject.count({
					where: {
						watchRuleId: rule.id,
						state: "SUBMITTED",
						encodingJobId: { not: null },
					},
				}),
			).toBe(1);
			expect(
				await first.watchedObject.count({
					where: { watchRuleId: rule.id, state: "STABLE" },
				}),
			).toBe(1);
		});

		it("recovers a linked event job after an interrupted enqueue and rolls back a conflicting job", async () => {
			const {
				rule,
				objects: [object],
			} = await fixture(1, ["a.mp4"], "AWS_S3_EVENT");
			if (!object) throw new Error("Missing upload");
			const data = {
				name: randomUUID(),
				plan: {},
				stepLog: {},
				status: "QUEUED" as const,
			};
			const setRuleActive = (eventEnabled: boolean) =>
				second.watchRule.update({
					where: { id: rule.id },
					data: { eventEnabled },
				});
			let pauseBeforeLink = true;
			let interruptBeforeLink = false;
			const emitEvent = vi.fn(async (..._args: unknown[]) => {});
			const dispatch = createWatchSweep({
				prisma: first,
				listPage: async () => {
					throw new Error("Unexpected list");
				},
				headObject: async () => ({
					size: 200,
					etag: eventEtag,
					versionId: "version-0",
				}),
				submitPlan: async (_plan, _provenance, id) => {
					expect(id).toBe(object.id);
					expect(
						await first.watchedObject.findUniqueOrThrow({
							where: { id: object.id },
						}),
					).toMatchObject({ state: "STABLE", encodingJobId: null });
					if (pauseBeforeLink) {
						pauseBeforeLink = false;
						await setRuleActive(false);
					}
					if (interruptBeforeLink)
						throw new Error("Synthetic interruption before admission");
					const job = await createWatchEncodingJob(
						first,
						data,
						id,
						"EVENT",
						rendered(rule, `out/${id}`),
					);
					return { ok: true, id: job.id, plan: {} as never, issues: [] };
				},
				enqueueEventJob: async () => {
					throw new Error("Synthetic Redis handoff failure");
				},
				emitEvent,
				now: () => now,
				uuid: randomUUID,
			});
			expect(await dispatch.processEventRule(rule.id)).toMatchObject({
				submitted: 0,
				errors: 0,
			});
			expect(
				await first.watchedObject.findUniqueOrThrow({
					where: { id: object.id },
				}),
			).toMatchObject({ state: "STABLE", encodingJobId: null });
			expect(
				await first.encodingJob.count({ where: { name: data.name } }),
			).toBe(0);
			await setRuleActive(true);
			interruptBeforeLink = true;
			await expect(dispatch.processEventRule(rule.id)).rejects.toThrow(
				"Synthetic interruption before admission",
			);
			expect(
				await first.watchedObject.findUniqueOrThrow({
					where: { id: object.id },
				}),
			).toMatchObject({ state: "STABLE", encodingJobId: null });
			interruptBeforeLink = false;
			await expect(dispatch.processEventRule(rule.id)).rejects.toThrow(
				"Synthetic Redis handoff failure",
			);
			const retained = await first.watchedObject.findUniqueOrThrow({
				where: { id: object.id },
			});
			expect(retained).toMatchObject({
				state: "SUBMITTED",
				encodingJobId: expect.any(String),
			});
			await expect(
				createWatchEncodingJob(
					second,
					data,
					object.id,
					"EVENT",
					rendered(rule, `out/${object.id}`),
				),
			).rejects.toThrow("The watch-folder claim is no longer active");
			expect(
				await first.encodingJob.count({ where: { name: data.name } }),
			).toBe(1);
			// A pause preserves the earlier committed admission and only
			// stops new uploads from gaining that commitment.
			await setRuleActive(false);
			const enqueueEventJob = vi.fn(async () => {});
			const submitPlan = vi.fn(async () => {
				throw new Error("Unexpected submit");
			});
			let state: "MISSING" | "ACTIVE" | "TERMINAL" = "MISSING";
			const resumed = createWatchSweep({
				prisma: second,
				listPage: async () => {
					throw new Error("Unexpected list");
				},
				enqueueEventJob,
				submitPlan,
				emitEvent,
				watchQueueState: async () => state,
				headObject: async () => ({
					size: 200,
					etag: eventEtag,
					versionId: "version-0",
				}),
				now: () => now,
				uuid: randomUUID,
			});
			await resumed.recoverEventRules();
			expect(enqueueEventJob).toHaveBeenCalledExactlyOnceWith(
				retained.encodingJobId,
			);
			expect(emitEvent).toHaveBeenCalledTimes(2);
			expect(emitEvent.mock.calls[0]).toEqual(emitEvent.mock.calls[1]);
			expect(emitEvent.mock.calls[1]?.[0]).toMatchObject({
				kind: "WATCH_SUBMITTED",
				jobId: retained.encodingJobId,
				objectPath: object.objectKey,
			});
			state = "ACTIVE";
			await resumed.recoverEventRules();
			expect(emitEvent).toHaveBeenCalledTimes(2);
			expect(enqueueEventJob).toHaveBeenCalledTimes(1);
			// A failed consumer may never write the DB or wake this event
			// rule again. The scheduler alone must see the retained terminal job.
			state = "TERMINAL";
			await first.watchedObject.update({
				where: { id: object.id },
				data: { updatedAt: new Date(now.getTime() - 60_000) },
			});
			await resumed();
			await resumed.recoverEventRules();
			expect(emitEvent).toHaveBeenCalledTimes(3);
			expect(emitEvent).toHaveBeenLastCalledWith(
				expect.objectContaining({
					kind: "WATCH_ERROR",
					watchFolderId: rule.id,
					error: expect.stringContaining("Retry"),
				}),
			);
			expect(
				await first.watchedObject.findUnique({
					where: { id: object.id },
					include: { encodingJob: true },
				}),
			).toMatchObject({
				state: "ERROR",
				encodingJobId: retained.encodingJobId,
				encodingJob: { status: "ERROR" },
			});
			expect(enqueueEventJob).toHaveBeenCalledTimes(1);
			expect(submitPlan).not.toHaveBeenCalled();
		});

		it("excludes managed editing output across credential aliases and legacy stable observations", async () => {
			const reservedKeys = [
				"in/bitovp-editing/render.mp4",
				"in/BITOVP-EDITING/fixed.mp4",
			];
			const ordinaryKey = "in/bitovp-editing-old/source.mp4";
			const f = await fixture(2, [...reservedKeys, ordinaryKey]);
			const alias = await first.credential.create({
				data: {
					label: "Synthetic alias",
					provider: "AWS_S3",
					encryptedSecret: "synthetic-only",
				},
			});
			await first.watchRule.update({
				where: { id: f.rule.id },
				data: { credentialId: alias.id },
			});
			const submit = vi.fn(queuedJob);
			const listed = async () => ({
				objects: [{ key: "in/bitovp-editing/later-output.mp4", size: 100 }],
			});
			await sweep(first, submit, listed)();
			expect(submit).not.toHaveBeenCalled();
			const skipped = await first.watchedObject.findMany({
				where: { watchRuleId: f.rule.id, objectKey: { in: reservedKeys } },
			});
			expect(skipped).toHaveLength(2);
			for (const row of skipped)
				expect(row).toMatchObject({
					state: "SKIPPED",
					encodingJobId: null,
					error: expect.stringContaining("reserved"),
				});
			expect(
				await first.watchedObject.count({ where: { watchRuleId: f.rule.id } }),
			).toBe(3);
			await first.watchRule.update({
				where: { id: f.rule.id },
				data: { lastSweepAt: null },
			});
			await sweep(first, submit, listed)();
			expect(submit).toHaveBeenCalledOnce();
			expect(
				await first.watchedObject.findFirst({
					where: { watchRuleId: f.rule.id, objectKey: ordinaryKey },
				}),
			).toMatchObject({
				state: "SUBMITTED",
				encodingJobId: expect.any(String),
			});
		});

		it("keeps the cap while another instance submits outside its transaction", async () => {
			const f = await fixture();
			const entered = barrier();
			const held = barrier();
			const submit = vi.fn(async (objectId?: string) => {
				entered.release();
				await held.ready;
				return queuedJob(objectId);
			});
			const running = sweep(first, submit)();
			try {
				await bounded(entered.ready, "First submission did not start");
				const otherSubmit = vi.fn(queuedJob);
				await bounded(
					sweep(second, otherSubmit)(),
					"Submission kept the database transaction open",
				);
				expect(otherSubmit).not.toHaveBeenCalled();
				expect(
					await first.watchedObject.count({
						where: { watchRuleId: f.rule.id, state: "SUBMITTED" },
					}),
				).toBe(1);
			} finally {
				held.release();
				await running;
			}
		});

		it("serializes count and claim across two independent PostgreSQL connections", async () => {
			const f = await fixture();
			const owned = barrier();
			const waiting = barrier();
			const held = barrier();
			let owner = 0;
			let waiter = 0;
			const ownerClient = observeRuleLock(
				first,
				async (tx) => {
					owner = await pid(tx);
				},
				async () => {
					owned.release();
					await held.ready;
				},
			);
			const waiterClient = observeRuleLock(second, async (tx) => {
				waiter = await pid(tx);
				waiting.release();
			});
			const a = claimStableWatchObjects(ownerClient, f.rule.id);
			let b: ReturnType<typeof claimStableWatchObjects> | undefined;
			let claims: Awaited<ReturnType<typeof claimStableWatchObjects>>[] = [];
			try {
				await bounded(owned.ready, "First worker did not own the rule lock");
				b = claimStableWatchObjects(waiterClient, f.rule.id);
				await bounded(
					waiting.ready,
					"Second PostgreSQL transaction did not start",
				);
				await bounded(
					(async () => {
						while (true) {
							const [row] = await admin.$queryRaw<{ blocked: boolean }[]>`
							SELECT ${owner}::integer = ANY(pg_blocking_pids(${waiter}::integer)) AS blocked`;
							if (row?.blocked) return;
							await new Promise((resolve) => setTimeout(resolve, 5));
						}
					})(),
					"The second worker bypassed rule ownership",
				);
			} finally {
				held.release();
				claims = await Promise.all([a, b ?? Promise.resolve([])]);
			}
			expect(claims.flat()).toHaveLength(1);
			const [claim] = claims.flat();
			if (!claim) throw new Error("Missing shared claim");
			const before = await first.encodingJob.count();
			const submissions = await Promise.allSettled(
				[first, second].map((prisma) =>
					createWatchEncodingJob(
						prisma,
						{
							name: "Synthetic watch job",
							plan: {},
							stepLog: {},
							status: "QUEUED",
						},
						claim.id,
						"POLL",
						rendered(f.rule, `out/${claim.id}`, claim.updatedAt),
					),
				),
			);
			const accepted = submissions.filter(
				(entry) => entry.status === "fulfilled",
			);
			expect(accepted).toHaveLength(1);
			expect(await second.encodingJob.count()).toBe(before + 1);
			expect(
				await first.watchedObject.findUnique({ where: { id: claim.id } }),
			).toMatchObject({
				state: "SUBMITTED",
				encodingJobId: accepted[0]?.value.id,
			});
			expect(
				await first.watchedObject.count({
					where: { watchRuleId: f.rule.id, state: "SUBMITTED" },
				}),
			).toBe(1);
		});

		it("does not lock unrelated rules during a reservation", async () => {
			const a = await fixture();
			const b = await fixture();
			const owned = barrier();
			const held = barrier();
			const owner = first.$transaction(
				async (tx) => {
					await tx.$queryRaw`SELECT id FROM "WatchRule" WHERE id = ${a.rule.id}::uuid FOR UPDATE`;
					owned.release();
					await held.ready;
				},
				{ timeout: 10_000 },
			);
			try {
				await bounded(owned.ready, "Rule lock was not acquired");
				expect(
					await bounded(
						claimStableWatchObjects(second, b.rule.id),
						"An unrelated rule was blocked",
					),
				).toHaveLength(1);
			} finally {
				held.release();
				await owner;
			}
		});

		it.each([
			"FINISHED",
			"ERROR",
			"CANCELED",
		] as const)("releases linked capacity when the previous job becomes %s", async (status) => {
			const f = await fixture();
			const [reserved] = await claimStableWatchObjects(first, f.rule.id);
			const job = await first.encodingJob.create({
				data: {
					name: "Terminal watch job",
					plan: {},
					stepLog: {},
					status: "QUEUED",
				},
			});
			await first.watchedObject.update({
				where: { id: reserved?.id },
				data: { encodingJobId: job.id },
			});
			expect(await claimStableWatchObjects(second, f.rule.id)).toHaveLength(0);
			await first.encodingJob.update({
				where: { id: job.id },
				data: { status },
			});
			expect(await claimStableWatchObjects(second, f.rule.id)).toHaveLength(1);
		});

		it("releases refused submissions without automatically retrying that object", async () => {
			const f = await fixture();
			const refused: () => Promise<SubmitOutcome> = async () => ({
				ok: false,
				code: "ACCOUNT_MISSING",
				message: "Synthetic refusal",
			});
			await sweep(first, refused)();
			expect(
				await first.watchedObject.count({
					where: { watchRuleId: f.rule.id, state: "ERROR" },
				}),
			).toBe(1);
			expect(await claimStableWatchObjects(second, f.rule.id)).toHaveLength(1);
		});

		it("reaps an abandoned reservation before admitting a different object", async () => {
			const f = await fixture();
			await first.watchedObject.update({
				where: { id: f.objects[0]?.id },
				data: {
					state: "SUBMITTED",
					updatedAt: new Date(now.getTime() - 16 * 60_000),
				},
			});
			const submit = vi.fn(queuedJob);
			const result = await sweep(first, submit)();
			expect(result.errors).toBeGreaterThanOrEqual(1);
			expect(submit).toHaveBeenCalledTimes(1);
			expect(
				await first.watchedObject.findUnique({
					where: { id: f.objects[0]?.id },
				}),
			).toMatchObject({
				state: "ERROR",
				encodingJobId: null,
			});
		});

		it.each([
			"disable",
			"lower cap",
		] as const)("re-reads the rule before reserving after an administrator selects %s", async (change) => {
			const f = await fixture(3, ["a.mp4", "b.mp4", "c.mp4"]);
			const list = async () => {
				await second.watchRule.update({
					where: { id: f.rule.id },
					data:
						change === "disable"
							? { enabled: false }
							: { maxConcurrentJobs: 1 },
				});
				return { objects: [] };
			};
			const submit = vi.fn(queuedJob);
			await sweep(first, submit, list)();
			expect(submit).toHaveBeenCalledTimes(change === "disable" ? 0 : 1);
		});

		it("cannot read or reserve another tenant's rule by its known UUID", async () => {
			const f = await fixture();
			expect(
				await otherTenant.watchRule.findUnique({ where: { id: f.rule.id } }),
			).toBeNull();
			expect(await claimStableWatchObjects(otherTenant, f.rule.id)).toEqual([]);
			expect(
				await first.watchedObject.count({
					where: { watchRuleId: f.rule.id, state: "STABLE" },
				}),
			).toBe(2);
		});
	},
);
