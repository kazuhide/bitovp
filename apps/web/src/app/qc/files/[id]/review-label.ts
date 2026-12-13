import { type Locale, messagesFor } from "@/lib/i18n";

// Keep custom rule IDs visible and never use them to traverse the catalog.
export function findingLabel(ruleId: string, locale: Locale) {
	const labels = messagesFor(locale).fileQc.studio.rule;
	return Object.hasOwn(labels, ruleId)
		? labels[ruleId as keyof typeof labels]
		: ruleId;
}
