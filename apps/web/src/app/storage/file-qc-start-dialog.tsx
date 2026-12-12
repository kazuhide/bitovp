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
import { SelectNative } from "@/components/ui/input";
import { ApiError, apiFetch } from "@/lib/api";
import { useMutationAccess } from "@/lib/auth/use-role-access";
import { baseName } from "@/lib/format";
import { useT } from "@/lib/i18n/context";
import type { InspectTarget } from "./inspect-dialog";

export type FileQcStartTarget = Pick<
	InspectTarget,
	"credentialId" | "bucket" | "objectKey"
>;
type SpecChoices = {
	items: Array<{ id: string; name: string; qcProfileId?: string }>;
};

export function FileQcStartDialog({
	target,
	supportsFastStructural = false,
	onClose,
	onCloseAutoFocus,
}: {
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
					key={JSON.stringify(target)}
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
}: {
	target: FileQcStartTarget;
	canInspectStructure: boolean;
}) {
	const { t } = useT();
	const fieldId = useId();
	const [direction, setDirection] = useState<FileQcDirection>("INTAKE");
	const [profileChoice, setProfileChoice] = useState("");
	const [presetId, setPresetId] = useState("");
	const [referenceQcJobId, setReferenceQcJobId] = useState("");
	const [compareIntentional, setCompareIntentional] = useState(false);
	const [structureSelected, setStructureSelected] = useState(false);
	const structureOnly = canInspectStructure && structureSelected;
	const needsOutputChoices = !structureOnly && direction === "OUTPUT";
	const attempt = useRef<{ serialized: string; key: string } | undefined>(
		undefined,
	);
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
	const checkReference =
		needsOutputChoices &&
		effectiveStandard === "STRICT_DUAL_FULL" &&
		references.data?.items.some(
			(item) => item.id === referenceQcJobId && item.mode !== "FAST_STRUCTURAL",
		) === true;
	const referenceDetail = useQuery({
		queryKey: ["file-qc-intentional-reference", referenceQcJobId],
		queryFn: () =>
			apiFetch<FileQcDetail>(`/api/file-qc/jobs/${referenceQcJobId}`),
		enabled: checkReference,
	});
	const canCompareIntentional =
		checkReference &&
		referenceDetail.isSuccess &&
		!referenceDetail.isFetching &&
		referenceDetail.data.intentionalIntake?.hasConfirmedFindings === true;
	const comparisonUnavailable = compareIntentional && !canCompareIntentional;
	const pendingChoices =
		(!structureOnly && profiles.isPending) ||
		(needsOutputChoices && (specs.isPending || references.isPending));
	const failedChoices =
		(!structureOnly && profiles.isError) ||
		(needsOutputChoices && (specs.isError || references.isError));
	const start = useMutation({
		mutationFn: (body: string) =>
			apiFetch<FileQcListItem>("/api/file-qc/jobs", { method: "POST", body }),
		onSuccess: (job) => {
			void queryClient.invalidateQueries({ queryKey: ["file-qc-jobs"] });
			router.push(`/qc/files/${job.id}`);
		},
	});
	return (
		<form
			className="mt-4 space-y-3"
			onSubmit={(event) => {
				event.preventDefault();
				if (
					start.isPending ||
					pendingChoices ||
					failedChoices ||
					comparisonUnavailable
				)
					return;
				const request = {
					...target,
					direction,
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
				const serialized = JSON.stringify(request);
				if (attempt.current?.serialized !== serialized)
					attempt.current = { serialized, key: crypto.randomUUID() };
				start.mutate(
					JSON.stringify({ ...request, requestKey: attempt.current.key }),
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
							{references.data?.items
								.filter((item) => item.mode !== "FAST_STRUCTURAL")
								.map((item) => (
									<option key={item.id} value={item.id}>
										{item.objectKey
											? baseName(item.objectKey)
											: t("fileQc.detail")}{" "}
										· {item.createdAt}
									</option>
								))}
						</SelectNative>
					</Field>
				</>
			) : null}
			{!structureOnly ? (
				<Field label={t("fileQc.profile")} htmlFor={`${fieldId}-profile`}>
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
			{canCompareIntentional || compareIntentional ? (
				<div className="space-y-1">
					<label className="flex w-fit items-center gap-2 text-sm text-zinc-200">
						<input
							type="checkbox"
							className="size-4 accent-emerald-500"
							aria-describedby={`${fieldId}-intentional-hint`}
							checked={compareIntentional}
							disabled={start.isPending}
							onChange={(event) => setCompareIntentional(event.target.checked)}
						/>
						{t("fileQc.compareIntentional")}
					</label>
					<p
						id={`${fieldId}-intentional-hint`}
						className="text-xs text-zinc-400"
					>
						{t("fileQc.compareIntentionalHint")}
					</p>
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
					{t("fileQc.startFailed")}
					{start.error instanceof ApiError ? (
						<> ({start.error.status})</>
					) : null}
				</p>
			) : null}
			<div className="flex justify-end">
				<Button
					type="submit"
					disabled={
						start.isPending ||
						start.isSuccess ||
						pendingChoices ||
						failedChoices ||
						comparisonUnavailable
					}
				>
					{pendingChoices || start.isPending
						? t("common.loading")
						: t(structureOnly ? "fileQc.startStructure" : "fileQc.start")}
				</Button>
			</div>
		</form>
	);
}
