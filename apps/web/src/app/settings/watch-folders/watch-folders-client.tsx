"use client";

import {
	BROWSABLE_CREDENTIAL_PROVIDERS,
	type CredentialSummaryWire,
	type WatchTemplateIssue,
	watchEventTriggerFor,
} from "@bitovp/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useId, useState } from "react";
import { CopyButton } from "@/components/copy-button";
import {
	StoragePicker,
	type StoragePickerSelection,
} from "@/components/storage-picker";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { HelpOverlay } from "@/components/ui/help-overlay";
import { Input } from "@/components/ui/input";
import { ApiError, apiFetch } from "@/lib/api";
import { RoleAccess } from "@/lib/auth/use-role-access";
import { localizedCustomerError } from "@/lib/customer-error";
import { formatDateTime } from "@/lib/format";
import { type Translator, useT } from "@/lib/i18n/context";
import type { MessageKey } from "@/lib/i18n/runtime";
import { zodIssueMessage } from "@/lib/i18n/zod-issue-message";
import {
	type WatchRuleCreate,
	watchRuleCreateSchema,
} from "@/lib/watch/schemas";
import {
	OutputDestination,
	type Review,
	RevisionDialog,
	type RuleEdit,
	RuleEditDialog,
} from "./rule-edit";

/**
 * Watch folders : the hot-folder rules — list with state
 * counts, a create form (bucket/prefix through the SAME StoragePicker the
 * wizards use; FULL_PLAN preset picker), and a per-rule object table with
 * job links and re-arm. Supported cloud providers can also send upload events.
 */

type RuleRow = {
	awsManagedEventRouting?: boolean;
	outputBucket?: string | null;
	outputBasePrefix?: string | null;
	outputLocationPresetId?: string | null;
	watchLambdaArn?: string;
	syncedVersion?: number;
	syncVersion?: number;
	configRevision?: number;
	lastSyncError?: string | null;
	id: string;
	name: string;
	credentialId: string;
	credentialLabel: string;
	bucket: string;
	prefix: string;
	extensions: string[];
	presetId: string;
	presetName: string;
	outputPrefixTemplate: string;
	labels: string[];
	enabled: boolean;
	triggerMode: WatchRuleCreate["triggerMode"];
	pollIntervalSec: number;
	stabilityChecks: number;
	maxConcurrentJobs: number;
	lastSweepAt: string | null;
	disarmedByResetAt: string | null;
	lastError: string | null;
	objectCounts: Record<string, number>;
};

type RuleDetail = RuleRow & {
	nextHeldCursor?: string;
	objects: ObjectRow[];
	webhookPath?: string;
	eventTokenConfigured?: boolean;
};

type ObjectRow = {
	holdReason?: string | null;
	acceptedConfigRevision?: number | null;
	id: string;
	objectKey: string;
	state: "SEEN" | "STABLE" | "SUBMITTED" | "SKIPPED" | "ERROR";
	stableCount: number;
	error: string | null;
	updatedAt: string;
	encodingJob: { id: string; status: string; name: string } | null;
};

type PresetOption = { id: string; name: string };

const STATE_TONE: Record<ObjectRow["state"], "neutral" | "ok" | "error"> = {
	SEEN: "neutral",
	STABLE: "neutral",
	SUBMITTED: "ok",
	SKIPPED: "neutral",
	ERROR: "error",
};

const SELECT_CLASS =
	"h-9 w-full rounded-md border border-zinc-800 bg-zinc-950 px-2 text-sm text-zinc-200";

const templateIssueMessages: Record<WatchTemplateIssue["code"], MessageKey> = {
	NOT_A_PLAN: "watch.invalidPlan",
	PLAN_RETIRED_AUDIO_CODEC: "watch.retiredCodec",
	PLAN_RETIRED_OUTPUT: "watch.retiredOutput",
	INPUT_COUNT: "watch.templateInputCount",
	NO_INGEST: "watch.templateNoIngest",
	HDR10_PLUS_SIDECAR: "watch.templateHdrSidecar",
	CAPTION_SOURCE: "watch.templateCaptionSource",
	VERIFIED_AUDIO_SOURCE: "watch.templateAudioCopy",
	UNSUPPORTED_SOURCE: "watch.templateSource",
	OUTPUT_PATH: "watch.templateOutputPath",
	SELF_INTERSECTION: "watch.templateOverlap",
	WATCH_RULE_CYCLE: "customerError.awsCycle",
	INPUT_KIND: "watch.templateInputKind",
	CREDENTIAL_PROVIDER: "watch.templateCredential",
};

