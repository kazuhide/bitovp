"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/lib/api";
import { RoleAccess } from "@/lib/auth/use-role-access";
import { localizedCustomerError } from "@/lib/customer-error";
import { useT } from "@/lib/i18n/context";

type Rule = {
	id: string;
	credentialId: string;
	name: string;
	enabled: boolean;
	bucket: string;
	prefix: string;
	awsManagedEventRouting: boolean;
	triggerMode: string;
	syncVersion: number;
	syncedVersion: number;
	lastSyncError: string | null;
	disarmedByResetAt: string | null;
};

export function CredentialWatch({ credentialId }: { credentialId: string }) {
	const { t } = useT();
	const client = useQueryClient();
	const query = useQuery({
		queryKey: ["watch-rules"],
		queryFn: () => apiFetch<Rule[]>("/api/watch-rules"),
		refetchInterval: 30000,
	});
	const toggle = useMutation({
		mutationFn: (rule: Rule) =>
			apiFetch(`/api/watch-rules/${rule.id}`, {
				method: "PATCH",
				body: JSON.stringify({ enabled: !rule.enabled }),
			}),
		onSuccess: () => client.invalidateQueries({ queryKey: ["watch-rules"] }),
	});
	const href =
		"/settings/watch-folders?credentialId=" + encodeURIComponent(credentialId);
	return (
		<RoleAccess control="settings.credential-watch">
			<div className="basis-full space-y-2 text-xs">
				{(query.data ?? [])
					.filter(
						(rule) =>
							rule.credentialId === credentialId &&
							rule.triggerMode === "AWS_S3_EVENT",
					)
					.map((rule) => (
						<div key={rule.id} className="flex flex-wrap items-center gap-2">
							<Link
								className="wrap-anywhere text-emerald-400 underline"
								href={href + "&ruleId=" + rule.id}
							>
								{rule.name} · {rule.bucket}/{rule.prefix}
							</Link>
							<Badge tone={rule.enabled ? "ok" : "neutral"}>
								{t(rule.enabled ? "watch.enabled" : "watch.disabled")}
							</Badge>
							{rule.awsManagedEventRouting ? (
								<Badge
									tone={
										rule.lastSyncError
											? "error"
											: rule.syncVersion === rule.syncedVersion
												? "ok"
												: "neutral"
									}
								>
									{t(
										rule.lastSyncError
											? "watch.awsSyncFailed"
											: rule.syncVersion === rule.syncedVersion
												? "watch.awsReady"
												: "watch.awsSyncing",
									)}
								</Badge>
							) : null}
							{!rule.enabled && rule.disarmedByResetAt ? (
								<Link
									className="text-emerald-400 underline"
									href={href + "&ruleId=" + rule.id}
								>
									{t("watch.eventResetTitle")}
								</Link>
							) : (
								<Button
									type="button"
									variant="secondary"
									size="sm"
									disabled={toggle.isPending}
									onClick={() => toggle.mutate(rule)}
									aria-label={t(
										rule.enabled ? "watch.awsDisable" : "watch.awsEnable",
										{ name: rule.name },
									)}
								>
									{t(rule.enabled ? "watch.disable" : "watch.enable")}
								</Button>
							)}
						</div>
					))}
				{query.isError || toggle.isError ? (
					<p className="text-red-400" role="alert">
						{localizedCustomerError(
							t,
							toggle.error ?? query.error,
							"common.requestFailed",
						)}
					</p>
				) : null}
				<Link className="text-emerald-400 underline" href={href}>
					{t("watch.awsNew")}
				</Link>
			</div>
		</RoleAccess>
	);
}
