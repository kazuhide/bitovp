import { LocaleProvider } from "@/lib/i18n/context";
import { localizedTitle, requestLocale } from "@/lib/i18n/metadata";
import { intakeCopy } from "./copy";
import { IntakeClient } from "./intake-client";

export const generateMetadata = localizedTitle("jobs.importWorkOrders");

export default async function WorkOrderIntakePage() {
	const locale = await requestLocale();
	// The VOD layout can outlive a language change in another tab. Use
	// its normal locale mismatch guard for this page-specific payload too.
	return (
		<LocaleProvider locale={locale} messages={{}}>
			<IntakeClient copy={intakeCopy(locale)} />
		</LocaleProvider>
	);
}
