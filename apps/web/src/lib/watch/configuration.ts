import {
	encodingPlanSchema,
	watchRuleGraphCycleIssues,
	watchSelfIntersectionIssues,
	watchTemplateIssues,
} from "@bitovp/core";
import {
	type AppPrismaClient,
	type AppTransactionClient,
	azureWatchAccountName,
	type WatchRule,
	watchAzureOutputAccounts,
} from "@bitovp/db";
import { jsonError } from "@/lib/server/http";
import {
	completeWatchSync,
	type SyncActions,
	syncActions,
	syncWatchWindows,
	WatchSyncFailure,
} from "./aws-route-sync";

type Tx = AppTransactionClient;
class InvalidEdit extends Error {
	constructor(readonly response: Response) {
		super("Invalid watch folder edit");
	}
}

/** Serialize all graph writers in this tenant. Row locks also exclude the
 * receiver and worker, which never take the graph lock. */
export async function editWatchConfiguration(
	prisma: AppPrismaClient,
	edit: (tx: Tx, actions: SyncActions) => Promise<Response>,
) {
	const actions = syncActions();
	try {
		const response = await prisma.$transaction(
			async (tx) => {
				await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('watch-rules:' || current_setting('bitovp.organization_id'), 0))`;
				const response = await edit(tx, actions);
				if (!response.ok) throw new InvalidEdit(response);
				return response;
			},
			{ timeout: 30000 },
		);
		await completeWatchSync(prisma, actions.afterCommit);
		return response;
	} catch (error) {
		await completeWatchSync(prisma, actions.afterRollback);
		if (error instanceof InvalidEdit) return error.response;
		if (error instanceof WatchSyncFailure) return error.response();
		throw error;
	}
}

export async function lockWatchRule(tx: Tx, id: string) {
	await tx.$queryRaw`SELECT id FROM "WatchRule" WHERE id=${id}::uuid FOR UPDATE`;
}

export async function outputSnapshot(tx: Tx, id: string | null | undefined) {
	if (id === undefined) return {};
	if (id === null)
		return {
			outputLocationPresetId: null,
			outputBucket: null,
			outputCredentialId: null,
			outputBasePrefix: null,
			outputAzureAccountName: null,
		};
	const location = await tx.storageLocationPreset.findFirst({
		where: { id, role: "OUTPUT" },
		select: {
			bucket: true,
			prefix: true,
			credentialId: true,
			credential: { select: { provider: true, config: true } },
		},
	});
	if (!location)
		throw new InvalidEdit(
			jsonError(422, "Choose a registered output location", {
				code: "WATCH_OUTPUT_UNAVAILABLE",
			}),
		);
	return {
		outputLocationPresetId: id,
		outputBucket: location.bucket,
		outputBasePrefix: location.prefix,
		outputCredentialId: location.credentialId,
		outputAzureAccountName:
			location.credential.provider === "AZURE_BLOB"
				? azureWatchAccountName(location.credential.config)
				: null,
	};
}

const includes = {
	credential: { select: { provider: true } },
	outputCredential: { select: { provider: true } },
	preset: { select: { name: true, revision: true, body: true } },
} as const;

/** Always use the approved Azure account, including after the shortcut is deleted. */
export async function watchAccounts(
	tx: Tx,
	rule: Pick<WatchRule, "outputAzureAccountName" | "outputCredentialId">,
	body: unknown,
) {
	const accounts = await watchAzureOutputAccounts(tx, body);
	if (rule.outputCredentialId && rule.outputAzureAccountName) {
		const credential = await tx.credential.findUnique({
			where: { id: rule.outputCredentialId },
			select: { config: true },
		});
		if (
			azureWatchAccountName(credential?.config) !== rule.outputAzureAccountName
		)
			throw new InvalidEdit(jsonError(422, "The output account has changed"));
		accounts.set(rule.outputCredentialId, rule.outputAzureAccountName);
	}
	return accounts;
}

function loadWatchRules(tx: Tx) {
	return tx.watchRule.findMany({ include: includes });
}

/** Validate against the account just saved in this transaction. Location
 * overrides have their own durable account pin and cannot follow the edit. */
export async function checkAzureWatchCredential(tx: Tx, credentialId: string) {
	const rules = await loadWatchRules(tx);
	if (!rules.some((rule) => rule.azureAccountName)) return;
	const affected = new Set<string>();
	for (const rule of rules) {
		if (rule.outputCredentialId) continue;
		const plan = encodingPlanSchema.safeParse(rule.preset.body);
		if (
			plan.success &&
			plan.data.outputs.some(
				(output) =>
					output.kind === "AZURE" &&
					output.credentialId.toLowerCase() === credentialId,
			)
		)
			affected.add(rule.id);
	}
	if (affected.size) await validateWatchGraph(tx, rules, affected);
}

async function validateWatchGraph(
	tx: Tx,
	rules: Awaited<ReturnType<typeof loadWatchRules>>,
	affected: ReadonlySet<string>,
) {
	const graph = [];
	const watchesAzure = rules.some((rule) => rule.azureAccountName);
	const byPreset = new Map<string, Map<string, string>>();
	for (const rule of rules) {
		const presetBody = rule.preset.body;
		let azureOutputAccounts: Map<string, string> | undefined;
		if (affected.has(rule.id)) {
			azureOutputAccounts = await watchAccounts(tx, rule, presetBody);
		} else if (watchesAzure) {
			// Every edge into an Azure container needs the sender's account.
			// An override is pinned: the worker refuses dispatch if that pin drifts.
			if (rule.outputCredentialId) {
				if (rule.outputAzureAccountName)
					azureOutputAccounts = new Map([
						[rule.outputCredentialId, rule.outputAzureAccountName],
					]);
			} else {
				azureOutputAccounts = byPreset.get(rule.presetId);
				if (!azureOutputAccounts) {
					azureOutputAccounts = await watchAzureOutputAccounts(tx, presetBody);
					byPreset.set(rule.presetId, azureOutputAccounts);
				}
			}
		}
		const node = { ...rule, azureOutputAccounts, presetBody };
		if (affected.has(rule.id)) {
			const issues = [
				...watchTemplateIssues(presetBody, {
					credentialProvider: rule.credential.provider,
				}),
				...watchSelfIntersectionIssues(presetBody, node),
			];
			if (issues.length)
				throw new InvalidEdit(
					jsonError(422, "Preset cannot serve as a watch template", { issues }),
				);
		}
		graph.push(node);
	}
	const cycles = watchRuleGraphCycleIssues(graph);
	if (cycles.length)
		throw new InvalidEdit(
			jsonError(422, "WATCH_RULE_CYCLE", {
				code: "WATCH_RULE_CYCLE",
				issues: cycles,
			}),
		);
}

/** Graph and revisions use the same committed template/override snapshot. */
export async function saveWatchChanges(
	tx: Tx,
	actions: SyncActions,
	changedIds: string[],
	kind: "create" | "edit" | "toggle",
) {
	const rules = await loadWatchRules(tx);
	// Route UUIDs may be mixed-case. PostgreSQL returns canonical lowercase UUIDs.
	const affected = new Set(changedIds.map((id) => id.toLowerCase()));
	await validateWatchGraph(tx, rules, affected);
	for (const rule of rules) {
		if (!affected.has(rule.id)) continue;
		if (kind !== "toggle") {
			const revision =
				kind === "create" ? rule.configRevision : rule.configRevision + 1;
			if (kind !== "create")
				await tx.watchRule.update({
					where: { id: rule.id },
					data: { configRevision: revision },
				});
			rule.configRevision = revision;
			await tx.watchRuleConfigRevision.create({
				data: {
					watchRuleId: rule.id,
					revision,
					presetId: rule.presetId,
					presetRevision: rule.preset.revision,
					presetName: rule.preset.name,
					extensions: rule.extensions,
					outputCredentialId: rule.outputCredentialId,
					outputBucket: rule.outputBucket,
					outputBasePrefix: rule.outputBasePrefix,
					outputPrefixTemplate: rule.outputPrefixTemplate,
				},
			});
		}
		await syncWatchWindows(tx, actions, rule);
	}
}
