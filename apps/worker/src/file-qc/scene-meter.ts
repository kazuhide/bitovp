/**
 * Keep at most four hours of 120 fps luma and 10 Hz momentary loudness.
 * Values live for a single scan. Only scene decisions and the bounded
 * signature are persisted. Missing or duplicate observations disable inference.
 */
export type SceneMeter = {
	first: number;
	step: number;
	values: Uint8Array;
};

export function createSceneMeter(limit: number) {
	let values = new Uint8Array(256);
	let first = 0;
	let step = 0;
	let count = 0;
	let failed = false;
	return {
		observe(time: number, value: number) {
			if (failed) return;
			if (
				!Number.isSafeInteger(time) ||
				!Number.isFinite(value) ||
				value < 0 ||
				value > 255 ||
				count >= limit
			) {
				failed = true;
				return;
			}
			if (!count) first = time;
			if (count === 1) step = time - first;
			if (
				count &&
				(!(step > 0) ||
					!Number.isSafeInteger(step) ||
					first + count * step !== time)
			) {
				failed = true;
				return;
			}
			if (count === values.length) {
				const next = new Uint8Array(Math.min(limit, count * 2));
				next.set(values);
				values = next;
			}
			values[count++] = Math.round(value);
		},
		finish(): SceneMeter | undefined {
			return !failed && count > 1
				? { first, step, values: values.subarray(0, count) }
				: undefined;
		},
	};
}

/** EBU R128's momentary level always refers to the preceding 400 ms.
 * A zero byte means silence. Nonzero observations encode LUFS + 128. */
export function createSoundMeter() {
	const meter = createSceneMeter(144_000);
	return {
		observe(atMs: number, centiLufs: number | null) {
			meter.observe(
				atMs,
				centiLufs === null ? 0 : Math.max(0, 128 + centiLufs / 100),
			);
		},
		finish(windows: number | null) {
			const result = meter.finish();
			return result && result.step === 100 && result.values.length === windows
				? result
				: undefined;
		},
	};
}

export function createLumaMeter(metric: "YAVG" | "YDIF" = "YAVG") {
	const meter = createSceneMeter(1_728_000);
	let next = 0;
	let pending: number | null = null;
	let instance: string | undefined;
	let failed = false;
	return {
		observe(pointer: string, message: string) {
			if (failed || !message) return;
			instance ??= pointer;
			if (pointer !== instance) {
				failed = true;
				return;
			}
			const heading =
				/^frame:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:\s*\S+$/u.exec(message);
			if (heading && pending === null && Number(heading[1]) === next) {
				pending = Number(heading[2]);
				return;
			}
			const sample = /^lavfi\.signalstats\.(YAVG|YDIF)=(\d+(?:\.\d+)?)$/u.exec(
				message,
			);
			if (!sample || sample[1] !== metric || pending === null) {
				failed = true;
				return;
			}
			meter.observe(pending, Number(sample[2]));
			next++;
			pending = null;
		},
		finish() {
			return failed || pending !== null ? undefined : meter.finish();
		},
	};
}
