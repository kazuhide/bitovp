import {
	watchEventTriggerFor,
	watchSelfIntersectionIssues,
	watchTemplateIssues,
} from "@bitovp/core";
import { azureWatchAccountName, watchAzureOutputAccounts } from "@bitovp/db";
import { NextResponse } from "next/server";
import { getServerContext } from "@/lib/server/context";
import {
	jsonError,
	readJson,
	routeError,
	validationError,
} from "@/lib/server/http";
import { watchSocket } from "@/lib/watch/aws-route-sync";
import {
	editWatchConfiguration,
	outputSnapshot,
	saveWatchChanges,
} from "@/lib/watch/configuration";
import { watchRuleCreateSchema, watchRuleResponse } from "@/lib/watch/schemas";

/**
 * Watch rules . Creation validates the preset as a watch
 * TEMPLATE (core's watchTemplateIssues — exactly one input) at the door,
 * so the sweep never discovers an unusable rule at fire time.
 */

export async function GET() {
	try {
		const ctx = await getServerContext();
		const [rules, counts] = await Promise.all([
			ctx.prisma.watchRule.findMany({
				orderBy: { createdAt: "asc" },
				omit: { s3EventTokenHash: true },
				include: {
					credential: { select: { label: true } },
					preset: { select: { name: true } },
				},
			}),
			ctx.prisma.watchedObject.groupBy({
				by: ["watchRuleId", "state"],
				_count: { _all: true },
			}),
		]);
		const countsByRule = new Map<string, Record<string, number>>();
		for (const row of counts) {
			const bucket = countsByRule.get(row.watchRuleId) ?? {};
			bucket[row.state] = row._count._all;
			countsByRule.set(row.watchRuleId, bucket);
		}
		return NextResponse.json(
			rules.map((rule) => ({
				...watchRuleResponse(rule),
				watchLambdaArn: rule.awsManagedEventRouting
					? process.env.BITOVP_AWS_WATCH_LAMBDA_ARN
					: undefined,
				credentialLabel: rule.credential.label,
				presetName: rule.preset.name,
				credential: undefined,
				preset: undefined,
				objectCounts: countsByRule.get(rule.id) ?? {},
			})),
		);
	} catch (err) {
		return routeError(err);
	}
}

export async function POST(req: Request) {
	const parsed = watchRuleCreateSchema.safeParse(await readJson(req));
	if (!parsed.success) {
		return validationError(parsed.error);
	}
	try {
		const ctx = await getServerContext();
		return await editWatchConfiguration(ctx.prisma, async (tx, actions) => {
			const preset = await tx.preset.findUnique({
				where: { id: parsed.data.presetId },
				select: { kind: true, body: true },
			});
			if (preset?.kind !== "FULL_PLAN") {
				return jsonError(422, "Preset must exist and be a FULL_PLAN preset", {
					code: "WATCH_PRESET_UNAVAILABLE",
				});
			}
			// Resolved BEFORE the template checks, because one of them needs the
			// provider: a credential that cannot back the template's input kind is
			// a rule that claims objects and then fails per-object in the worker
			//
			const credential = await tx.credential.findUnique({
				where: { id: parsed.data.credentialId },
				select: { id: true, provider: true, config: true },
			});
			if (!credential) {
				return jsonError(422, "Credential does not exist", {
					code: "WATCH_CREDENTIAL_UNAVAILABLE",
				});
			}
			const azureAccountName =
				credential.provider === "AZURE_BLOB"
					? azureWatchAccountName(credential.config)
					: null;
			const { outputLocationPresetId, ...values } = parsed.data;
			const output = await outputSnapshot(tx, outputLocationPresetId);
			const awsManagedEventRouting =
				values.triggerMode === "AWS_S3_EVENT" && !!watchSocket();
			const data = {
				...values,
				azureAccountName,
				...output,
				...(awsManagedEventRouting ? { awsManagedEventRouting: true } : {}),
			};
			if (data.triggerMode !== "POLL") {
				if (watchEventTriggerFor(credential.provider) !== data.triggerMode) {
					return jsonError(
						422,
						"Choose a storage credential that supports this event trigger",
						{ code: "WATCH_TRIGGER_CREDENTIAL_MISMATCH" },
					);
				}
				if (data.prefix && !data.prefix.endsWith("/")) data.prefix += "/";
				if (
					data.prefix.startsWith("/") ||
					data.prefix.endsWith("//") ||
					Buffer.byteLength(data.prefix) > 1024
				) {
					return jsonError(422, "Choose a valid folder prefix", {
						code: "WATCH_FOLDER_PREFIX_INVALID",
					});
				}
			}
			const templateIssues = [
				...watchTemplateIssues(preset.body, {
					credentialProvider: credential.provider,
				}),
				// The rule's own outputs must not land where it is watching
				// checked HERE and on the PATCH,
				// which can move outputPrefixTemplate under the watched prefix.
				...(outputLocationPresetId
					? []
					: watchSelfIntersectionIssues(preset.body, {
							...data,
							azureOutputAccounts: await watchAzureOutputAccounts(
								tx,
								preset.body,
							),
						})),
			];
			if (templateIssues.length > 0) {
				return jsonError(422, "Preset cannot serve as a watch template", {
					issues: templateIssues,
				});
			}
			if (credential.provider === "AZURE_BLOB" && !azureAccountName)
				return jsonError(
					422,
					"Choose an Azure credential with a valid storage account name",
					{ code: "WATCH_AZURE_ACCOUNT_INVALID" },
				);
			const rule = await tx.watchRule.create({
				data:
					data.triggerMode !== "POLL"
						? { ...data, enabled: false, eventEnabled: data.enabled }
						: data,
				omit: { s3EventTokenHash: true },
			});
			await saveWatchChanges(tx, actions, [rule.id], "create");
			return NextResponse.json(watchRuleResponse(rule), { status: 201 });
		});
	} catch (err) {
		if (
			typeof err === "object" &&
			err !== null &&
			(err as { code?: string }).code === "P2002"
		) {
			return jsonError(409, "A watch rule with this name already exists");
		}
		return routeError(err);
	}
}