function watchRuleValidationError(t: Translator, error: unknown) {
	if (!(error instanceof ApiError) || error.status !== 422) return null;
	const { details } = error;
	// Older responses may carry only an English diagnostic in the top-level error.
	if (!details || typeof details !== "object") return t("watch.ruleInvalid");
	if (!("issues" in details)) {
		switch ("code" in details ? details.code : undefined) {
			case "WATCH_OUTPUT_UNAVAILABLE":
				return t("customerError.awsMissingOutput");
			case "WATCH_PRESET_UNAVAILABLE":
				return t("watch.presetUnavailable");
			case "WATCH_CREDENTIAL_UNAVAILABLE":
				return t("watch.credentialUnavailable");
			case "WATCH_TRIGGER_CREDENTIAL_MISMATCH":
				return t("watch.triggerCredential");
			case "WATCH_FOLDER_PREFIX_INVALID":
				return t("watch.folderPrefixInvalid");
			case "WATCH_AZURE_ACCOUNT_INVALID":
				return t("watch.azureAccountInvalid");
			default:
				return t("watch.ruleInvalid");
		}
	}
	// Create and re-enable share template issues. Show repeated instructions once.
	const messages = new Set<string>();
	const issues = details.issues;
	for (const issue of Array.isArray(issues) ? issues : []) {
		const code = issue?.code;
		if (code === "OUTPUT_PATH" && issue.reason === "PER_TITLE_VARIABLE") {
			messages.add(
				t("watch.templatePerTitlePrefix", { example: "out/{uuid}" }),
			);
			continue;
		}
		const key =
			typeof code === "string" && Object.hasOwn(templateIssueMessages, code)
				? templateIssueMessages[code as WatchTemplateIssue["code"]]
				: "watch.templateUnknown";
		messages.add(t(key));
	}
	if (!messages.size) messages.add(t("watch.templateUnknown"));
	return (
		<>
			{t("watch.invalidTemplate")}
			{[...messages].map((message) => (
				<span className="block" key={message}>
					{message}
				</span>
			))}
		</>
	);
}

