import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import { afterEach, expect, it, vi } from "vitest";
import { createBrowserForCredential } from "./factory";

const sdk = vi.hoisted(() => ({
	port: 0,
	loadCredentials:
		vi.fn<() => Promise<{ accessKeyId: string; secretAccessKey: string }>>(),
}));

vi.mock("@aws-sdk/client-s3", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@aws-sdk/client-s3")>();
	return {
		...actual,
		S3Client: class extends actual.S3Client {
			constructor(config: import("@aws-sdk/client-s3").S3ClientConfig) {
				super({ ...config, credentials: sdk.loadCredentials });
				const handler = this.config.requestHandler;
				const dispatch = handler.handle.bind(handler);
				const port = sdk.port;
				// Extract the signed request using the actual endpoint rules and
				// auth middleware. Only the transport destination is loopback.
				handler.handle = (request, options) =>
					dispatch(
						{ ...request, hostname: "127.0.0.1", protocol: "http:", port },
						options,
					);
			}
		},
	};
});

const bucket = "qc-fixture--usw2-az1--x-s3";
const zonalHost = `${bucket}.s3express-usw2-az1.us-west-2.amazonaws.com`;
const key = "test.mov";
const etag = '"fixture"';
const credentials = { accessKeyId: "fixture", secretAccessKey: "fixture" };
const credential = {
	provider: "AWS_S3",
	config: { region: "us-west-2" },
	secret: credentials,
} as const;
const cancellableReads = {
	readTimeoutMs: 1000,
	disableS3ExpressSessionAuth: true,
} as const;

type ObservedRequest = {
	operation: string | undefined;
	signedHost: string | undefined;
	signature: string | undefined;
	sessionToken: string | string[] | undefined;
	ifMatch: string | undefined;
};

async function withDirectoryFixture<T>(
	run: (requests: ObservedRequest[], connections: () => number) => Promise<T>,
) {
	vi.stubEnv("AWS_DEFAULTS_MODE", "standard");
	vi.stubEnv("AWS_S3_DISABLE_EXPRESS_SESSION_AUTH", "false");
	sdk.loadCredentials.mockReset().mockResolvedValue(credentials);
	const requests: ObservedRequest[] = [];
	let connections = 0;
	const server = createServer((request, response) => {
		const session = new URL(
			request.url ?? "/",
			"http://127.0.0.1",
		).searchParams.has("session");
		requests.push({
			operation: session ? "CreateSession" : request.method,
			signedHost: request.headers.host,
			signature: request.headers.authorization,
			sessionToken: request.headers["x-amz-s3session-token"],
			ifMatch: request.headers["if-match"],
		});
		if (session) {
			const expiration = new Date(Date.now() + 600_000).toISOString();
			response
				.writeHead(200, { "content-type": "application/xml" })
				.end(
					`<CreateSessionResult><Credentials><AccessKeyId>fixture-session</AccessKeyId><SecretAccessKey>fixture-session</SecretAccessKey><SessionToken>fixture-token</SessionToken><Expiration>${expiration}</Expiration></Credentials></CreateSessionResult>`,
				);
			return;
		}

		response
			.writeHead(200, { "content-length": 1, etag, "x-amz-version-id": "null" })
			.end(request.method === "GET" ? "x" : undefined);
	}).on("connection", () => {
		connections++;
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject).listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (!address || typeof address === "string")
		throw new Error("Missing loopback address");
	sdk.port = address.port;
	try {
		return await run(requests, () => connections);
	} finally {
		await new Promise<void>((resolve) => {
			server.close(() => resolve());
			server.closeAllConnections();
		});
	}
}

afterEach(() => vi.unstubAllEnvs());

it.each([
	{ scope: "legacy", requests: ["CreateSession", "HEAD", "GET"] },
	{ scope: "File QC", requests: ["HEAD", "GET"] },
])("keeps the directory endpoint and uses the expected $scope authentication", async (scenario) => {
	await withDirectoryFixture(async (requests) => {
		const browser = createBrowserForCredential(
			credential,
			scenario.scope === "File QC" ? cancellableReads : { readTimeoutMs: 1000 },
		);
		try {
			const head = await browser.headObject?.({ bucket, key });
			expect(head).toEqual({ size: 1, etag });
			const body = await browser.getObject?.({
				bucket,
				key,
				expect: head,
				expectSize: 1,
			});
			if (!body) throw new Error("Missing directory object");
			expect(await text(body)).toBe("x");
			expect(requests.map(({ operation }) => operation)).toEqual(
				scenario.requests,
			);
			for (const request of requests)
				expect(request.signedHost).toBe(zonalHost);
			expect(requests.at(-1)?.ifMatch).toBe(etag);
			for (const request of requests.filter(
				({ operation }) => operation !== "CreateSession",
			)) {
				if (scenario.scope === "File QC") {
					expect(request.signature).toMatch(
						/^AWS4-HMAC-SHA256 Credential=fixture\//,
					);
					expect(request.sessionToken).toBeUndefined();
				} else {
					expect(request.signature).toMatch(
						/^AWS4-HMAC-SHA256 Credential=fixture-session\//,
					);
					expect(request.sessionToken).toBe("fixture-token");
				}
			}
		} finally {
			browser.dispose?.();
		}
	});
});

it.each([
	"headObject",
	"getObject",
] as const)("does not dispatch a session or object request after canceling File QC %s", async (method) => {
	await withDirectoryFixture(async (requests, connections) => {
		let started!: () => void;
		let release!: () => void;
		const resolving = new Promise<void>((resolve) => {
			started = resolve;
		});
		const pendingIdentity = new Promise<void>((resolve) => {
			release = resolve;
		});
		sdk.loadCredentials.mockImplementation(async () => {
			started();
			await pendingIdentity;
			return credentials;
		});
		const browser = createBrowserForCredential(credential, cancellableReads);
		const controller = new AbortController();
		try {
			const request = browser[method]?.({
				bucket,
				key,
				signal: controller.signal,
			});
			if (!request) throw new Error("Missing directory read");
			const outcome = request.catch((error: unknown) => error);
			await resolving;
			controller.abort();
			browser.dispose?.();
			release();
			const result = await outcome;
			expect(requests).toEqual([]);
			expect(connections()).toBe(0);
			expect(result).toMatchObject({ name: "AbortError" });
		} finally {
			release();
			browser.dispose?.();
		}
	});
});
