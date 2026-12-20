import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n/context";

type Sample = { sample: true };
function Example({
	pending,
	save,
	profile = false,
}: {
	pending: boolean;
	save: (input: Sample) => void;
	profile?: boolean;
}) {
	const ja = useT().locale === "ja";
	return (
		<div className="space-y-4">
			<p className="text-sm text-zinc-300">
				{profile
					? ja
						? "AWS Batch のサンプルを有効にします。試算やジョブはこのタブでシミュレートします。"
						: "Enable the AWS Batch sample. Estimates and jobs are simulated in this tab."
					: ja
						? "デモ用の接続を追加します。クラウドへの接続やキーの入力はありません。"
						: "Use a simulated connection. No keys or cloud access required."}
			</p>
			<Button
				type="button"
				disabled={pending}
				onClick={() => save({ sample: true })}
			>
				{profile
					? ja
						? "サンプルを有効化"
						: "Enable example"
					: ja
						? "サンプルを追加"
						: "Add sample"}
			</Button>
		</div>
	);
}
export function CloudAccountForm({
	onSubmit,
	submitting,
}: {
	onSubmit: (sample: Sample) => void;
	submitting: boolean;
}) {
	return <Example pending={submitting} save={onSubmit} />;
}
export function ProfileForm({
	onSave,
	pending,
}: {
	onSave: (sample: Sample) => void;
	pending: boolean;
}) {
	return <Example pending={pending} save={onSave} profile />;
}
export function SampleCredential({
	onSave,
	pending,
}: {
	onSave: (sample: Sample) => void;
	pending: boolean;
}) {
	return <Example pending={pending} save={onSave} />;
}