export function WatchFoldersClient({
	initialCredentialId,
	initialRuleId,
}: {
	initialCredentialId?: string;
	initialRuleId?: string;
} = {}) {
	const { t } = useT();
	const queryClient = useQueryClient();
	const nameId = useId();
	const presetId = useId();
	const extId = useId();
	const templateId = useId();
	const triggerId = useId();

	const [pickerOpen, setPickerOpen] = useState(
		!!initialCredentialId && !initialRuleId,
	);
	const [output, setOutput] = useState("");
	const [editing, setEditing] = useState<RuleRow | null>(null);
	const [review, setReview] = useState<Review | null>(null);
	const [location, setLocation] = useState<StoragePickerSelection | null>(null);
	const [name, setName] = useState("");
	const [preset, setPreset] = useState("");
	const [triggerMode, setTriggerMode] =
		useState<RuleRow["triggerMode"]>("POLL");
	const [extensionsCsv, setExtensionsCsv] = useState("mp4, mov, mxf");
	const [template, setTemplate] = useState(
		"watch/{rule}/{date}/{basename}-{uuid}",
	);
	const [issues, setIssues] = useState<string[]>([]);
	const [expanded, setExpanded] = useState<string | null>(
		initialRuleId ?? null,
	);

	// null shows recent activity. An empty stack starts at the first held page.
	const [heldPages, setHeldPages] = useState<string[] | null>(null);
	const after = heldPages?.at(-1);
	const filter =
		heldPages === null
			? ""
			: after
				? `?held=1&after=${encodeURIComponent(after)}`
				: "?held=1";
	const rulesKey = ["watch-rules"];
	const rules = useQuery({
		queryKey: rulesKey,
		refetchInterval: 30_000,
		queryFn: () => apiFetch<RuleRow[]>("/api/watch-rules"),
	});
	const presets = useQuery({
		queryKey: ["presets", "FULL_PLAN"],
		queryFn: () => apiFetch<PresetOption[]>("/api/presets"),
	});
	const credentials = useQuery({
		queryKey: ["credentials"],
		queryFn: () => apiFetch<CredentialSummaryWire[]>("/api/credentials"),
		enabled: location !== null,
	});
	const selectedProvider = credentials.data?.find(
		(credential) => credential.id === location?.credentialId,
	)?.provider;
	const eventTrigger = watchEventTriggerFor(selectedProvider);
	const triggerLabel = (mode: RuleRow["triggerMode"]) => {
		switch (mode) {
			case "AWS_S3_EVENT":
				return t("watch.triggerS3");
			case "GCS_PUBSUB":
				return t("watch.triggerGcs");
			case "AZURE_EVENT_GRID":
				return t("watch.triggerAzure");
			case "POLL":
				return t("watch.triggerPoll");
		}
	};
	const detail = useQuery({
		queryKey: ["watch-rule", expanded, filter],
		enabled: expanded !== null,
		refetchInterval: 15_000,
		queryFn: () =>
			apiFetch<RuleDetail>(`/api/watch-rules/${expanded}${filter}`),
	});

	const invalidate = () => {
		queryClient.invalidateQueries({ queryKey: rulesKey });
		if (expanded) {
			queryClient.invalidateQueries({ queryKey: ["watch-rule", expanded] });
		}
	};

	const create = useMutation({
		mutationFn: (payload: WatchRuleCreate) =>
			apiFetch<{ id: string }>("/api/watch-rules", {
				method: "POST",
				body: JSON.stringify(payload),
			}),
		onSuccess: (rule, payload) => {
			setName("");
			if (payload.triggerMode !== "POLL") {
				setHeldPages(null);
				setExpanded(rule.id);
			}
			invalidate();
		},
	});
	const edit = useMutation({
		mutationFn: ({ id, changes }: { id: string; changes: RuleEdit }) =>
			apiFetch(`/api/watch-rules/${id}`, {
				method: "PATCH",
				body: JSON.stringify(changes),
			}),
		onSuccess: () => {
			setEditing(null);
			invalidate();
		},
	});
	const approve = useMutation({
		mutationFn: ({ ruleId, objectId, from, to }: Review) =>
			apiFetch(
				`/api/watch-rules/${ruleId}/objects/${objectId}/approve-revision`,
				{
					method: "POST",
					body: JSON.stringify({
						expectedAcceptedRevision: from,
						approvedConfigRevision: to,
					}),
				},
			),
		onSuccess: () => {
			setReview(null);
			invalidate();
		},
		onError: invalidate,
	});
	const toggle = useMutation({
		mutationFn: ({
			id,
			enabled,
			acknowledgeRedetection,
		}: {
			id: string;
			enabled: boolean;
			acknowledgeRedetection?: true;
		}) =>
			apiFetch(`/api/watch-rules/${id}`, {
				method: "PATCH",
				body: JSON.stringify({
					enabled,
					...(acknowledgeRedetection ? { acknowledgeRedetection } : {}),
				}),
			}),
		onSuccess: invalidate,
	});
	/**
	 * : enabling a reset-disarmed rule re-detects EVERYTHING under
	 * the prefix (the reset deleted the at-most-once memory) and submits a
	 * billable encoding per object. The route refuses without the explicit
	 * acknowledgement; this dialog is where the operator gives it.
	 */
	const [confirmEnable, setConfirmEnable] = useState<RuleRow | null>(null);
	const remove = useMutation({
		mutationFn: (id: string) =>
			apiFetch(`/api/watch-rules/${id}`, { method: "DELETE" }),
		onSuccess: () => {
			setExpanded(null);
			invalidate();
		},
	});
	/** Two-step confirm (review-87b C-1): re-arm spends real money — the
	    first click arms the button, the second fires. The server 409s a
	    duplicate anyway; this stops the accidental one. */
	const [reArmConfirmId, setReArmConfirmId] = useState<string | null>(null);
	const reArm = useMutation({
		mutationFn: ({ ruleId, objectId }: { ruleId: string; objectId: string }) =>
			apiFetch(`/api/watch-rules/${ruleId}/re-arm`, {
				method: "POST",
				body: JSON.stringify({ objectId }),
			}),
		onSuccess: invalidate,
		// A refused re-arm (409 in-flight, 422 allowlist) must repaint the
		// TRUE state, not leave a silent dead button (#84's cancel lesson).
		onError: invalidate,
	});

	const submit = () => {
		setIssues([]);
		if (!location) {
			setIssues([t("watch.pickLocationFirst")]);
			return;
		}
		const parsed = watchRuleCreateSchema.safeParse({
			name,
			credentialId: location.credentialId,
			bucket: location.bucket,
			prefix: location.path,
			triggerMode,
			extensions: extensionsCsv
				.split(",")
				.map((item) => item.trim().toLowerCase())
				.filter((item) => item.length > 0),
			presetId: preset,
			...(output && { outputLocationPresetId: output }),
			outputPrefixTemplate: template,
		});
		if (!parsed.success) {
			setIssues(
				parsed.error.issues.map(
					(issue) =>
						`${issue.path.join(".") || "rule"}: ${zodIssueMessage(issue, t)}`,
				),
			);
			return;
		}
		create.mutate(parsed.data);
	};

	return (
		<section>
			<div className="flex items-center gap-2">
				<h1 className="font-semibold text-xl text-zinc-50">
					{t("watch.title")}
				</h1>
				<HelpOverlay labelFor={t("watch.title")}>
					{t("watch.explainer")}
				</HelpOverlay>
			</div>
			<p className="mt-1 text-xs text-emerald-400">
				{t("watch.noWritesPromise")}
			</p>

			{/* Create */}
			<RoleAccess control="settings.watch-folders">
				<div className="mt-4 rounded-md border border-zinc-800 p-3">
					<div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
						<Field label={t("watch.name")} htmlFor={nameId}>
							<Input
								id={nameId}
								value={name}
								onChange={(e) => setName(e.target.value)}
								placeholder="mezzanine-drop"
							/>
						</Field>
						<Field label={t("watch.location")} htmlFor="watch-location">
							<div className="flex items-center gap-2">
								<Button
									id="watch-location"
									type="button"
									variant="secondary"
									onClick={() => setPickerOpen(true)}
								>
									{t("watch.pickLocation")}
								</Button>
								<span className="truncate font-mono text-xs text-zinc-400">
									{location
										? `${location.bucket}/${location.path}`
										: t("watch.noLocation")}
								</span>
							</div>
						</Field>
						<Field label={t("watch.preset")} htmlFor={presetId}>
							<select
								id={presetId}
								value={preset}
								onChange={(e) => setPreset(e.target.value)}
								className={SELECT_CLASS}
							>
								<option value="">
									{presets.isLoading
										? t("common.loading")
										: t("watch.presetPlaceholder")}
								</option>
								{(presets.data ?? []).map((option) => (
									<option key={option.id} value={option.id}>
										{option.name}
									</option>
								))}
							</select>
						</Field>
						<Field
							label={t("watch.extensions")}
							htmlFor={extId}
							help={t("watch.extensionsHint")}
						>
							<Input
								id={extId}
								value={extensionsCsv}
								onChange={(e) => setExtensionsCsv(e.target.value)}
							/>
						</Field>
						<OutputDestination value={output} onChange={setOutput} />
						<Field
							label={t("watch.outputTemplate")}
							htmlFor={templateId}
							help={t("watch.outputTemplateHint")}
						>
							<Input
								id={templateId}
								value={template}
								onChange={(e) => setTemplate(e.target.value)}
								className="font-mono"
							/>
						</Field>
						{eventTrigger ? (
							<Field
								label={t("watch.trigger")}
								htmlFor={triggerId}
								help={t("watch.triggerHelp")}
							>
								<select
									id={triggerId}
									value={triggerMode}
									onChange={(event) =>
										setTriggerMode(
											event.target.value === eventTrigger
												? eventTrigger
												: "POLL",
										)
									}
									className={SELECT_CLASS}
								>
									<option value="POLL">{t("watch.triggerPoll")}</option>
									<option value={eventTrigger}>
										{triggerLabel(eventTrigger)}
									</option>
								</select>
							</Field>
						) : null}
					</div>
					{issues.length > 0 ? (
						<ul role="alert" className="mt-2 space-y-1">
							{issues.map((issue) => (
								<li key={issue} className="text-red-400 text-xs">
									{issue}
								</li>
							))}
						</ul>
					) : null}
					{create.isError ? (
						<div role="alert" className="mt-2 text-red-400 text-xs">
							{watchRuleValidationError(t, create.error) ??
								(create.error instanceof ApiError
									? create.error.status === 503
										? t("customerError.awsSyncError")
										: create.error.message
									: t("watch.createFailed"))}
						</div>
					) : null}
					<div className="mt-3">
						<Button type="button" onClick={submit} disabled={create.isPending}>
							{t("watch.createButton")}
						</Button>
					</div>
				</div>
			</RoleAccess>

			{presets.isError && (
				<p role="alert" className="mt-4 text-red-400 text-sm">
					{t("common.requestFailed")}{" "}
					<Button
						variant="secondary"
						size="sm"
						disabled={presets.isFetching}
						onClick={() => presets.refetch()}
					>
						{t("settingsForms.retry")}
					</Button>
				</p>
			)}
			{(toggle.isError || remove.isError) && (
				<p role="alert" className="mt-4 text-red-400 text-sm">
					{watchRuleValidationError(t, remove.error ?? toggle.error) ??
						localizedCustomerError(
							t,
							remove.error ?? toggle.error,
							"common.requestFailed",
						)}
				</p>
			)}
			{/* Rules */}
			{rules.isLoading ? (
				<p className="mt-4 text-xs text-zinc-500">{t("common.loading")}</p>
			) : rules.isError ? (
				<p role="alert" className="mt-4 text-red-400 text-sm">
					{t("common.requestFailed")}{" "}
					<Button
						variant="secondary"
						size="sm"
						disabled={rules.isFetching}
						onClick={() => rules.refetch()}
					>
						{t("settingsForms.retry")}
					</Button>
				</p>
			) : (rules.data ?? []).length === 0 ? (
				<p className="mt-4 text-sm text-zinc-500">{t("watch.noRules")}</p>
			) : (
				<ul className="mt-4 space-y-2">
					{(rules.data ?? []).map((rule) => (
						<li
							key={rule.id}
							className="rounded-md border border-zinc-800 px-3 py-2"
						>
							<div className="flex flex-wrap items-center gap-3">
								<span className="font-medium text-sm text-zinc-100">
									{rule.name}
								</span>
								<span
									title={`${rule.bucket}/${rule.prefix}`}
									className="min-w-0 truncate font-mono text-xs text-zinc-400"
								>
									{rule.bucket}/{rule.prefix}
								</span>
								<Badge tone={rule.enabled ? "ok" : "neutral"}>
									{rule.enabled ? t("watch.enabled") : t("watch.disabled")}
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
								{rule.lastError ? (
									<Badge tone="error">
										{t(
											rule.triggerMode !== "POLL"
												? "watch.eventError"
												: "watch.errorBadge",
										)}
									</Badge>
								) : null}
								<span className="text-xs text-zinc-500">
									{t("watch.countsLine", {
										submitted: rule.objectCounts.SUBMITTED ?? 0,
										pending:
											(rule.objectCounts.SEEN ?? 0) +
											(rule.objectCounts.STABLE ?? 0),
									})}
									{" · "}
									{t(
										(rule.objectCounts.ERROR ?? 0) === 1
											? "watch.countsErrorsOne"
											: "watch.countsErrorsOther",
										{ errors: rule.objectCounts.ERROR ?? 0 },
									)}
								</span>
								<span className="text-xs text-zinc-600">
									{rule.triggerMode !== "POLL"
										? triggerLabel(rule.triggerMode)
										: rule.lastSweepAt
											? t("watch.lastSweep", {
													time: formatDateTime(rule.lastSweepAt),
												})
											: t("watch.neverSwept")}
								</span>
								<span className="grow" />
								<Button
									type="button"
									variant="secondary"
									onClick={() => {
										setReArmConfirmId(null);
										setHeldPages(null);
										setExpanded(expanded === rule.id ? null : rule.id);
									}}
								>
									{expanded === rule.id
										? t("watch.collapse")
										: t(
												rule.triggerMode !== "POLL"
													? "watch.eventDetails"
													: "watch.objects",
											)}
								</Button>
								<RoleAccess control="settings.watch-folders">
									<Button
										type="button"
										variant="secondary"
										disabled={toggle.isPending || remove.isPending}
										onClick={() => {
											remove.reset();
											if (!rule.enabled && rule.disarmedByResetAt !== null) {
												setConfirmEnable(rule);
												return;
											}
											setReArmConfirmId(null);
											toggle.mutate({ id: rule.id, enabled: !rule.enabled });
										}}
									>
										{rule.enabled ? t("watch.disable") : t("watch.enable")}
									</Button>
									<Button
										type="button"
										variant="secondary"
										disabled={
											toggle.isPending || edit.isPending || remove.isPending
										}
										onClick={() => {
											edit.reset();
											setEditing(rule);
										}}
									>
										{t("watch.awsEdit")}
									</Button>
									<Button
										type="button"
										variant="secondary"
										disabled={toggle.isPending || remove.isPending}
										onClick={() => {
											if (
												window.confirm(
													t("watch.deleteConfirm", { name: rule.name }),
												)
											) {
												toggle.reset();
												remove.mutate(rule.id);
											}
										}}
									>
										{t("watch.delete")}
									</Button>
								</RoleAccess>
							</div>
							{rule.lastError ? (
								<p className="mt-1 break-words text-red-400 text-xs">
									{rule.lastError}
								</p>
							) : null}
							{expanded === rule.id ? (
								<div className="mt-2 border-zinc-800 border-t pt-2">
									{rule.triggerMode !== "POLL" && detail.data?.webhookPath ? (
										<RoleAccess control="settings.watch-folders">
											<WatchEventSetup
												key={rule.id}
												ruleId={rule.id}
												webhookPath={detail.data.webhookPath}
												managed={rule.awsManagedEventRouting}
												arn={rule.watchLambdaArn}
												tokenConfigured={
													detail.data.eventTokenConfigured === true
												}
												onChange={invalidate}
											/>
										</RoleAccess>
									) : null}
									{rule.awsManagedEventRouting && (
										<div className="flex flex-wrap items-center gap-2 py-2">
											<label className="inline-flex items-center gap-2 text-sm text-zinc-300">
												<input
													type="checkbox"
													className="accent-emerald-500"
													checked={heldPages !== null}
													onChange={(event) => {
														setReArmConfirmId(null);
														setHeldPages(event.target.checked ? [] : null);
													}}
												/>
												{t("watch.awsHeldOnly")}
											</label>
											{heldPages &&
												(heldPages.length > 0 ||
													detail.data?.nextHeldCursor) && (
													<>
														<Button
															type="button"
															size="sm"
															variant="secondary"
															disabled={!heldPages.length}
															onClick={() =>
																setHeldPages(heldPages.slice(0, -1))
															}
														>
															{t("watch.awsPrevious")}
														</Button>
														<Button
															type="button"
															size="sm"
															variant="secondary"
															disabled={
																!detail.data?.nextHeldCursor || detail.isError
															}
															onClick={() => {
																const next = detail.data?.nextHeldCursor;
																if (next) setHeldPages([...heldPages, next]);
															}}
														>
															{t("watch.awsNext")}
														</Button>
													</>
												)}
										</div>
									)}
									{detail.isLoading ? (
										<p className="text-xs text-zinc-500">
											{t("common.loading")}
										</p>
									) : detail.isError ? (
										<p role="alert" className="text-red-400 text-sm">
											{t("common.requestFailed")}{" "}
											<Button
												variant="secondary"
												size="sm"
												disabled={detail.isFetching}
												onClick={() => detail.refetch()}
											>
												{t("settingsForms.retry")}
											</Button>
										</p>
									) : (detail.data?.objects ?? []).length === 0 ? (
										<p className="text-xs text-zinc-500">
											{t(
												heldPages === null
													? "watch.noObjects"
													: "watch.awsNoHolds",
											)}
										</p>
									) : (
										<ul className="space-y-1">
											{(detail.data?.objects ?? []).map((object) => (
												<li
													key={object.id}
													className="flex flex-wrap items-center gap-3 py-1"
												>
													<Badge tone={STATE_TONE[object.state]}>
														{object.state}
													</Badge>
													<span className="wrap-anywhere min-w-0 flex-1 font-mono text-xs text-zinc-300">
														{object.objectKey}
													</span>
													{object.encodingJob ? (
														<Link
															href={`/vod/jobs/${object.encodingJob.id}`}
															className="text-emerald-400 text-xs underline"
														>
															{t("watch.jobLink", {
																status: object.encodingJob.status,
															})}
														</Link>
													) : null}
													{object.error ? (
														<span className="break-words text-red-400 text-xs">
															{object.holdReason
																? t("customerError.awsChanged")
																: object.error}
														</span>
													) : null}
													{object.holdReason ===
													"WATCH_CONFIG_REVISION_CHANGED" ? (
														<RoleAccess control="settings.watch-folders">
															<Button
																type="button"
																variant="secondary"
																disabled={
																	!rule.enabled ||
																	!object.acceptedConfigRevision ||
																	!rule.configRevision
																}
																onClick={() => {
																	if (
																		rule.configRevision &&
																		object.acceptedConfigRevision
																	) {
																		approve.reset();
																		setReview({
																			ruleId: rule.id,
																			objectId: object.id,
																			objectKey: object.objectKey,
																			from: object.acceptedConfigRevision,
																			to: rule.configRevision,
																		});
																	}
																}}
															>
																{t("watch.awsApproval")}
															</Button>
														</RoleAccess>
													) : object.state === "SUBMITTED" ||
														object.state === "ERROR" ? (
														<RoleAccess control="settings.watch-folders">
															<Button
																type="button"
																variant="secondary"
																onClick={() => {
																	if (reArmConfirmId === object.id) {
																		setReArmConfirmId(null);
																		reArm.mutate({
																			ruleId: rule.id,
																			objectId: object.id,
																		});
																		return;
																	}
																	setReArmConfirmId(object.id);
																}}
																disabled={
																	!rule.enabled ||
																	toggle.isPending ||
																	reArm.isPending
																}
																aria-describedby={`watch-cost-${object.id}`}
															>
																{reArmConfirmId === object.id
																	? t("watch.reArmConfirm")
																	: t("watch.reArm")}
															</Button>
															{reArmConfirmId === object.id ? (
																<Button
																	type="button"
																	variant="ghost"
																	onClick={() => setReArmConfirmId(null)}
																>
																	{t("common.cancel")}
																</Button>
															) : null}
															<span
																id={`watch-cost-${object.id}`}
																className="wrap-anywhere basis-full text-xs text-zinc-400"
															>
																{t("watch.reArmCost", {
																	bucket: rule.bucket,
																	key: object.objectKey,
																	preset: rule.presetName,
																})}
																{!rule.enabled ? (
																	<span className="ml-1">
																		{t("watch.reArmDisabled")}
																	</span>
																) : null}
															</span>
														</RoleAccess>
													) : null}
													{reArm.isError &&
													reArm.variables?.objectId === object.id ? (
														<span role="alert" className="text-red-400 text-xs">
															{t("watch.reArmFailed", {
																message:
																	reArm.error instanceof Error
																		? reArm.error.message
																		: String(reArm.error),
															})}
														</span>
													) : null}
												</li>
											))}
										</ul>
									)}
								</div>
							) : null}
						</li>
					))}
				</ul>
			)}

			<RoleAccess control="settings.watch-folders">
				{editing ? (
					<RuleEditDialog
						rule={editing}
						presets={presets.data ?? []}
						onSave={(changes) => edit.mutate({ id: editing.id, changes })}
						pending={edit.isPending}
						onClose={() => setEditing(null)}
						error={
							edit.isError
								? (watchRuleValidationError(t, edit.error) ??
									localizedCustomerError(t, edit.error, "watch.ruleInvalid"))
								: null
						}
					/>
				) : null}
				{review ? (
					<RevisionDialog
						review={review}
						onClose={() => setReview(null)}
						pending={approve.isPending}
						onApprove={() => approve.mutate(review)}
						error={
							approve.isError
								? localizedCustomerError(
										t,
										approve.error,
										"common.requestFailed",
									)
								: null
						}
					/>
				) : null}
				<StoragePicker
					initialCredentialId={location?.credentialId ?? initialCredentialId}
					open={pickerOpen}
					mode="prefix"
					providers={[...BROWSABLE_CREDENTIAL_PROVIDERS]}
					onClose={() => setPickerOpen(false)}
					onSelect={(selection) => {
						if (selection.credentialId !== location?.credentialId)
							setTriggerMode(
								initialCredentialId === selection.credentialId
									? "AWS_S3_EVENT"
									: "POLL",
							);
						setLocation(selection);
						setPickerOpen(false);
					}}
				/>
				<Dialog
					open={confirmEnable !== null}
					onOpenChange={(next) => {
						if (!next) {
							setConfirmEnable(null);
						}
					}}
					title={t(
						confirmEnable?.triggerMode !== "POLL"
							? "watch.eventResetTitle"
							: "watch.redetectConfirmTitle",
					)}
					description={t(
						confirmEnable?.awsManagedEventRouting
							? "watch.awsReset"
							: confirmEnable?.triggerMode !== "POLL"
								? "watch.eventResetBody"
								: "watch.redetectConfirmBody",
						{ name: confirmEnable?.name ?? "" },
					)}
				>
					<div className="flex justify-end gap-2">
						<Button
							variant="secondary"
							size="sm"
							onClick={() => setConfirmEnable(null)}
						>
							{t("common.cancel")}
						</Button>
						<Button
							variant="destructive"
							size="sm"
							disabled={toggle.isPending}
							onClick={() => {
								if (confirmEnable) {
									toggle.mutate({
										id: confirmEnable.id,
										enabled: true,
										acknowledgeRedetection: true,
									});
								}
								setConfirmEnable(null);
							}}
						>
							{t(
								confirmEnable?.triggerMode !== "POLL"
									? "watch.enable"
									: "watch.redetectConfirmEnable",
							)}
						</Button>
					</div>
				</Dialog>
			</RoleAccess>
		</section>
	);
}

