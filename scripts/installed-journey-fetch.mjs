// Loaded only by the isolated Compose test stack. Keep the real provider SDK,
// call paths, envelopes and retries; redirect the synthetic account at the wire.
const fetchOriginal = globalThis.fetch.bind(globalThis);
const fixtureKeys = new Set([
	"installed-vod-journey",
	"installed-live-journey",
]);
globalThis.fetch = (input, init) => {
	const source = new URL(input instanceof Request ? input.url : String(input));
	if (source.hostname !== "api.bitmovin.com") return fetchOriginal(input, init);
	const request = new Request(input, init);
	if (
		source.origin !== "https://api.bitmovin.com" ||
		!source.pathname.startsWith("/v1/") ||
		!fixtureKeys.has(request.headers.get("x-api-key"))
	)
		throw new Error(
			"The installed journey requires an isolated provider account",
		);
	const target = new URL("http://journey-provider.internal:3300");
	target.pathname = source.pathname;
	target.search = source.search;
	return fetchOriginal(new Request(target, request), { redirect: "error" });
};
