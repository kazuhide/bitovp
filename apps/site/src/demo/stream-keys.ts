import { LiveStreamKeyError, liveChannelPlanSchema } from "@bitovp/core";
import { z } from "zod";
import { streamKeyCreateSchema } from "@/lib/live-runtime/schemas";
import { DEMO_ACCOUNT_ID } from "./fixtures";
import type { DemoRouteOptions } from "./runtime";

const account = z.literal(DEMO_ACCOUNT_ID);
const key = z.object({
	id: z.uuid(),
	name: z.string().max(256),
	type: z.enum(["RESERVED", "TEMPORARY"]),
	status: z.enum(["UNASSIGNED", "ASSIGNED"]),
	assignedEncodingId: z.string().optional(),
	assignedIngestPointId: z.string().optional(),
});
type Key = z.infer<typeof key>;
const page = z.strictObject({
	bitmovinAccountId: account,
	type: key.shape.type.optional(),
	status: key.shape.status.optional(),
	assignedEncodingId: z.string().optional(),
	limit: z.coerce.number().int().min(1).max(100).default(20),
	offset: z.coerce.number().int().nonnegative().default(0),
});
const requestSchema = z.union([
	z.strictObject({
		mode: z.literal("inspectForLive"),
		bitmovinAccountId: account,
		streamKeyId: z.uuid(),
	}),
	z.strictObject({
		mode: z.literal("reserveForLive"),
		bitmovinAccountId: account,
		name: z
			.string()
			.max(256)
			.regex(/^[^\p{Cc}]+$/u)
			.trim()
			.min(1),
	}),
	z.strictObject({
		bitmovinAccountId: account,
		streamKey: streamKeyCreateSchema,
	}),
]);
function reserved(name: string): Key {
	return {
		id: crypto.randomUUID(),
		name,
		type: "RESERVED",
		status: "UNASSIGNED",
	};
}

/** Only metadata crosses the picker boundary. Reveal synthesizes a demo value on demand. */
export function createDemoStreamKeys({
	runtime,
	json,
	readBody,
}: DemoRouteOptions) {
	const initial: Key[] = [
		reserved("Demo primary"),
		reserved("Demo backup"),
		{
			...reserved("Demo event"),
			status: "ASSIGNED",
			assignedEncodingId: "de000000-0000-4000-8000-000000000407",
		},
	];
	let keys =
		key.array().max(100).safeParse(runtime.read("keys", initial)).data ??
		initial;
	const save = (rows: Key[]) => {
		keys = rows;
		runtime.write("keys", rows);
	};
	const fail = (status = 400) => json({ error: "DEMO_STREAM_KEY" }, status);
	function release(encodingId: string) {
		save(
			keys.flatMap((k) =>
				k.assignedEncodingId !== encodingId
					? [k]
					: k.type === "TEMPORARY"
						? []
						: [{ id: k.id, name: k.name, type: k.type, status: "UNASSIGNED" }],
			),
		);
	}
	return {
		list: () => keys,
		// Build every binding on a copy before saving the channel. The caller
		// commits synchronously, only if both the key and channel checks pass.
		prepareAssignment(encodingId: string, plan: unknown) {
			const input = liveChannelPlanSchema.parse(plan).liveInput;
			if (input.kind !== "REDUNDANT_RTMP" || !input.staticIngestPoints) return;
			if (keys.some((k) => k.assignedEncodingId === encodingId))
				throw new LiveStreamKeyError("LIVE_STREAM_KEY_IN_USE");
			const next = [...keys];
			for (const point of input.staticIngestPoints) {
				const id = point.streamKeyConfiguration?.streamKeyId?.toLowerCase();
				const binding = {
					assignedEncodingId: encodingId,
					assignedIngestPointId: crypto.randomUUID(),
					status: "ASSIGNED" as const,
				};
				if (id) {
					const index = next.findIndex((k) => k.id === id);
					const current = next[index];
					if (current?.type !== "RESERVED")
						throw new LiveStreamKeyError("LIVE_STREAM_KEY_RESELECT");
					if (
						current.status !== "UNASSIGNED" ||
						current.assignedEncodingId ||
						current.assignedIngestPointId
					)
						throw new LiveStreamKeyError("LIVE_STREAM_KEY_IN_USE");
					next[index] = { ...current, ...binding };
				} else
					next.push({
						...reserved("Demo temporary"),
						type: "TEMPORARY",
						...binding,
					});
			}
			return next.length > 100 ? null : () => save(next);
		},
		release,
		reset() {
			keys = initial;
		},
		async route(request: Request, url: URL) {
			const match = /^\/api\/live\/stream-keys(?:\/([^/]+))?\/?$/.exec(
				url.pathname,
			);
			if (!match) return;
			const id = match[1];
			if (request.method === "GET" && !id) {
				const query = page.safeParse(Object.fromEntries(url.searchParams));
				if (!query.success) return fail();
				const { limit, offset, type, status, assignedEncodingId } = query.data;
				const rows = keys.filter(
					(k) =>
						(!type || type === k.type) &&
						(!status || status === k.status) &&
						(!assignedEncodingId ||
							assignedEncodingId === k.assignedEncodingId),
				);
				return json({
					items: rows.slice(offset, offset + limit),
					totalCount: rows.length,
					limit,
					offset,
				});
			}
			if (request.method === "POST") {
				const data = await readBody(request);
				if (
					id === "unassign" &&
					data.bitmovinAccountId === DEMO_ACCOUNT_ID &&
					typeof data.encodingId === "string"
				) {
					release(data.encodingId);
					return json({ encodingId: data.encodingId });
				}
				const result = requestSchema.safeParse(data);
				if (id || !result.success) return fail();
				const input = result.data;
				if ("mode" in input && input.mode === "inspectForLive") {
					const found = keys.find((k) => k.id === input.streamKeyId);
					return found ? json(found) : fail(404);
				}
				const name =
					"name" in input ? input.name : (input.streamKey.name ?? "Demo key");
				if (/Bearer\s|:\/\/|[?&]/i.test(name)) return fail();
				if (keys.length >= 40) return fail(409);
				const created = reserved(name);
				if ("streamKey" in input)
					created.type = input.streamKey.type ?? "RESERVED";
				// An operator-supplied value is never retained, including in tab storage.
				save([created, ...keys]);
				return json(created, 201);
			}
			if (url.searchParams.get("bitmovinAccountId") !== DEMO_ACCOUNT_ID)
				return fail();
			const found = keys.find((k) => k.id === id);
			if (!found) return fail(404);
			if (request.method === "GET")
				return json({ ...found, value: `demo-only-${found.id}` });
			if (request.method === "DELETE") {
				if (found.assignedEncodingId) return fail(409);
				save(keys.filter((k) => k.id !== id));
				return json({ id });
			}
			return fail(405);
		},
	};
}
