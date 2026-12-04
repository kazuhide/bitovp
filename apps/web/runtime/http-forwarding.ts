import {
	type IncomingMessage,
	type RequestOptions,
	request,
	type ServerResponse,
} from "node:http";
import { Transform } from "node:stream";
import { nativeProofHeader } from "../../../scripts/post-deploy-native-identity.mjs";
import {
	MOQ_ARCHIVE_MAX_UPLOADS,
	MOQ_OBSERVATION_MAX_UPLOADS,
	MOQ_UPLOAD_BODY_TIMEOUT_MS,
} from "../config/moq-policy";
import {
	declaredBodyTooLarge,
	publicRequestBodyPolicy,
} from "../src/lib/server/request-body-limits";

function rejectBody(
	incoming: IncomingMessage,
	outgoing: ServerResponse,
	error: string,
	status = 413,
) {
	incoming.pause();
	const body = JSON.stringify({ error });
	outgoing.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": Buffer.byteLength(body),
		connection: "close",
	});
	// Destroying IncomingMessage sooner also destroys the response's socket.
	outgoing.end(body, () => incoming.destroy());
}

const maxMoqUploads = {
	archive: MOQ_ARCHIVE_MAX_UPLOADS,
	observation: MOQ_OBSERVATION_MAX_UPLOADS,
};
const moqUploads = { archive: 0, observation: 0 };

export function forwardHttpRequest(
	incoming: IncomingMessage,
	outgoing: ServerResponse,
	options: RequestOptions,
	connect: typeof request = request,
	nativeProof?: string,
) {
	const policy = publicRequestBodyPolicy(incoming.method, incoming.url);
	if (
		policy &&
		declaredBodyTooLarge(incoming.headers["content-length"], policy.limit)
	) {
		rejectBody(incoming, outgoing, policy.error);
		return;
	}
	const upload = policy?.moqUpload;
	if (upload && moqUploads[upload] >= maxMoqUploads[upload]) {
		rejectBody(incoming, outgoing, `MoQ ${upload} upload is busy`, 429);
		return;
	}
	let bodyDeadline: ReturnType<typeof setTimeout> | undefined;
	if (upload) {
		moqUploads[upload]++;
		let held = true;
		const release = () => {
			if (!held) return;
			held = false;
			clearTimeout(bodyDeadline);
			moqUploads[upload]--;
		};
		outgoing.once("finish", release);
		outgoing.once("close", release);
	}
	let rejected = false;
	let counter: Transform | undefined;
	const upstream = connect(options, (response) => {
		clearTimeout(bodyDeadline);
		if (rejected) {
			response.resume();
			return;
		}
		if (policy && !counter?.writableFinished) {
			// Input can end while unchecked chunks remain queued in the transform.
			incoming.unpipe(counter);
			incoming.pause();
			counter?.unpipe(upstream);
			counter?.destroy();
			outgoing.once("finish", () => {
				upstream.destroy();
				incoming.destroy();
			});
		}
		const headers = { ...response.headers };
		delete headers[nativeProofHeader];
		if (nativeProof) {
			headers[nativeProofHeader] = nativeProof;
			headers["cache-control"] = "private, no-store";
		}
		outgoing.writeHead(response.statusCode ?? 502, headers);
		response.pipe(outgoing);
		response.on("error", () => outgoing.destroy());
	});
	upstream.on("error", () => {
		clearTimeout(bodyDeadline);
		if (rejected || outgoing.writableEnded) return;
		if (outgoing.headersSent) {
			outgoing.destroy();
			return;
		}
		outgoing.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
		outgoing.end("Application is starting or unavailable");
	});
	incoming.on("aborted", () => {
		clearTimeout(bodyDeadline);
		counter?.destroy();
		upstream.destroy();
	});
	outgoing.on("close", () => {
		clearTimeout(bodyDeadline);
		if (!outgoing.writableFinished) {
			counter?.destroy();
			upstream.destroy();
		}
	});
	if (!policy) {
		incoming.pipe(upstream);
		return;
	}
	let received = 0;
	counter = new Transform({
		transform(chunk: Buffer, _encoding, callback) {
			if (chunk.byteLength > policy.limit - received) {
				rejected = true;
				incoming.unpipe(counter);
				incoming.pause();
				counter?.unpipe(upstream);
				upstream.destroy();
				rejectBody(incoming, outgoing, policy.error);
				callback(new Error("Request body is too large"));
				return;
			}
			received += chunk.byteLength;
			callback(null, chunk);
		},
	});
	counter.on("error", () => {});
	if (upload) {
		bodyDeadline = setTimeout(() => {
			if (rejected || outgoing.writableEnded || outgoing.headersSent) return;
			rejected = true;
			incoming.unpipe(counter);
			counter?.destroy();
			upstream.destroy();
			rejectBody(incoming, outgoing, `MoQ ${upload} body timed out`, 408);
		}, MOQ_UPLOAD_BODY_TIMEOUT_MS);
		bodyDeadline.unref();
		upstream.once("finish", () => clearTimeout(bodyDeadline));
	}
	incoming.pipe(counter).pipe(upstream);
}
