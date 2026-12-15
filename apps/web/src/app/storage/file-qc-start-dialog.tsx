"use client";

import { type FileQcDirection, qcProfileRulesSchema } from "@bitovp/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useId, useRef, useState } from "react";
import type { FileQcJobPage } from "@/app/qc/files/file-qc-client";
import type {
	FileQcDetail,
	FileQcListItem,
	FileQcProfileList,
} from "@/app/qc/files/file-qc-shared";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { InfoHint } from "@/components/ui/info-hint";
import { SelectNative } from "@/components/ui/input";
import { ApiError, apiFetch } from "@/lib/api";
import { useMutationAccess } from "@/lib/auth/use-role-access";
import { formatDateTime } from "@/lib/format";
import { useT } from "@/lib/i18n/context";
import type { InspectTarget } from "./inspect-dialog";

export type FileQcStartTarget = Pick<
	InspectTarget,
	"credentialId" | "bucket" | "objectKey"
>;
type SpecChoices = {
	items: Array<{ id: string; name: string; qcProfileId?: string }>;
};

type FollowUp = {
	reference?: FileQcDetail;
	inspection?: FileQcDetail;
	onStarted?: (id: string) => void;
};

export function FileQcStartDialog({
	target,
	supportsFastStructural = false,
	onClose,
	onCloseAutoFocus,
	...followUp
}: FollowUp & {
	target: FileQcStartTarget | null;
	supportsFastStructural?: boolean;
	onClose: () => void;
	onCloseAutoFocus?: (event: Event) => void;
}) {
	const { t } = useT();
	const canStart = useMutationAccess("qc.files.start");
	return (
		<Dialog
			open={canStart && target !== null}
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			onCloseAutoFocus={onCloseAutoFocus}
			title={t("fileQc.start")}
			description={target ? `${target.bucket}/${target.objectKey}` : undefined}
		>
			{canStart && target ? (
				<StartForm
					key={JSON.stringify([
						target,
						followUp.reference?.id,
						followUp.inspection?.id,
					])}
					{...followUp}
					target={target}
					canInspectStructure={
						supportsFastStructural && /\.(?:mp4|mov)$/iu.test(target.objectKey)
					}
				/>
			) : null}
		</Dialog>
	);
}

