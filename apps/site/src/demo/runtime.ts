import { z } from "zod";

export const DEMO_RUNTIME_KEY = "bitovp.pages-demo.operations.v1";
export type DemoStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export type DemoArea = "vod" | "live" | "library" | "qc" | "webhooks";
export type DemoRuntime = ReturnType<typeof createDemoRuntime>;
export type DemoRouteOptions = {
	json: (value: unknown, status?: number) => Response;
	readBody: (request: Request) => Promise<Record<string, unknown>>;
	now: () => number;
	runtime: DemoRuntime;
};

const switches = z.object({ gpu: z.boolean(), qcVmaf: z.boolean() });
const defaults = { gpu: true, qcVmaf: true };
const maxChars = 1_500_000;
const running = 800;
const finished = 1800;

function restore(storage?: DemoStore): Map<string, unknown> {
	try {
		const raw = storage?.getItem(DEMO_RUNTIME_KEY);
		if (raw && raw.length <= maxChars) {
			const saved = z.record(z.string(), z.json()).parse(JSON.parse(raw));
			return new Map(Object.entries(saved));
		}
	} catch {
		/* Corrupt or inaccessible tab storage starts with the fixtures. */
	}
	return new Map();
}

/** One clock and one feature snapshot per isolated browser transport. */
export function createDemoRuntime({
	now = Date.now,
	storage,
	publish,
}: {
	now?: () => number;
	storage?: DemoStore;
	publish?: (area: DemoArea, channelId?: string) => void;
} = {}) {
	const state = restore(storage);
	let flags = switches.safeParse(state.get("switches")).data ?? defaults;
	const listeners = new Set<() => void>();
	const timers = new Set<ReturnType<typeof setTimeout>>();
	function write(key: string, value: unknown) {
		state.set(key, structuredClone(value));
		if (!storage) return;
		try {
			const raw = JSON.stringify(Object.fromEntries(state));
			if (raw.length <= maxChars) storage.setItem(DEMO_RUNTIME_KEY, raw);
			else storage.removeItem(DEMO_RUNTIME_KEY);
		} catch {
			try {
				storage.removeItem(DEMO_RUNTIME_KEY);
			} catch {
				/* memory only */
			}
		}
	}
	function updateFlags(next: typeof defaults) {
		flags = next;
		for (const fn of listeners) fn();
	}
	return {
		gpu: () => flags.gpu,
		qcVmaf: () => flags.qcVmaf,
		flags: () => flags,
		subscribe(listener: () => void) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		setFlags(overrides: Partial<typeof defaults>) {
			const next = switches.parse({ ...flags, ...overrides });
			write("switches", next);
			updateFlags(next);
		},
		stage(createdAtMs: number): 0 | 1 | 2 {
			const elapsed = now() - createdAtMs;
			return elapsed < running ? 0 : elapsed < finished ? 1 : 2;
		},
		notify(area: DemoArea, channelId?: string) {
			if (!publish) return;
			publish(area, channelId);
			for (const delay of [running, finished]) {
				const timer = setTimeout(() => {
					timers.delete(timer);
					publish(area, channelId);
				}, delay);
				timers.add(timer);
			}
		},
		read<T>(key: string, fallback: T): T {
			return state.has(key) ? structuredClone(state.get(key) as T) : fallback;
		},
		write,
		reset() {
			for (const timer of timers) clearTimeout(timer);
			timers.clear();
			state.clear();
			try {
				storage?.removeItem(DEMO_RUNTIME_KEY);
			} catch {
				/* memory only */
			}
			updateFlags(defaults);
		},
	};
}
