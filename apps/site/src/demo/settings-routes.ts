import {
	type EncodingPlan,
	instantiateWatchPlan,
	watchEventTriggerFor,
	watchSelfIntersectionIssues,
	watchTemplateIssues,
} from "@bitovp/core";
import { z } from "zod";
import {
	type WatchRuleCreate,
	watchRuleCreateSchema,
} from "@/lib/watch/schemas";
import {
	DEMO_BUCKET,
	DEMO_STORAGE_ID,
	DEMO_VOD_JOB_ID,
	type DemoRecord,
} from "./fixtures";
import { liveSettingsRoutes } from "./live-settings-routes";
import type { DemoRouteOptions } from "./runtime";
import {
	DEMO_OUTPUT_ID,
	defaultOutput,
	demoOutput,
	storageProvider,
} from "./storage-locations";
import { isDemoStorage } from "./vod-input-samples";
import { webhookRoutes } from "./webhook-routes";

export { DEMO_OUTPUT_ID };
export const DEMO_TEMPLATE_ID = "de000000-0000-4000-8000-000000000411";
export const DEMO_RULE_ID = "de000000-0000-4000-8000-000000000412";
const hold = "WATCH_CONFIG_REVISION_CHANGED";

type WatchObject = {
	id: string;
	objectKey: string;
	updatedAt: string;
	acceptedConfigRevision: number;
	state: "SUBMITTED" | "ERROR";
	holdReason: string | null;
	encodingJob: { id: string; name: string } | null;
};
type Revision = Pick<
	WatchRuleCreate,
	"presetId" | "outputPrefixTemplate" | "extensions"
> & {
	revision: number;
	presetName: string;
	presetRevision: number;
	outputBasePrefix: string | null;
	outputBucket: string | null;
	outputCredentialId: string | null;
};
type Rule = WatchRuleCreate & {
	id: string;
	history: Revision[];
	objects: WatchObject[];
	syncVersion: number;
	eventTokenConfigured: boolean;
};
type SettingsOptions = DemoRouteOptions & {
	createDemoVod: (name: string, plan: EncodingPlan) => string;
	vodStatus: (id: string) => string | undefined;
	templates: DemoRecord[];
};
const editable = watchRuleCreateSchema
	.pick({
		presetId: true,
		extensions: true,
		outputPrefixTemplate: true,
		outputLocationPresetId: true,
	})
	.partial();
const toggle = z.strictObject({
	enabled: z.boolean(),
	acknowledgeRedetection: z.literal(true).optional(),
});
const iso = (time: number) => new Date(time).toISOString();

