import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Dialog } from "@/components/ui/dialog";
import { apiFetch } from "@/lib/api";
import { useT } from "@/lib/i18n/context";
import { CredentialForm } from "./demo-connection";

// A second tab would own an unrelated copy of the demo. Keep the wizard mounted.
export function NewCredentialLink() {
	const cache = useQueryClient();
	const ja = useT().locale === "ja";
	const [open, show] = useState(false);
	const add = useMutation({
		mutationFn: (body: { label: string; provider?: string }) =>
			apiFetch("/api/credentials", {
				method: "POST",
				body: JSON.stringify(body),
			}),
		onSuccess: async () => {
			await cache.invalidateQueries({ queryKey: ["credentials"] });
			show(false);
		},
	});
	const title = ja ? "サンプルの認証情報を追加" : "Add a sample credential";
	return (
		<>
			<button
				type="button"
				className="text-emerald-400 text-xs hover:underline"
				onClick={() => {
					add.reset();
					show(true);
				}}
			>
				{title}
			</button>
			<Dialog open={open} onOpenChange={show} title={title}>
				{add.isError && (
					<p role="alert">
						{ja
							? "このタブのサンプル数が上限に達しました。"
							: "This tab has reached the sample limit."}
					</p>
				)}
				<CredentialForm submitting={add.isPending} onSubmit={add.mutate} />
			</Dialog>
		</>
	);
}