function StartForm({
	target,
	canInspectStructure,
	reference,
	inspection,
	onStarted,
}: FollowUp & {
	target: FileQcStartTarget;
	canInspectStructure: boolean;
}) {
	const { t, locale } = useT();
	const fieldId = useId();
	const [direction, setDirection] = useState<FileQcDirection>(
		reference ? "OUTPUT" : (inspection?.direction ?? "INTAKE"),
	);
	const [profileChoice, setProfileChoice] = useState("");
	const [presetId, setPresetId] = useState("");
	const [referenceQcJobId, setReferenceQcJobId] = useState(reference?.id ?? "");
	const [compareIntentional, setCompareIntentional] = useState(false);
	const [structureSelected, setStructureSelected] = useState(false);
	const structureOnly = canInspectStructure && structureSelected;
	const needsOutputChoices = !structureOnly && direction === "OUTPUT";
	// Retain unsuccessful attempts for this dialog, including a configuration
	// the operator returns to after trying a different profile or reference.
	const requestKeys = useRef(new Map<string, string>());
	const queryClient = useQueryClient();
	const router = useRouter();
	const profiles = useQuery({
		queryKey: ["file-qc-profiles"],
		queryFn: () => apiFetch<FileQcProfileList>("/api/file-qc/profiles"),
		enabled: !structureOnly,
	});
	const specs = useQuery({
		queryKey: ["file-qc-specs"],
		queryFn: () => apiFetch<SpecChoices>("/api/file-qc/specs"),
		enabled: needsOutputChoices,
	});
	const references = useQuery({
		queryKey: ["file-qc-reference-choices"],
		queryFn: () =>
			apiFetch<FileQcJobPage>(
				"/api/file-qc/jobs?direction=INTAKE&status=FINISHED&limit=100&mode=FULL",
			),
		enabled: needsOutputChoices,
	});
	const choices =
		references.data?.items.filter((item) => item.mode !== "FAST_STRUCTURAL") ??
		[];
	// Deep links can refer to an intake older than the last 100 reports.
	if (reference && !choices.some((item) => item.id === reference.id))
		choices.unshift(reference);
	const requiredProfileId = specs.data?.items.find(
		(item) => item.id === presetId,
	)?.qcProfileId;
	const selectedProfile = profileChoice.startsWith("custom:")
		? { qcProfileId: profileChoice.slice("custom:".length) }
		: profileChoice
			? { standardProfile: profileChoice }
			: {};
	const effectiveProfileId = requiredProfileId ?? selectedProfile.qcProfileId;
	const effectiveStandard = effectiveProfileId
		? qcProfileRulesSchema.safeParse(
				profiles.data?.items.find(
					(item) =>
						item.id === effectiveProfileId && item.direction === "OUTPUT",
				)?.rules,
			).data?.standardProfile
		: selectedProfile.standardProfile;
	const selectedReference =
		needsOutputChoices && choices.some((item) => item.id === referenceQcJobId);
	const checkReference =
		selectedReference &&
		(effectiveStandard === "STRICT_DUAL_FULL" ||
			effectiveStandard === "FULL_SIGNAL_REVIEW");
	const referenceDetail = useQuery({
		queryKey: ["file-qc-intentional-reference", referenceQcJobId],
		queryFn: () =>
			apiFetch<FileQcDetail>(`/api/file-qc/jobs/${referenceQcJobId}`),
		enabled: selectedReference,
	});
	const version = useMutation({
		mutationFn: () =>
			apiFetch<{ digest: string; version: string | null }>(
				"/api/file-qc/jobs",
				{
					method: "POST",
					body: JSON.stringify({ ...target, checkVersionOnly: true }),
				},
			),
	});
	const sceneComparison = effectiveStandard === "FULL_SIGNAL_REVIEW";
	const compareName = sceneComparison
		? locale === "ja"
			? "入力の暗転・無音と照合"
			: "Compare intake transitions and silence"
		: t("fileQc.compareIntentional");
	const canCompareIntentional =
		version.data?.version !== null &&
		checkReference &&
		referenceDetail.isSuccess &&
		!referenceDetail.isFetching &&
		(referenceDetail.data.intentionalIntake?.hasConfirmedFindings === true ||
			(sceneComparison && !!referenceDetail.data.intentionalIntake));
	const comparisonUnavailable = compareIntentional && !canCompareIntentional;
	const missingReference =
		needsOutputChoices && !!referenceQcJobId && !selectedReference;
	const versionId =
		referenceDetail.data?.sourceIdentity?.generation ??
		referenceDetail.data?.sourceIdentity?.versionId;
	const pendingChoices =
		version.isPending ||
		(selectedReference && referenceDetail.isPending) ||
		(!structureOnly && profiles.isPending) ||
		(needsOutputChoices && (specs.isPending || references.isPending));
	const failedChoices =
		(!structureOnly && profiles.isError) ||
		(needsOutputChoices && (specs.isError || references.isError));
	const cannotStart =
		pendingChoices ||
		failedChoices ||
		missingReference ||
		(selectedReference && referenceDetail.isError) ||
		version.isError ||
		comparisonUnavailable;
	const start = useMutation({
		mutationFn: (body: string) =>
			apiFetch<FileQcListItem>("/api/file-qc/jobs", { method: "POST", body }),
		onSuccess: (job) => {
			void queryClient.invalidateQueries({ queryKey: ["file-qc-jobs"] });
			onStarted?.(job.id);
			router.push(`/qc/files/${job.id}`);
		},
	});
	return (
		<form
			className="mt-4 space-y-3"
			onSubmit={(event) => {
				event.preventDefault();
				if (start.isPending || start.isSuccess || cannotStart) return;
				const request = {
					...target,
					direction,
					...(inspection ? { fromInspectionId: inspection.id } : {}),
					...(structureOnly ? { mode: "FAST_STRUCTURAL" } : {}),
					...(!structureOnly && !requiredProfileId ? selectedProfile : {}),
					...(needsOutputChoices && presetId ? { presetId } : {}),
					...(needsOutputChoices && referenceQcJobId
						? { referenceQcJobId }
						: {}),
					...(compareIntentional && canCompareIntentional
						? { compareKnownIntakeFindings: true }
						: {}),
				};
				// A version receipt is a precondition. Keep the admission key when
				// adding or refreshing it so the server can replay the original job
				// or reject a changed source after a lost response.
				const intent = JSON.stringify(request);
				const requestKey =
					requestKeys.current.get(intent) ?? crypto.randomUUID();
				requestKeys.current.set(intent, requestKey);
				start.mutate(
					JSON.stringify({
						...request,
						expectedVersionDigest: version.data?.digest,
						requestKey,
					}),
				);
			}}
		>
			{canInspectStructure ? (
				<Field
					label={t("fileQc.inspectionScope")}
					htmlFor={`${fieldId}-scope`}
					hint={structureOnly ? t("fileQc.structureHint") : undefined}
				>
					<SelectNative
						id={`${fieldId}-scope`}
						value={structureOnly ? "FAST_STRUCTURAL" : "FULL"}
						disabled={start.isPending}
						onChange={(event) => {
							setStructureSelected(event.target.value === "FAST_STRUCTURAL");
							setCompareIntentional(false);
						}}
					>
						<option value="FULL">{t("fileQc.fullQc")}</option>
						<option value="FAST_STRUCTURAL">{t("fileQc.structureOnly")}</option>
					</SelectNative>
				</Field>
			) : null}
			<Field
				label={t("fileQc.directionLabel")}
				htmlFor={`${fieldId}-direction`}
			>
				<SelectNative
					id={`${fieldId}-direction`}
					value={direction}
					disabled={start.isPending}
					onChange={(event) => {
						setDirection(event.target.value === "OUTPUT" ? "OUTPUT" : "INTAKE");
						setProfileChoice("");
						setPresetId("");
						setReferenceQcJobId("");
						setCompareIntentional(false);
					}}
				>
					<option value="INTAKE">{t("fileQc.direction.INTAKE")}</option>
					<option value="OUTPUT">{t("fileQc.direction.OUTPUT")}</option>
				</SelectNative>
			</Field>
			{needsOutputChoices ? (
				<>
					<Field label={t("fileQc.preset")} htmlFor={`${fieldId}-preset`}>
						<SelectNative
							id={`${fieldId}-preset`}
							value={presetId}
							disabled={start.isPending || specs.isPending}
							onChange={(event) => {
								setPresetId(event.target.value);
								setProfileChoice("");
								setCompareIntentional(false);
							}}
						>
							<option value="">{t("common.none")}</option>
							{specs.data?.items.map((spec) => (
								<option key={spec.id} value={spec.id}>
									{spec.name}
								</option>
							))}
						</SelectNative>
					</Field>
					<Field label={t("fileQc.reference")} htmlFor={`${fieldId}-reference`}>
						<SelectNative
							id={`${fieldId}-reference`}
							value={referenceQcJobId}
							disabled={start.isPending || references.isPending}
							onChange={(event) => {
								setReferenceQcJobId(event.target.value);
								setCompareIntentional(false);
							}}
						>
							<option value="">{t("common.none")}</option>
							{choices.map((item) => (
								<option key={item.id} value={item.id}>
									{item.bucket ? `${item.bucket}/` : ""}
									{item.objectKey ?? t("fileQc.detail")} ·{" "}
									{formatDateTime(item.createdAt)} · {item.id.slice(0, 8)}
								</option>
							))}
						</SelectNative>
					</Field>
					{missingReference ||
					(selectedReference && referenceDetail.isError) ? (
						<p role="alert" className="text-xs text-amber-300">
							{t("fileQc.workflow.unavailable")}
						</p>
					) : null}
					{selectedReference && referenceDetail.isSuccess ? (
						<p className="wrap-anywhere text-zinc-300 text-xs">
							{t("fileQc.reference")} · {referenceQcJobId.slice(0, 8)} ·{" "}
							{t("fileQc.inspectionVersionId")}{" "}
							{versionId && versionId !== "null"
								? versionId
								: t("fileQc.unresolved")}{" "}
							{(!versionId || versionId === "null") &&
							!referenceDetail.data.intentionalIntake
								? t("fileQc.workflow.noVersion")
								: !checkReference
									? t("fileQc.workflow.strictHint")
									: !canCompareIntentional
										? t("fileQc.workflow.intentionalHint")
										: null}
						</p>
					) : null}
				</>
			) : null}
			{!structureOnly ? (
				<Field
					label={t("fileQc.profile")}
					tooltip={t("fileQc.profileHelp")}
					htmlFor={`${fieldId}-profile`}
				>
					<SelectNative
						id={`${fieldId}-profile`}
						value={requiredProfileId ? "" : profileChoice}
						disabled={
							start.isPending ||
							profiles.isPending ||
							Boolean(requiredProfileId)
						}
						onChange={(event) => {
							setProfileChoice(event.target.value);
							setCompareIntentional(false);
						}}
					>
						<option value="">
							{requiredProfileId
								? (profiles.data?.items.find(
										(item) => item.id === requiredProfileId,
									)?.name ?? t("fileQc.defaultProfile"))
								: t("fileQc.standards.STANDARD_FULL_GUARD")}
						</option>
						{profiles.data?.standards
							.filter((item) => item !== "STANDARD_FULL_GUARD")
							.map((item) => (
								<option key={item} value={item}>
									{t(`fileQc.standards.${item}`)}
								</option>
							))}
						{profiles.data?.items
							.filter((item) => item.direction === direction)
							.map((item) => (
								<option key={item.id} value={`custom:${item.id}`}>
									{item.name}
								</option>
							))}
					</SelectNative>
				</Field>
			) : null}
			<div className="space-y-1 text-xs text-zinc-400">
				{!structureOnly ? <p>{t("fileQc.workflow.versionHint")}</p> : null}
				<div className="flex flex-wrap items-center gap-2">
					<Button
						variant="secondary"
						size="sm"
						disabled={version.isPending || start.isPending || start.isSuccess}
						onClick={() => {
							start.reset();
							version.mutate();
						}}
					>
						{t("fileQc.workflow.checkVersion")}
					</Button>
					<span className="wrap-anywhere" role="status">
						{version.isPending
							? t("common.loading")
							: version.isError
								? t("fileQc.workflow.versionFailed")
								: version.data?.version === null
									? t("fileQc.workflow.noVersion")
									: version.data?.version}
					</span>
				</div>
			</div>
			{canCompareIntentional || compareIntentional ? (
				<div className="flex items-center gap-2">
					<label className="flex w-fit items-center gap-2 text-sm text-zinc-200">
						<input
							type="checkbox"
							className="size-4 accent-emerald-500"
							checked={compareIntentional}
							disabled={start.isPending}
							onChange={(event) => setCompareIntentional(event.target.checked)}
						/>
						{compareName}
					</label>
					<InfoHint
						labelFor={compareName}
						text={
							sceneComparison
								? locale === "ja"
									? "入力で演出と確認した区間や、映像と音声の変化が一致するフェードを照合します。新たに発生した区間や長くなった区間は個別に判定します。"
									: "Match approved intervals or the same measured fades. Check new or extended intervals independently."
								: t("fileQc.compareIntentionalHint")
						}
					/>
				</div>
			) : null}
			{comparisonUnavailable && !referenceDetail.isFetching ? (
				<p role="alert" className="text-red-300 text-sm">
					{t("fileQc.compareIntentionalUnavailable")}
				</p>
			) : null}
			{failedChoices ? (
				<p role="alert" className="text-red-300 text-sm">
					{t("fileQc.loadFailed")}
				</p>
			) : null}
			{start.isError ? (
				<p role="alert" className="text-red-300 text-sm">
					{t(
						(inspection || version.data) &&
							start.error instanceof ApiError &&
							start.error.status === 409
							? "fileQc.workflow.changed"
							: "fileQc.startFailed",
					)}
					{start.error instanceof ApiError ? (
						<> ({start.error.status})</>
					) : null}
				</p>
			) : null}
			<div className="flex justify-end">
				<Button
					type="submit"
					disabled={start.isPending || start.isSuccess || cannotStart}
				>
					{pendingChoices || start.isPending
						? t("common.loading")
						: t(structureOnly ? "fileQc.startStructure" : "fileQc.start")}
				</Button>
			</div>
		</form>
	);
}
