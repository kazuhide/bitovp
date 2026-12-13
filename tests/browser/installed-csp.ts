import type { Page } from "@playwright/test";

export async function detectBlockedScriptCompilation(page: Page) {
	// A feature probe may catch EvalError before the pageerror listener sees it.
	await page.addInitScript(() => {
		document.addEventListener("securitypolicyviolation", (event) => {
			if (
				event.effectiveDirective === "script-src" &&
				event.blockedURI === "eval"
			) {
				throw new Error("Client code tried to compile a script under CSP");
			}
		});
	});
}
