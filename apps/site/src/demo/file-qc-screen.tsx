import { useState } from "react";
import { FileQcClient } from "@/app/qc/files/file-qc-client";
import { FileQcStartDialog } from "@/app/storage/file-qc-start-dialog";
import { Button } from "@/components/ui/button";
import { useMutationAccess } from "@/lib/auth/use-role-access";
import { useT } from "@/lib/i18n/context";
import { DEMO_BUCKET, DEMO_STORAGE_ID } from "./fixtures";
import { DEMO_VOD_SAMPLES } from "./vod-input-samples";

const sample = {
	credentialId: DEMO_STORAGE_ID,
	bucket: DEMO_BUCKET,
	objectKey: DEMO_VOD_SAMPLES[0].key,
};

export default function FileQcScreen() {
	const { t, locale } = useT();
	const [open, setOpen] = useState(false);
	const canStart = useMutationAccess("qc.files.start");
	return (
		<div className="space-y-4">
			{canStart && (
				<section className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-zinc-800 bg-zinc-900/40 p-4">
					<div className="min-w-0">
						<p className="text-sm text-zinc-200">
							{locale === "ja"
								? "サンプルの音量を検査し、修正前後を比較できます。"
								: "Check the sample’s audio levels and compare them after normalization."}
						</p>
						<p className="mt-1 wrap-anywhere font-mono text-xs text-zinc-400">
							{sample.objectKey}
						</p>
					</div>
					<Button size="sm" onClick={() => setOpen(true)}>
						{t("fileQc.start")}
					</Button>
					<FileQcStartDialog
						target={open ? sample : null}
						onClose={() => setOpen(false)}
					/>
				</section>
			)}
			<FileQcClient />
		</div>
	);
}
