import { useState } from "react";
import { AccessAudit } from "@/app/settings/access-audit/access-audit";
import { ApiCoverageClient } from "@/app/settings/api-coverage/coverage-client";
import { BitmovinClient } from "@/app/settings/bitmovin/bitmovin-client";
import { BrandingClient } from "@/app/settings/branding/branding-client";
import { ClipEditingClient } from "@/app/settings/clip-editing/clip-editing-client";
import { CredentialsClient } from "@/app/settings/credentials/credentials-client";
import { NativeCodecClient } from "@/app/settings/encoding-native/codecs/native-codec-client";
import { NativeManifestClient } from "@/app/settings/encoding-native/manifests/native-manifest-client";
import { NativeEncodingClient } from "@/app/settings/encoding-native/native-encoding-client";
import { nativeOperationSelection } from "@/app/settings/encoding-native/native-operation-groups";
import { NativeOperationClient } from "@/app/settings/encoding-native/operations/native-operation-client";
import { EncodingStatisticsClient } from "@/app/settings/encoding-native/statistics/statistics-client";
import { ErrorDefinitionsClient } from "@/app/settings/error-definitions/error-definitions-client";
import { FeaturesClient } from "@/app/settings/features/features-client";
import { InfrastructureClient } from "@/app/settings/infrastructure/infrastructure-client";
import { NotificationsClient } from "@/app/settings/notifications/notifications-client";
import { OperationAnalytics } from "@/app/settings/operation-analytics/operation-analytics";
import { Organizations } from "@/app/settings/organizations/organizations";
import { PlayerSettingsClient } from "@/app/settings/player/player-client";
import { SettingsAreas } from "@/app/settings/settings-areas";
import { SettingsBreadcrumb } from "@/app/settings/settings-breadcrumb";
import { TokensClient } from "@/app/settings/tokens/tokens-client";
import { UsersClient } from "@/app/settings/users/users-client";
import { VmafProfilesClient } from "@/app/settings/vmaf/profiles-client";
import { Button } from "@/components/ui/button";
import { useLocalGpuEnabled } from "@/lib/feature-flags/context";
import { useT } from "@/lib/i18n/context";
import Link from "../shims/link";
import { restartDemo } from "./transport";

function Reset() {
	const { locale } = useT();
	const ja = locale === "ja";
	const [confirm, setConfirm] = useState(false);
	return (
		<section className="max-w-xl space-y-5">
			<h1 className="font-semibold text-xl">
				{ja ? "操作デモを初期化" : "Reset the interactive demo"}
			</h1>
			<p className="text-sm text-zinc-300">
				{ja
					? "このタブで作成したジョブ、ルール、テンプレート、下書き、設定を消し、サンプルを復元します。"
					: "Clear this tab’s jobs, rules, templates, drafts and settings and restore the samples."}
			</p>
			<label className="flex items-center gap-2 text-sm">
				<input
					type="checkbox"
					checked={confirm}
					onChange={(e) => setConfirm(e.target.checked)}
				/>
				{ja ? "このタブの変更を消去する" : "Discard changes in this tab"}
			</label>
			<Button disabled={!confirm} onClick={restartDemo}>
				{ja ? "サンプルを復元する" : "Restore samples"}
			</Button>
		</section>
	);
}

export default function Admin({ url }: { url: URL }) {
	const { locale } = useT();
	const gpu = useLocalGpuEnabled();
	const ja = locale === "ja";
	const page = url.pathname.slice("/settings/".length);
	const breadcrumb = <SettingsBreadcrumb />;
	switch (page) {
		case "bitmovin":
			return (
				<>
					{breadcrumb}
					<BitmovinClient />
				</>
			);
		case "branding":
			return (
				<>
					{breadcrumb}
					<BrandingClient />
				</>
			);
		case "player":
			return (
				<>
					{breadcrumb}
					<PlayerSettingsClient />
				</>
			);
		case "credentials":
			return <CredentialsClient />;
		case "users":
			return <UsersClient />;
		case "tokens":
			return <TokensClient />;
		case "organizations":
			return <Organizations />;
		case "access-audit":
			return <AccessAudit />;
		case "api-coverage":
			return <ApiCoverageClient />;
		case "operation-analytics":
			return <OperationAnalytics />;
		case "features":
			return (
				<>
					{breadcrumb}
					<FeaturesClient qcProfiles={<VmafProfilesClient embedded />} />
				</>
			);
		case "clip-editing":
			return (
				<>
					{breadcrumb}
					<ClipEditingClient key={String(gpu)} />
				</>
			);
		case "infrastructure":
			return <InfrastructureClient />;
		case "vmaf":
			return <VmafProfilesClient />;
		case "notifications":
			return (
				<>
					{breadcrumb}
					<NotificationsClient />
				</>
			);
		case "reset":
			return (
				<>
					{breadcrumb}
					<Reset />
				</>
			);
		case "error-definitions":
			return (
				<ErrorDefinitionsClient
					initialAccountId={
						url.searchParams.get("bitmovinAccountId") ?? undefined
					}
					initialCode={url.searchParams.get("code") ?? undefined}
				/>
			);
		case "encoding-native":
			return <NativeEncodingClient />;
		case "encoding-native/codecs":
			return <NativeCodecClient />;
		case "encoding-native/manifests":
			return <NativeManifestClient />;
		case "encoding-native/statistics":
			return <EncodingStatisticsClient />;
		case "encoding-native/operations":
			return (
				<NativeOperationClient
					selection={nativeOperationSelection(
						Object.fromEntries(url.searchParams),
					)}
				/>
			);
		default:
			return (
				<>
					<SettingsAreas />
					<Link
						href="/settings/reset"
						className="mt-6 inline-block text-emerald-400 underline"
					>
						{ja ? "このタブのデモを初期化" : "Reset the demo in this tab"}
					</Link>
				</>
			);
	}
}
