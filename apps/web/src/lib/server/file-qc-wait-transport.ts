import "server-only";
import { request as http } from "node:http";
import { request as https } from "node:https";
import { declaredBodyTooLarge } from "./request-body-limits";

export const QC_TRANSLATION_RESPONSE_BYTES = 128 * 1024;

type ChatPost = {
	body: string;
	signal: AbortSignal;
	headers: Record<string, string>;
	method: "POST";
	redirect: "error";
	cache: "no-store";
};

// Non-streaming inference can outlast fetch's independent deadline for
// receiving headers or body bytes. Use a single deadline for the socket
// and response, controlled by the caller through its AbortSignal.
export async function postWaitingTranslation(
	endpoint: string,
	init: ChatPost,
): Promise<Response> {
	const url = new URL(endpoint);
	if (
		!["http:", "https:"].includes(url.protocol) ||
		!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
		url.pathname !== "/v1/chat/completions" ||
		url.username ||
		url.password ||
		url.search ||
		url.hash
	)
		throw new Error("Invalid translation endpoint");
	init.signal.throwIfAborted();
	const request = url.protocol === "https:" ? https : http;
	return new Promise((resolve, reject) => {
		const req = request(
			url,
			{
				method: "POST",
				agent: false,
				signal: init.signal,
				headers: {
					...init.headers,
					"accept-encoding": "identity",
					"content-length": Buffer.byteLength(init.body),
				},
			},
			(res) => {
				const fail = () => {
					reject(new Error("Incomplete local translation"));
					res.destroy();
				};
				res.on("error", reject);
				res.on("close", () => {
					if (!res.complete) fail();
				});
				if (
					res.statusCode !== 200 ||
					(res.headers["content-encoding"] ?? "identity").toLowerCase() !==
						"identity" ||
					declaredBodyTooLarge(
						res.headers["content-length"],
						QC_TRANSLATION_RESPONSE_BYTES,
					)
				) {
					fail();
					return;
				}
				const bytes = new Uint8Array(QC_TRANSLATION_RESPONSE_BYTES);
				let size = 0;
				res.on("data", (chunk: Buffer) => {
					if (chunk.byteLength > bytes.byteLength - size) {
						fail();
						return;
					}
					bytes.set(chunk, size);
					size += chunk.byteLength;
				});
				res.on("end", () => {
					if (!res.complete || init.signal.aborted) {
						fail();
						return;
					}
					resolve(new Response(bytes.subarray(0, size)));
				});
			},
		);
		req.on("error", reject);
		req.end(init.body);
	});
}
