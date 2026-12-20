import type { Plugin } from "vite";

/** Fail the static build if an upstream secret or upload control changes shape. */
export function sampleOnly(): Plugin {
	return {
		name: "pages-sample-settings",
		enforce: "pre",
		transform(code, id) {
			function replace(marker: RegExp, substitution: string) {
				const result = code.replace(marker, substitution);
				if (result === code)
					throw new Error(`Sample-only control changed in ${id}`);
				return result;
			}
			if (id.endsWith("/encoding-experiments/experiments-client.tsx"))
				return replace(
					/disabled=\{busy\}(\s+onClick=\{\(\) =>\s*updateState\.mutate\(\s*campaign\.state === "PAUSED" \? "resume")/,
					'disabled={busy || (campaign.state==="PAUSED" && !workerReady)}$1',
				);
			// Keep the demo cap countdown on the same clock as the channel list.
			// Other consumers still need runningSince to notice an ingest restart.
			if (id.endsWith("/app/live/[id]/channel-detail.tsx"))
				return replace(
					/runStartedAt=\{run\?\.runningSince \?\? null\}/,
					"runStartedAt={row.health?.runningSince ?? run?.runningSince ?? null}",
				);
			if (!id.includes("/app/settings/")) return;
			// Additional accounts demonstrate registration and a connection check. Live
			// and VOD continue to use the one workspace with simulated provider state.
			if (id.endsWith("/bitmovin/bitmovin-client.tsx"))
				return replace(
					/queryKey: \["bitmovin-accounts"\]/,
					'queryKey: ["bitmovin-accounts","examples"]',
				).replace(
					'[]>("/api/bitmovin-accounts")',
					'[]>("/api/bitmovin-accounts?examples=1")',
				);
			if (id.endsWith("/vmaf/credential-panel.tsx"))
				return replace(
					/function CredentialForm\([\s\S]*?(?=export function ComputeCredentialsPanel)/,
					'import {SampleCredential as CredentialForm} from "pages-demo-cloud";\n',
				);
			if (id.endsWith("/operations/native-operation-client.tsx")) {
				// The Aspera form supports either user/password or a token. Use the former.
				return replace(
					/defaultValue=\{\s*field === "resourceId" \? initialResourceId : undefined\s*\}\s*readOnly=\{[\s\S]*?\}\s*type=\{\s*sensitive\.has\(field\)\s*\? "password"/,
					'defaultValue={field==="username"?"demo":field==="token"?"":sensitive.has(field)?"demo-only":field==="resourceId"?initialResourceId:undefined} readOnly={sensitive.has(field)||field==="username"||(field==="resourceId"&&initialResourceId!==undefined)} type={sensitive.has(field)?"text"',
				).replace(
					'autoComplete={sensitive.has(field) ? "new-password" : "off"}',
					'autoComplete="off"',
				);
			}
			if (id.endsWith("/player/player-client.tsx")) {
				const result = replace(
					/id="(player|analytics)-license"\s+disabled=\{save.isPending\}\s+value=\{value\.\w+\}/g,
					'id="$1-license" readOnly value="demo-only"',
				);
				if (result.match(/readOnly value="demo-only"/g)?.length !== 2)
					throw new Error("Expected both player settings");
				return result;
			}
			if (id.endsWith("/branding/branding-client.tsx"))
				return replace(
					/id="branding-icon"\s+type="file"[\s\S]*?\/>/,
					'id="branding-icon" readOnly value="bitovp" />',
				);
		},
	};
}
