import { Blob as NodeBlob } from "node:buffer";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { renderWithQuery } from "@/test/render";
import { PcmWaveform } from "./pcm-waveform";

it("reads on demand, pages physical channels, and clears previous readings while changing intervals", async () => {
	const user = userEvent.setup();
	const data = new Int16Array(18);
	data[8] = -32768;
	const file = new NodeBlob([data]) as Blob;
	const read = vi.spyOn(file, "slice");
	renderWithQuery(
		<PcmWaveform
			source={{
				file,
				dataStart: 0,
				channels: 9,
				sampleRate: 1,
				frames: 2,
				bitDepth: 16,
			}}
		/>,
	);
	const button = (name: string) => screen.getByRole("button", { name });
	expect(read).not.toHaveBeenCalled();
	await user.click(button("Show PCM waveforms"));
	expect(await screen.findAllByText("Digital silence")).toHaveLength(8);
	await user.click(button("Next channels"));
	expect(await screen.findByText("0.0 dBFS")).toBeVisible();
	expect(screen.queryByText("Digital silence")).not.toBeInTheDocument();
	read.mockImplementationOnce(() => {
		throw new Error("File changed");
	});
	await user.click(button("Next interval"));
	expect(screen.queryByText("0.0 dBFS")).not.toBeInTheDocument();
	await screen.findByRole("alert");
	await user.click(button("Retry"));
	await screen.findByText("Digital silence");
	expect(read.mock.calls).toEqual([
		[0, 18],
		[18, 36],
		[18, 36],
	]);
	await user.click(button("Hide waveforms"));
	expect(screen.queryByText("Digital silence")).not.toBeInTheDocument();
});

function openChannels(channels: number, data: Int16Array, sampleRate = 4) {
	const file = new NodeBlob([data]) as Blob;
	const read = vi.spyOn(file, "slice");
	const source = {
		file,
		dataStart: 0,
		channels,
		sampleRate,
		frames: data.length / channels,
		bitDepth: 16,
	};
	const user = userEvent.setup();
	const view = renderWithQuery(<PcmWaveform source={source} />);
	return { user, read, source, view };
}

it("finds silent and highest channels outside the visible rows, without another file read", async () => {
	const data = new Int16Array(16 * 8).fill(1);
	for (let i = 0; i < 4; i++) data[16 * i + 9] = 0;
	data[31] = -16384;
	data[47] = 16384;
	data[63] = -16384;
	data[64 + 10] = 14000;
	data[64 + 12] = -14000;
	const { user, read } = openChannels(16, data);
	await user.click(screen.getByRole("button", { name: "Show PCM waveforms" }));
	const next = await screen.findByRole("button", {
		name: /Silent channels 1.*CH 10/,
	});
	expect(screen.getAllByRole("radio")).toHaveLength(16);
	expect(screen.getAllByRole("listitem")).toHaveLength(8);
	await user.click(next);
	expect(
		screen.getByRole("radio", { name: /CH 10.*Digital silence/ }),
	).toBeChecked();
	expect(screen.getByText("Digital silence")).toBeVisible();
	expect(screen.getByText("All samples are zero")).toBeVisible();
	expect(screen.queryByText(/First peak at sample/)).not.toBeInTheDocument();
	await user.click(screen.getByRole("button", { name: /Highest peak.*CH 16/ }));
	expect(screen.getByText("First peak at sample 1")).toBeVisible();
	expect(screen.getByText("PCM −16384")).toBeVisible();
	expect(screen.getByRole("radio", { name: /CH 16.*-6.0 dBFS/ })).toBeChecked();
	expect(within(screen.getByRole("list")).getByText("-6.0 dBFS")).toBeVisible();
	expect(read.mock.calls).toEqual([[0, 128]]);
	await user.click(screen.getByRole("button", { name: "Next interval" }));
	expect(screen.queryByText("PCM −16384")).not.toBeInTheDocument();
	await user.click(
		await screen.findByRole("button", { name: /Highest peak.*CH 11/ }),
	);
	expect(screen.getByText("PCM +14000")).toBeVisible();
	expect(screen.getByText("First peak at sample 4")).toBeVisible();
	expect(
		screen.queryByRole("button", { name: /Silent channels/ }),
	).not.toBeInTheDocument();
	expect(read.mock.calls).toEqual([
		[0, 128],
		[128, 256],
	]);
});

it("cycles through all silent channels and reaches a partial last bank by keyboard", async () => {
	const data = new Int16Array(35).fill(0);
	data[16] = 1;
	const { user, read } = openChannels(35, data);
	await user.click(screen.getByRole("button", { name: "Show PCM waveforms" }));
	const jump = await screen.findByRole("button", {
		name: /Silent channels 34.*CH 02/,
	});
	await user.click(jump);
	expect(screen.getByRole("radio", { name: /CH 02/ })).toBeChecked();
	await user.click(screen.getByRole("button", { name: /Highest peak.*CH 17/ }));
	expect(
		screen.getByRole("radio", { name: /CH 17.*-90.3 dBFS/ }),
	).toBeChecked();
	await user.click(screen.getByRole("button", { name: "Next channels" }));
	await user.click(screen.getByRole("button", { name: "Next channels" }));
	expect(screen.getAllByRole("radio")).toHaveLength(3);
	expect(screen.getByRole("radio", { name: /CH 33/ })).toBeChecked();
	await user.click(screen.getByRole("radio", { name: /CH 34/ }));
	await user.keyboard("{ArrowRight}");
	expect(screen.getByRole("radio", { name: /CH 35/ })).toBeChecked();
	await user.click(
		screen.getByRole("button", { name: /Silent channels 34.*CH 01/ }),
	);
	expect(screen.getByRole("radio", { name: /CH 01/ })).toBeChecked();
	expect(read).toHaveBeenCalledTimes(1);
});

it("never invents a peak location for digital silence", async () => {
	const { user } = openChannels(1, new Int16Array(2));
	await user.click(screen.getByRole("button", { name: "Show PCM waveforms" }));
	expect(await screen.findByText("All samples are zero")).toBeVisible();
	expect(
		screen.queryByRole("button", { name: /Highest peak/ }),
	).not.toBeInTheDocument();
	expect(screen.queryByText(/First peak at sample/)).not.toBeInTheDocument();
});

it("drops the active window on a same-sized source replacement and only reads again on request", async () => {
	const { user, source, view, read } = openChannels(1, new Int16Array([7, -8]));
	const open = () =>
		user.click(screen.getByRole("button", { name: "Show PCM waveforms" }));
	await open();
	await screen.findByText("PCM −8");
	const nextFile = new NodeBlob([new Int16Array([12, 0])]) as Blob;
	const nextRead = vi.spyOn(nextFile, "slice");
	view.rerender(<PcmWaveform source={{ ...source, file: nextFile }} />);
	expect(screen.queryByRole("radio")).not.toBeInTheDocument();
	expect(screen.queryByText("PCM −8")).not.toBeInTheDocument();
	expect(nextRead).not.toHaveBeenCalled();
	await open();
	await screen.findByText("PCM +12");
	expect(nextRead).toHaveBeenCalledTimes(1);
	expect(read).toHaveBeenCalledTimes(1);
});
