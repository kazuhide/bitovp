import type { Metadata } from "next";
import { cookies, headers } from "next/headers";
import { LOCALE_COOKIE, resolveLocale } from "@/lib/i18n";
import { intakeCopy } from "./copy";
import { IntakeClient } from "./intake-client";

export async function generateMetadata(): Promise<Metadata> {
	const [cookieStore, headerStore] = await Promise.all([cookies(), headers()]);
	const locale = resolveLocale({
		cookie: cookieStore.get(LOCALE_COOKIE)?.value,
		acceptLanguage: headerStore.get("accept-language"),
	});
	return { title: intakeCopy(locale).title };
}

export default function WorkOrderIntakePage() {
	return <IntakeClient />;
}
