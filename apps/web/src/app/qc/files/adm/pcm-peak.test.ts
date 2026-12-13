import { expect, it } from "vitest";
import { includePeak, type PcmPeak } from "./pcm-peak";

function peak(samples: number[]) {
	return samples.reduce<PcmPeak | undefined>(includePeak, undefined);
}

it("distinguishes an empty interval from measured silence at offset zero", () => {
	expect(peak([])).toBeUndefined();
	expect(peak([0, 0, 0])).toEqual({ sample: 0, offset: 0 });
});

it.each([
	16, 24, 32,
])("keeps the sign and earliest offset for %i-bit PCM", (bits) => {
	const min = -(2 ** (bits - 1));
	const max = -min - 1;
	expect(peak([0, -max, max, -max])).toEqual({ sample: -max, offset: 1 });
	expect(peak([max, -max, max])).toEqual({ sample: max, offset: 0 });
	expect(peak([max, 0, min, min])).toEqual({ sample: min, offset: 2 });
});

it("counts zeros and measures offsets relative to the selected interval", () => {
	const channel = [-32768, -1, 0, 0, 1, -2, 32767];
	expect(peak(channel.slice(2, 6))).toEqual({ sample: -2, offset: 3 });
});
