import { setTimeout as sleep } from "node:timers/promises";

const tunnel =
	/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com$/;
const metrics = "http://ingress:20241/quicktunnel";
export const initialDnsWaitMs = 600_000;

export function startTime(value, now = Date.now()) {
	if (value === undefined) return now;
	const time = /^\d{10}$/.test(value)
		? Number(value) * 1000
		: /^\d{13}$/.test(value)
			? Number(value)
			: /^\d{4}-\d\d-\d\dT/.test(value)
				? Date.parse(value)
				: NaN;
	if (!Number.isFinite(time) || time > now) throw new Error("Invalid start");
	return time;
}

// Never expose registration URLs, notes or tokens. Every organization is read
// under its own RLS setting even when several use the same public receiver.
export async function ingressStatus(db, snapshot) {
	const registrations = { ACTIVE: 0, SKIPPED: 0, FAILED: 0, DELETED: 0 };
	for (const { id } of await db.organization.findMany({
		select: { id: true },
	})) {
		const rows = await db.$transaction(async (tx) => {
			await tx.$executeRaw`SET TRANSACTION READ ONLY`;
			await tx.$queryRaw`SELECT set_config('bitovp.organization_id', ${id}, true)`;
			return tx.webhookRegistration.groupBy({
				by: ["status"],
				_count: { _all: true },
			});
		});
		for (const row of rows) {
			if (!Object.hasOwn(registrations, row.status))
				throw new Error("Unexpected status");
			registrations[row.status] += row._count._all;
		}
	}
	const url = snapshot?.current?.baseUrl;
	return {
		mode: snapshot?.mode ?? null,
		baseUrl: snapshot?.mode === "quick-tunnel" && tunnel.test(url) ? url : null,
		checkedAt: snapshot?.checkedAt ?? null,
		registrations,
	};
}

async function getJson(request, url, status, timeout) {
	const response = await request(url, {
		method: "GET",
		cache: "no-store",
		redirect: "error",
		headers: { accept: "application/json" },
		signal: AbortSignal.timeout(timeout),
	});
	// cloudflared's local metrics handler can return JSON as text/plain.
	if (
		response.status !== status ||
		(url !== metrics &&
			!/^application\/json(?:\s*;|$)/i.test(
				response.headers.get("content-type"),
			))
	) {
		await response.body?.cancel();
		return null;
	}
	return response.json();
}

export async function probeIngress(
	mode,
	started,
	snapshot,
	{ request = fetch, now = Date.now, pause = sleep } = {},
) {
	async function poll(ms, interval, failure, attempt) {
		const end = now() + ms;
		while (now() < end) {
			const before = now();
			let result;
			try {
				result = await attempt(Math.max(1, Math.min(3000, end - before)));
			} catch {
				// Do not include URLs from errors, network responses or DB details.
			}
			if (result && now() <= end) return result;
			await pause(Math.max(0, Math.min(before + interval, end) - now()));
		}
		throw new Error(failure);
	}
	async function readTunnel(ms) {
		const body = await getJson(request, metrics, 200, ms);
		if (typeof body?.hostname !== "string") return null;
		const origin = `https://${body.hostname}`;
		return tunnel.test(origin) ? origin : null;
	}

	const off = mode === "off";
	const url = off
		? null
		: await poll(30000, 1000, "TUNNEL_UNAVAILABLE", readTunnel);
	let freshUntil = 0;
	// observedAt intentionally survives a tick with an unchanged URL.
	async function matchesSnapshot() {
		const row = await snapshot();
		const checked = Date.parse(row?.checkedAt);
		const current = now();
		if (!(checked >= Math.max(started, current - 45000) && checked <= current))
			return false;
		freshUntil = checked + 45000;
		return off
			? row.mode === "none" && row.current === null
			: row.mode === "quick-tunnel" &&
					row.current?.source === "cloudflared-quicktunnel" &&
					row.current.baseUrl === url;
	}
	await poll(45000, 1000, "INGRESS_NOT_READY", matchesSnapshot);
	if (off) return "OFF_OK";

	// Never follow a replacement tunnel or rely on a stale DB check while
	// the first DNS record propagates through a negative resolver cache.
	let waitedForDns = false;
	async function revalidate(ms) {
		if (!waitedForDns && now() <= freshUntil) return;
		if ((await readTunnel(ms).catch(() => null)) !== url)
			throw new Error("TUNNEL_UNAVAILABLE");
		if (!(await matchesSnapshot().catch(() => false)))
			throw new Error("INGRESS_NOT_READY");
	}

	// Only an unbroken sequence of initial DNS errors gets the longer
	// window. The first HTTP response or any other error starts the usual
	// 20-second budget, and subsequent DNS failures cannot extend it.
	const dnsEnd = now() + initialDnsWaitMs;
	let httpEnd;
	for (;;) {
		const before = now();
		const end = httpEnd ?? dnsEnd;
		if (before >= end) throw new Error("PUBLIC_HEALTH_FAILED");
		await revalidate(Math.min(3000, end - before));
		const remaining = end - now();
		if (remaining <= 0) throw new Error("PUBLIC_HEALTH_FAILED");
		let health;
		let dnsError = false;
		try {
			health = await getJson(
				request,
				`${url}/api/health`,
				200,
				Math.min(3000, remaining),
			);
		} catch (error) {
			const code = error?.cause?.code;
			dnsError = code === "ENOTFOUND" || code === "EAI_AGAIN";
		}
		if (
			health?.status === "ok" &&
			health.service === "bitovp-web" &&
			now() <= end
		)
			break;
		if (dnsError && httpEnd === undefined) waitedForDns = true;
		else httpEnd ??= before + 20_000;
		await pause(
			Math.max(0, Math.min(before + 3000, httpEnd ?? dnsEnd) - now()),
		);
	}
	await revalidate(3000);
	const root = await getJson(request, `${url}/`, 403, 3000).catch(() => null);
	if (root?.error !== "This host serves only the webhook receiver")
		throw new Error("PUBLIC_UI_NOT_BLOCKED");
	return `PROBE_OK ${url}`;
}
