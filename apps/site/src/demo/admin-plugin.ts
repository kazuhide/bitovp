import type { Plugin } from "vite";

/** Fail the static build if an upstream secret or upload control changes shape. */
export function sampleOnly(): Plugin {
	return {
		name: "pages-sample-settings",
		enforce: "pre",
		transform(code, id) {
			if (!id.includes("/app/settings/")) return;
			function replace(marker: RegExp, substitution: string) {
				const result = code.replace(marker, substitution);
				if (result === code)
					throw new Error(`Sample-only control changed in ${id}`);
				return result;
			}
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