export function createSettingsRoutes(options: SettingsOptions) {
	const { runtime, now, json, readBody, templates, createDemoVod, vodStatus } =
		options;
	const live = liveSettingsRoutes(options);
	const hooks = webhookRoutes(options);
	const error = (status: number, code: string) =>
		json({ error: code, code }, status);
	function snapshot(
		rule: WatchRuleCreate,
		revision: number,
		output = demoOutput(runtime, rule.outputLocationPresetId),
	): Revision {
		const template = templates.find((t) => t.id === rule.presetId);
		return {
			revision,
			presetId: rule.presetId,
			presetName: String(template?.name ?? "H.264 ABR"),
			presetRevision: Number(template?.revision ?? 1),
			extensions: rule.extensions,
			outputPrefixTemplate: rule.outputPrefixTemplate,
			outputBucket: output?.bucket ?? null,
			outputBasePrefix: output?.prefix ?? null,
			outputCredentialId: output?.credentialId ?? null,
		};
	}
	function seed(): Rule[] {
		const plan = watchRuleCreateSchema.parse({
			name: "studio-ingest",
			bucket: DEMO_BUCKET,
			prefix: "samples/",
			extensions: ["mp4", "mov"],
			credentialId: DEMO_STORAGE_ID,
			presetId: DEMO_TEMPLATE_ID,
			outputLocationPresetId: DEMO_OUTPUT_ID,
			triggerMode: "AWS_S3_EVENT",
			outputPrefixTemplate: "watch/{rule}/{basename}-{uuid}",
		});
		const current = snapshot(plan, 2, defaultOutput);
		return [
			{
				...plan,
				id: DEMO_RULE_ID,
				syncVersion: 2,
				eventTokenConfigured: true,
				history: [
					{
						...current,
						revision: 1,
						presetRevision: 1,
						outputBasePrefix: "archive/",
						extensions: ["mp4"],
					},
					current,
				],
				objects: [
					{
						id: "de000000-0000-4000-8000-000000000413",
						objectKey: "samples/studio-broll-8s-1080p.mp4",
						state: "ERROR",
						holdReason: hold,
						acceptedConfigRevision: 1,
						updatedAt: iso(now() - 20000),
						encodingJob: null,
					},
					{
						id: "de000000-0000-4000-8000-000000000414",
						objectKey: "samples/bbb-10s-1080p.mp4",
						state: "SUBMITTED",
						holdReason: null,
						acceptedConfigRevision: 2,
						updatedAt: iso(now() - 45000),
						encodingJob: {
							id: DEMO_VOD_JOB_ID,
							name: "Big Buck Bunny",
						},
					},
				],
			},
		];
	}
	let rules = runtime.read("watch", seed());
	function save() {
		runtime.write("watch", rules);
	}
	function describe({ objects, history, ...r }: Rule, held = false) {
		const current = history.at(-1);
		const managed = r.triggerMode === "AWS_S3_EVENT";
		const counts: Record<string, number> = {};
		for (const row of objects) counts[row.state] = (counts[row.state] ?? 0) + 1;
		return {
			...r,
			...current,
			configRevision: current?.revision,
			credentialLabel: "Demo media",
			awsManagedEventRouting: managed,
			syncedVersion: r.syncVersion,
			watchLambdaArn: managed
				? "arn:aws:lambda:ap-northeast-1:000000000000:function:demo-watch"
				: undefined,
			webhookPath: managed ? "/api/webhooks/watch/demo-only" : undefined,
			objectCounts: counts,
			lastSweepAt: objects[0]?.updatedAt ?? null,
			lastError: null,
			lastSyncError: null,
			disarmedByResetAt: null,
			objects: objects
				.filter((o) => !held || o.holdReason)
				.map((o) => {
					const status = o.encodingJob && vodStatus(o.encodingJob.id);
					return {
						...o,
						stableCount: r.stabilityChecks,
						error: o.holdReason,
						encodingJob: status ? { ...o.encodingJob, status } : null,
					};
				}),
		};
	}
	function destination(current: Revision) {
		return current.outputCredentialId
			? { provider: storageProvider(current.outputCredentialId) }
			: null;
	}
	function nextRevision(rule: Rule, current: Revision) {
		rule.history.push(snapshot(rule, current.revision + 1));
		// Keep snapshots still needed by pending approvals.
		if (rule.history.length > 20)
			rule.history = rule.history.filter(
				(r) =>
					r.revision > current.revision - 10 ||
					rule.objects.some(
						(o) => o.holdReason && o.acceptedConfigRevision === r.revision,
					),
			);
	}
	function valid(input: WatchRuleCreate, body?: unknown) {
		const template = templates.find(
			(t) => t.id === input.presetId && t.kind === "FULL_PLAN",
		);
		const credentialProvider = storageProvider(input.credentialId);
		const current = snapshot(input, 0);
		return (
			!!template &&
			isDemoStorage(input) &&
			(input.triggerMode === "POLL" ||
				input.triggerMode === watchEventTriggerFor(credentialProvider)) &&
			(!input.outputLocationPresetId || !!current.outputCredentialId) &&
			!watchTemplateIssues(body ?? template.body, { credentialProvider })
				.length &&
			!watchSelfIntersectionIssues(body ?? template.body, {
				...input,
				...current,
				outputCredential: destination(current),
			}).length
		);
	}
	return {
		presetInUse: (id: string) => rules.filter((r) => r.presetId === id).length,
		presetCompatible: (id: string, body: unknown) =>
			rules.every((rule) => rule.presetId !== id || valid(rule, body)),
		onPresetChange(id: string) {
			for (const rule of rules.filter((rule) => rule.presetId === id)) {
				const current = rule.history.at(-1);
				if (current) {
					nextRevision(rule, current);
					rule.syncVersion++;
				}
			}
			save();
		},
		reset() {
			rules = seed();
		},
		async route(request: Request, url: URL) {
			const path = url.pathname;
			const method = request.method;
			if (!/^\/api\/watch-rules(\/|$)/.test(path))
				return (await hooks(request, url)) ?? live(request, url);
			const [, , , id, action, objectId, operation] = path.split("/");
			const input =
				method === "POST" || method === "PATCH" ? await readBody(request) : {};
			if (!id) {
				if (method === "GET") return json(rules.map((r) => describe(r)));
				if (method !== "POST") return;
				const parsed = watchRuleCreateSchema.safeParse(input);
				if (!parsed.success || !valid(parsed.data))
					return error(422, "INVALID_RULE");
				const values = parsed.data;
				if (rules.length >= 20 || rules.some((r) => r.name === values.name))
					return error(409, "WATCH_RULE_CONFLICT");
				const rule = {
					...values,
					id: crypto.randomUUID(),
					syncVersion: 1,
					eventTokenConfigured: false,
					objects: [],
					history: [snapshot(values, 1)],
				};
				rules.unshift(rule);
				save();
				return json(describe(rule), 201);
			}
			const rule = rules.find((r) => r.id === id);
			const current = rule?.history.at(-1);
			if (!rule || !current) return error(404, "WATCH_RULE_NOT_FOUND");
			if (!action) {
				if (method === "GET")
					return json(describe(rule, url.searchParams.get("held") === "1"));
				if (method === "DELETE") {
					rules = rules.filter((r) => r.id !== id);
					save();
					return json({ id });
				}
				if (method !== "PATCH") return;
				const enabled = toggle.safeParse(input);
				if (enabled.success) rule.enabled = enabled.data.enabled;
				else {
					const patch = editable.safeParse(input);
					if (
						!patch.success ||
						!Object.keys(patch.data).length ||
						!valid({ ...rule, ...patch.data })
					)
						return error(422, "INVALID_RULE");
					Object.assign(rule, patch.data);
					nextRevision(rule, current);
				}
				rule.syncVersion++;
				save();
				return json(describe(rule));
			}
			if (action === "revisions" && method === "GET") {
				const from = rule.history.find(
					(r) => r.revision === Number(url.searchParams.get("from")),
				);
				if (!from || Number(url.searchParams.get("to")) !== current.revision)
					return error(409, hold);
				return json({ from, to: current, enabled: rule.enabled });
			}
			if (method !== "POST") return;
			if (action === "event-token") {
				rule.eventTokenConfigured = true;
				save();
				return json({ token: "demo-only-simulated-event-token" });
			}
			if (!rule.enabled) return error(409, "WATCH_RULE_DISABLED");
			const object = rule.objects.find(
				(o) => o.id === (action === "re-arm" ? input.objectId : objectId),
			);
			let objectKey: string;
			if (action === "objects" && operation === "approve-revision") {
				if (
					object?.state !== "ERROR" ||
					object.holdReason !== hold ||
					object.encodingJob ||
					object.acceptedConfigRevision !== input.expectedAcceptedRevision ||
					current.revision !== input.approvedConfigRevision
				)
					return error(409, hold);
				objectKey = object.objectKey;
			} else if (action === "re-arm") {
				if (!object) return error(404, "OBJECT_NOT_FOUND");
				if (
					rule.objects.some(
						(o) => o.objectKey === object.objectKey && o.holdReason,
					)
				)
					return error(409, "WATCH_REVISION_APPROVAL_REQUIRED");
				objectKey = object.objectKey;
			} else if (action === "simulate") {
				objectKey = `${rule.prefix}arrival-${crypto.randomUUID().slice(0, 8)}.${rule.extensions[0] ?? "mp4"}`;
			} else return;
			if (
				rule.extensions.length &&
				!rule.extensions.some((e) => objectKey.toLowerCase().endsWith(`.${e}`))
			)
				return error(422, "WATCH_EXTENSION_NOT_ALLOWED");
			// Older receipts remain actionable. Match pending work by rule and
			// object key, including a more recent job created by a re-arm.
			if (
				rule.objects.some((o) => {
					if (o.objectKey !== objectKey || !o.encodingJob) return false;
					const status = vodStatus(o.encodingJob.id);
					return (
						status === "QUEUED" ||
						status === "RUNNING" ||
						status === "AWAITING_QC"
					);
				})
			)
				return error(409, "WATCH_OBJECT_BUSY");
			const name = `${rule.name} · ${objectKey.split("/").at(-1)}`;
			const result = instantiateWatchPlan({
				presetBody: templates.find((t) => t.id === current.presetId)?.body,
				objectKey,
				now: new Date(now()),
				uuid: crypto.randomUUID(),
				rule: {
					...rule,
					...current,
					credentialProvider: storageProvider(rule.credentialId),
					outputCredential: destination(current),
				},
			});
			if (!result.ok) return error(422, "INVALID_WATCH_TEMPLATE");
			const jobId = createDemoVod(name, result.plan);
			const submitted: WatchObject = {
				id: action === "objects" && object ? object.id : crypto.randomUUID(),
				objectKey,
				updatedAt: iso(now()),
				state: "SUBMITTED",
				holdReason: null,
				acceptedConfigRevision: current.revision,
				encodingJob: { id: jobId, name },
			};
			if (object && action === "objects") Object.assign(object, submitted);
			else {
				rule.objects.unshift(submitted);
				if (rule.objects.length > 20)
					rule.objects.splice(
						rule.objects.findLastIndex((o) => !o.holdReason),
						1,
					);
			}
			save();
			return json({ id: submitted.id, encodingJobId: jobId });
		},
	};
}
