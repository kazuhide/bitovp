import "server-only";
import type { ReactNode } from "react";
import { LocaleProvider } from "./context";
import { type Domain, domainMessages } from "./domains";
import { requestLocale } from "./metadata";

// App Router reuses parent layouts during client navigation. Nest the extra
// messages in the segment that owns them so they arrive on every entry path.
export function localizedLayout(domain: Domain) {
	return async function DomainLayout({ children }: { children: ReactNode }) {
		const locale = await requestLocale();
		return (
			<LocaleProvider locale={locale} messages={domainMessages(locale, domain)}>
				{children}
			</LocaleProvider>
		);
	};
}
