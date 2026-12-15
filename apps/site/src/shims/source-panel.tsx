import type { ComponentProps } from "react";
import { SourcePanel as AppSourcePanel } from "@/app/library/source-panel";
import { LocaleProvider, useNamespace, useT } from "@/lib/i18n/context";

// Prefer the page language on direct visits. A pinned scene still selects
// its own analysis revision and language in the application panel.
export function SourcePanel(props: ComponentProps<typeof AppSourcePanel>) {
	const { locale } = useT();
	const library = useNamespace("library");
	const noPlayback =
		locale === "ja"
			? "シーンやショットを選ぶと、静止画と解析結果が切り替わります。"
			: "Select a scene or shot to change the still and its analysis.";
	return (
		<LocaleProvider
			locale={locale}
			messages={{ library: { ...library, noPlayback } }}
		>
			<AppSourcePanel {...props} initialLocale={locale} />
		</LocaleProvider>
	);
}
