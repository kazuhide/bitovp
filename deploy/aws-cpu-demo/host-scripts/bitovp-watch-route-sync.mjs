import { createConnection, createServer } from "node:net";
import { pathToFileURL } from "node:url";
import { createSync } from "./route-sync.mjs";

export function postgresRoutes(pool) {
	async function scoped(org, run) {
		const client = await pool.connect();
		try {
			await client.query("BEGIN");
			await client.query(
				"SELECT set_config('bitovp.organization_id',$1,true)",
				[org],
			);
			const result = await run(client);
			await client.query("COMMIT");
			return result;
		} catch (error) {
			await client.query("ROLLBACK").catch(() => {});
			throw error;
		} finally {
			client.release();
		}
	}
	async function organizations() {
		return (await pool.query('SELECT id FROM "Organization"')).rows;
	}
	return {
		async list() {
			const rules = [];
			for (const { id } of await organizations()) {
				rules.push(
					...(await scoped(
						id,
						async (c) =>
							(
								await c.query(
									'SELECT "organizationId",id AS "ruleId" FROM "WatchRule" WHERE "awsManagedEventRouting" AND "organizationId"=$1',
									[id],
								)
							).rows,
					)),
				);
			}
			return rules;
		},
		async absent(ruleId) {
			for (const { id } of await organizations()) {
				if (
					await scoped(
						id,
						async (c) =>
							(
								await c.query(
									'SELECT 1 FROM "WatchRule" WHERE id=$1 FOR UPDATE NOWAIT',
									[ruleId],
								)
							).rowCount,
					)
				)
					return false;
			}
			return true;
		},
		async failed({ ruleId, organizationId }) {
			await scoped(organizationId, (c) =>
				c.query(
					'UPDATE "WatchRule" SET "lastSyncError"=$1 WHERE id=$2 AND "awsManagedEventRouting" AND "lastSyncError" IS NULL',
					["WATCH_ROUTE_SYNC_FAILED", ruleId],
				),
			);
		},
		async rule({ ruleId, organizationId }, lock, fn) {
			return scoped(organizationId, async (c) => {
				const {
					rows: [row],
				} = await c.query(
					'SELECT id, "organizationId", bucket, prefix, extensions, "triggerMode", "eventEnabled", "awsManagedEventRouting", "syncVersion", "syncedVersion", "lastSyncError","lastSyncedAt","configRevision","tokenVersion","s3EventTokenHash" FROM "WatchRule" WHERE id=$1 AND "organizationId"=$2' +
						(lock ? " FOR UPDATE NOWAIT" : ""),
					[ruleId, organizationId],
				);
				if (row?.awsManagedEventRouting) {
					const { rows } = await c.query(
						'SELECT (extract(epoch FROM "enabledAt")*1000)::float8 AS a, (extract(epoch FROM "disabledAt")*1000)::float8 AS b,"configRevision" AS rev FROM "WatchRuleEventWindow" WHERE "watchRuleId"=$1 AND "organizationId"=$2 ORDER BY "enabledAt" DESC, "configRevision" DESC LIMIT 21',
						[ruleId, organizationId],
					);
					row.windows = rows.reverse().map(({ a, b, rev }) => [a, b, rev]);
				}
				return fn(row, () =>
					c.query(
						'UPDATE "WatchRule" SET "syncedVersion"="syncVersion", "lastSyncedAt"=CURRENT_TIMESTAMP,"lastSyncError"=NULL WHERE id=$1 AND "awsManagedEventRouting" AND "syncVersion"=$2',
						[ruleId, row.syncVersion],
					),
				);
			});
		},
	};
}

