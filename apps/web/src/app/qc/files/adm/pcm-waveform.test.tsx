import { Blob as NodeBlob } from "node:buffer";
import { screen } from "@testing-library/react";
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
		[0, 18],
		[18, 36],
		[18, 36],
	]);
	await user.click(button("Hide waveforms"));
	expect(screen.queryByText("Digital silence")).not.toBeInTheDocument();
});
