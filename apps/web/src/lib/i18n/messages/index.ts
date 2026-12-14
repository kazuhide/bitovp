import type { Locale, Messages } from "../runtime";
import { en } from "./en";
import { ja } from "./ja";

export function messagesFor(locale: Locale): Messages {
	return locale === "ja" ? ja : en;
}
