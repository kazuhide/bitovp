/** Shared by the browser plan schema and the server-side capture gateway. */
export function parseInputCaptureGatewayUrl(
	value: string | undefined,
): URL | null {
	const url = value ? URL.parse(value) : null;
	return url?.protocol === "https:" &&
		!url.username &&
		!url.password &&
		!url.search &&
		!url.hash &&
		url.pathname === "/"
		? url
		: null;
}