export async function parameters(tenant, region) {
	const {
		SSMClient,
		GetParametersByPathCommand,
		GetParameterCommand,
		PutParameterCommand,
		DeleteParameterCommand,
	} = await import("@aws-sdk/client-ssm");
	const ssm = new SSMClient({ region, maxAttempts: 4 });
	const path = `/bitovp/${tenant}/watch-routes/`;
	const key = (kind, id) => `${path + kind}/${id}`;
	async function call(command) {
		try {
			return await ssm.send(command, {
				abortSignal: AbortSignal.timeout(3000),
			});
		} catch (err) {
			if (err.name !== "ParameterNotFound") throw err;
		}
	}
	return {
		async get(kind, id) {
			const result = await call(
				new GetParameterCommand({
					Name: key(kind, id),
					WithDecryption: kind === "token",
				}),
			);
			return result ? JSON.parse(result.Parameter.Value) : null;
		},
		async put(kind, id, value) {
			await call(
				new PutParameterCommand({
					Name: key(kind, id),
					Type: kind === "token" ? "SecureString" : "String",
					Value: JSON.stringify(value),
					Overwrite: true,
				}),
			);
		},
		async remove(kind, id) {
			await call(new DeleteParameterCommand({ Name: key(kind, id) }));
		},
		async list() {
			const items = new Map();
			for (const kind of ["token", "meta"]) {
				let NextToken;
				do {
					const resp = await call(
						new GetParametersByPathCommand({
							Path: path + kind,
							NextToken,
							Recursive: false,
							WithDecryption: false,
						}),
					);
					for (const { Name, Value, LastModifiedDate } of resp.Parameters ??
						[]) {
						const ruleId = Name.split("/").at(-1);
						items.set(
							ruleId,
							kind === "token"
								? {
										ruleId,
										tokenOnly: true,
										modifiedMs: LastModifiedDate?.getTime(),
									}
								: { ruleId, organizationId: JSON.parse(Value).organizationId },
						);
					}
					NextToken = resp.NextToken;
				} while (NextToken);
			}
			return [...items.values()];
		},
	};
}

export function createSocket(sync) {
	let reconciliation;
	const server = createServer((client) => {
		client.on("error", () => {});
		client.setTimeout(65000, () => client.destroy());
		client.setEncoding("utf8");
		let buffer = "";
		async function respond(line) {
			try {
				const request = JSON.parse(line);
				if (request.operation === "reconcileForStop") {
					// Always observe a fresh snapshot after the drain, even during timer repair.
					await reconciliation;
					await sync.reconcile({ strict: true });
				} else if (request.operation === "reconcile") {
					reconciliation ??= sync.reconcile().finally(() => {
						reconciliation = undefined;
					});
					await reconciliation;
				} else await sync.request(request);
				client.end('{"ok":true}\n');
			} catch (error) {
				client.end(
					`${JSON.stringify({
						ok: false,
						error: "WATCH_ROUTE_SYNC_FAILED",
						retryAfter: error.retryAfter,
					})}\n`,
				);
			}
		}
		client.on("data", (chunk) => {
			buffer += chunk;
			if (Buffer.byteLength(buffer) > 16384) return client.destroy();
			if (buffer.includes("\n")) {
				client.pause();
				void respond(buffer.split("\n", 1)[0]);
			}
		});
	});
	server.maxConnections = 64;
	return server;
}
if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	if (process.argv.includes("--reconcile")) {
		const socket = createConnection(process.env.BITOVP_AWS_WATCH_SYNC_SOCKET);
		socket.setTimeout(64000, () =>
			socket.destroy(new Error("Watch reconciliation timed out")),
		);
		const operation = process.argv.includes("--for-stop")
			? "reconcileForStop"
			: "reconcile";
		socket.on("connect", () =>
			socket.write(`${JSON.stringify({ operation })}\n`),
		);
		let response = "";
		for await (const part of socket) response += part;
		if (!JSON.parse(response).ok)
			throw new Error("Incomplete watch reconciliation");
	} else {
		const { Pool } = await import("pg");
		const origin = new URL(process.env.PUBLIC_BASE_URL);
		if (
			origin.protocol !== "https:" ||
			!process.env.TENANT_CODE ||
			process.env.LISTEN_FDS !== "1"
		)
			throw new Error("Invalid watch service environment");
		const pool = new Pool({
			connectionString: process.env.DATABASE_URL,
			max: 5,
			connectionTimeoutMillis: 2000,
			statement_timeout: 4000,
			idle_in_transaction_session_timeout: 18000,
		});
		pool.on("error", () => console.error("Database connection unavailable"));
		createSocket(
			createSync({
				db: postgresRoutes(pool),
				store: await parameters(
					process.env.TENANT_CODE,
					process.env.AWS_REGION,
				),
				origin: origin.origin,
			}),
		).listen({ fd: 3 });
	}
}