function WatchEventSetup({
	managed,
	arn,
	ruleId,
	webhookPath,
	tokenConfigured,
	onChange,
}: {
	ruleId: string;
	webhookPath: string;
	managed?: boolean;
	arn?: string;
	tokenConfigured: boolean;
	onChange(): void;
}) {
	const { t } = useT();
	const pathId = useId();
	const tokenId = useId();
	const [token, setToken] = useState<string | null>(null);
	const [status, setStatus] = useState<"idle" | "pending" | "error">("idle");
	const [confirmRotation, setConfirmRotation] = useState(false);
	const configured = tokenConfigured || token !== null;

	async function issueToken(rotate: boolean) {
		setConfirmRotation(false);
		setToken(null);
		setStatus("pending");
		try {
			// Keep the one-time value out of the shared query and mutation caches.
			const response = await apiFetch<{ token: string }>(
				`/api/watch-rules/${ruleId}/event-token`,
				{
					method: "POST",
					cache: "no-store",
					body: JSON.stringify({ rotate }),
				},
			);
			setToken(response.token ?? null);
			setStatus("idle");
			onChange();
		} catch {
			setStatus("error");
			// A broken response can follow a successful rotation.
			onChange();
		}
	}

	return (
		<div className="mb-3 space-y-2 rounded-md border border-zinc-800 p-3">
			<div className="flex flex-wrap items-center gap-x-3 gap-y-2">
				<h2 className="font-medium text-sm text-zinc-100">
					{t("watch.eventSetup")}
				</h2>
				<a
					href="https://github.com/kazuhide/bitovp/blob/main/docs/user-guide/LIBRARY-AND-ADMIN.md#watch-folders"
					target="_blank"
					rel="noreferrer"
					className="text-emerald-400 text-xs underline"
				>
					{t("watch.eventSetupGuide")}
				</a>
				<div className="grow" />
				<Button
					type="button"
					variant="secondary"
					size="sm"
					disabled={status === "pending"}
					onClick={() => {
						if (configured) setConfirmRotation(true);
						else void issueToken(false);
					}}
				>
					{t(
						configured ? "watch.rotateEventToken" : "watch.generateEventToken",
					)}
				</Button>
			</div>
			<Field
				label={t(managed ? "watch.awsArn" : "watch.eventWebhookPath")}
				htmlFor={pathId}
				help={t(managed ? "watch.awsTokenInfo" : "watch.eventWebhookPathHelp")}
				trailing={
					<CopyButton
						value={managed ? (arn ?? "") : webhookPath}
						label={t(managed ? "watch.awsArn" : "watch.copyEventWebhookPath")}
					/>
				}
			>
				<Input
					id={pathId}
					readOnly
					value={managed ? (arn ?? "") : webhookPath}
					className="font-mono"
				/>
			</Field>
			{token !== null ? (
				<Field
					label={t("watch.eventToken")}
					htmlFor={tokenId}
					hint={t("watch.eventTokenOnce")}
					trailing={
						<CopyButton value={token} label={t("watch.copyEventToken")} />
					}
				>
					<Input
						id={tokenId}
						value={token}
						readOnly
						autoComplete="off"
						spellCheck={false}
						className="font-mono"
					/>
				</Field>
			) : null}
			{status === "error" ? (
				<p role="alert" className="text-red-400 text-xs">
					{t("watch.eventTokenFailed")}
				</p>
			) : null}
			<Dialog
				open={confirmRotation}
				onOpenChange={setConfirmRotation}
				title={t("watch.rotateEventToken")}
				description={t("watch.rotateEventTokenConfirm")}
			>
				<div className="flex justify-end gap-2">
					<Button
						type="button"
						variant="secondary"
						size="sm"
						onClick={() => setConfirmRotation(false)}
					>
						{t("common.cancel")}
					</Button>
					<Button
						type="button"
						variant="destructive"
						size="sm"
						disabled={status === "pending"}
						onClick={() => void issueToken(true)}
					>
						{t("watch.rotateEventToken")}
					</Button>
				</div>
			</Dialog>
		</div>
	);
}
