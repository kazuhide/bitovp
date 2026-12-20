import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { SelectNative } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";

type Props = {
	submitting: boolean;
	onSubmit: (sample: { label: string; provider?: string }) => void;
	onCancel?: () => void;
	credential?: { provider: string };
	account?: { label: string };
};
function DemoConnection({
	submitting,
	onSubmit,
	credential,
	account,
	onCancel,
	storage,
}: Props & { storage: boolean }) {
	const nameId = useId();
	const providerId = useId();
	const { locale } = useT();
	const ja = locale === "ja";
	const [provider, choose] = useState(
		credential?.provider ?? "NOTIFICATION_WEBHOOK",
	);
	const [team, select] = useState("Studio");
	const edit = !!(credential || account);
	return (
		<form
			className="space-y-4"
			onSubmit={(e) => {
				e.preventDefault();
				onSubmit({
					label: `Demo · ${team} · ${storage ? provider : "Bitmovin"}`,
					...(storage ? { provider } : {}),
				});
			}}
		>
			<p className="text-zinc-300 text-sm">
				{ja
					? "サンプル名を選ぶだけで試せます。実際のアカウント情報やキーは使いません。"
					: "Choose a sample. No account details or keys are required."}
			</p>
			{!storage && !edit && (
				<p className="text-sm text-zinc-400">
					{ja
						? "追加したアカウントはこの画面での疎通確認専用です。"
						: "Additional accounts are for testing the connection on this screen."}
				</p>
			)}
			<label htmlFor={nameId} className="block">
				{ja ? "サンプル名" : "Sample"}
				<SelectNative
					id={nameId}
					value={team}
					onChange={(e) => select(e.target.value)}
				>
					{["Studio", "Festival", "News"].map((x) => (
						<option key={x}>{x}</option>
					))}
				</SelectNative>
			</label>
			{storage && (
				<label htmlFor={providerId} className="block">
					{ja ? "接続先" : "Destination"}
					<SelectNative
						id={providerId}
						disabled={!!credential}
						value={provider}
						onChange={(e) => choose(e.target.value)}
					>
						{(credential
							? [provider]
							: ["NOTIFICATION_WEBHOOK", "GENERIC_S3"]
						).map((x) => (
							<option key={x}>{x}</option>
						))}
					</SelectNative>
				</label>
			)}
			<div className="flex gap-3">
				<Button type="submit" disabled={submitting}>
					{edit
						? ja
							? "変更を保存"
							: "Save changes"
						: ja
							? "サンプルを追加"
							: "Add sample"}
				</Button>
				{onCancel && (
					<Button type="button" variant="ghost" onClick={onCancel}>
						{ja ? "キャンセル" : "Cancel"}
					</Button>
				)}
			</div>
		</form>
	);
}
export const BitmovinForm = (props: Props) => (
	<DemoConnection {...props} storage={false} />
);
export const CredentialForm = (props: Props) => (
	<DemoConnection {...props} storage />
);
