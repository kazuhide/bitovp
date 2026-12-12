"use client";

import type { FileQcDirection } from "@bitovp/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useId, useRef, useState } from "react";
import type { FileQcJobPage } from "@/app/qc/files/file-qc-client";
import type {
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
	onClose,
	onCloseAutoFocus,
}: {
	target: FileQcStartTarget | null;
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
				<StartForm key={JSON.stringify(target)} target={target} />
			) : null}
		</Dialog>
	);
}

function StartForm({ target }: { target: FileQcStartTarget }) {
	const { t } = useT();
	const fieldId = useId();
	const [direction, setDirection] = useState<FileQcDirection>("INTAKE");
	const [profileChoice, setProfileChoice] = useState("");
	const [presetId, setPresetId] = useState("");
	const [referenceQcJobId, setReferenceQcJobId] = useState("");
	const attempt = useRef<{ serialized: string; key: string } | undefined>(
		undefined,
	);
	const queryClient = useQueryClient();
	const router = useRouter();
	const profiles = useQuery({
		queryKey: ["file-qc-profiles"],
		queryFn: () => apiFetch<FileQcProfileList>("/api/file-qc/profiles"),
	});
	const specs = useQuery({
		queryKey: ["file-qc-specs"],
		queryFn: () => apiFetch<SpecChoices>("/api/file-qc/specs"),
		enabled: direction === "OUTPUT",
	});
	const references = useQuery({
		queryKey: ["file-qc-reference-choices"],
		queryFn: () =>
			apiFetch<FileQcJobPage>(
				"/api/file-qc/jobs?direction=INTAKE&status=FINISHED&limit=100",
			),
		enabled: direction === "OUTPUT",
	});
	const requiredProfileId = specs.data?.items.find(
		(item) => item.id === presetId,
	)?.qcProfileId;
	const selectedProfile = profileChoice.startsWith("custom:")
		? { qcProfileId: profileChoice.slice("custom:".length) }
		: profileChoice
			? { standardProfile: profileChoice }
			: {};
	const pendingChoices =
		profiles.isPending ||
		(direction === "OUTPUT" && (specs.isPending || references.isPending));
	const failedChoices =
		profiles.isError ||
		(direction === "OUTPUT" && (specs.isError || references.isError));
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
				if (start.isPending || pendingChoices || failedChoices) return;
				const request = {
					...target,
					direction,
					...(requiredProfileId ? {} : selectedProfile),
					...(direction === "OUTPUT" && presetId ? { presetId } : {}),
					...(direction === "OUTPUT" && referenceQcJobId
						? { referenceQcJobId }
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
					}}
				>
					<option value="INTAKE">{t("fileQc.direction.INTAKE")}</option>
					<option value="OUTPUT">{t("fileQc.direction.OUTPUT")}</option>
				</SelectNative>
			</Field>
			{direction === "OUTPUT" ? (
				<>
					<Field label={t("fileQc.preset")} htmlFor={`${fieldId}-preset`}>
						<SelectNative
							id={`${fieldId}-preset`}
							value={presetId}
							disabled={start.isPending || specs.isPending}
							onChange={(event) => {
								setPresetId(event.target.value);
								setProfileChoice("");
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
							onChange={(event) => setReferenceQcJobId(event.target.value)}
						>
							<option value="">{t("common.none")}</option>
							{references.data?.items.map((item) => (
								<option key={item.id} value={item.id}>
									{baseName(item.objectKey)} · {item.createdAt}
								</option>
							))}
						</SelectNative>
					</Field>
				</>
			) : null}
			<Field label={t("fileQc.profile")} htmlFor={`${fieldId}-profile`}>
				<SelectNative
					id={`${fieldId}-profile`}
					value={requiredProfileId ? "" : profileChoice}
					disabled={
						start.isPending || profiles.isPending || Boolean(requiredProfileId)
					}
					onChange={(event) => setProfileChoice(event.target.value)}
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
						failedChoices
					}
				>
					{pendingChoices || start.isPending
						? t("common.loading")
						: t("fileQc.start")}
				</Button>
			</div>
		</form>
	);
}
