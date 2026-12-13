import "server-only";
import { randomBytes } from "node:crypto";

export const POLICY_HEADER = "Content-Security-Policy";

/** A fresh document policy for the Next renderer and the browser. */
export function consolePolicy(pathname: string, https: boolean): string {
	const nonce = randomBytes(18).toString("base64");
	const dev = process.env.NODE_ENV === "development";
	// Sign-in, setup and rotation end in a full document navigation. In the
	// console, App Router can transition to a player without loading a new CSP.
	const authPage = ["/login", "/setup", "/change-password"].includes(
		pathname.replace(/\/$/, ""),
	);
	// Selected storage and CDN origins are per-job. HTTPS consoles never
	// need to fetch HTTP renditions. Blob workers handle HLS demuxing.
	const sources = https ? "https:" : "https: http:";
	return [
		"default-src 'none'",
		`script-src 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`,
		"script-src-attr 'none'",
		// React style props, Radix overlays and player skins set runtime CSS.
		"style-src 'self' 'unsafe-inline'",
		"font-src 'self' data:",
		"img-src 'self' data: blob:",
		`connect-src 'self'${authPage ? "" : ` blob: ${sources}`}${dev ? " ws: wss:" : ""}`,
		...(authPage
			? []
			: [
					`media-src 'self' blob: ${sources}`,
					"worker-src 'self' blob:",
					// MoQ analytics uses a same-origin, initially blank iframe.
					"frame-src 'self'",
				]),
		"base-uri 'none'",
		"object-src 'none'",
		"form-action 'self'",
		"frame-ancestors 'none'",
	].join("; ");
}
