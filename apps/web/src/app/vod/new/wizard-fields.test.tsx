import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { renderLocalized } from "@/test/render";
import { CodesInput, OptionsGrid } from "./wizard-fields";

function Harness() {
	const [value, setValue] = useState<string[] | undefined>(["ja"]);
	return (
		<>
			<CodesInput id="codes" value={value} onChange={setValue} />
			<button type="button" onClick={() => setValue(["en", "fr"])}>
				Import
			</button>
			<button type="button" onClick={() => setValue(undefined)}>
				Reset
			</button>
			<output>{JSON.stringify(value ?? [])}</output>
		</>
	);
}

describe("codes input", () => {
	it("retains comma input and reflects replacement/reset instead of stale text", async () => {
		const user = userEvent.setup();
		renderLocalized(<Harness />);
		const input = screen.getByPlaceholderText("ja, ko");
		await user.type(input, ", ko,");
		expect(input).toHaveValue("ja, ko,");
		expect(screen.getByRole("status")).toHaveTextContent('["ja","ko"]');
		await user.click(screen.getByRole("button", { name: "Import" }));
		expect(input).toHaveValue("en, fr");
		await user.click(screen.getByRole("button", { name: "Reset" }));
		expect(input).toHaveValue("");
	});
});

function AutomaticFrameRate() {
	const [value, onChange] = useState<{ rate?: number | null }>({});
	return (
		<>
			<OptionsGrid
				idBase="rate"
				value={value}
				fields={[
					{
						key: "rate",
						labelKey: "wizard.frameRateFps",
						control: "num",
						nullable: true,
						hintKey: "wizard.perTitleSamplesPinRateToNull",
					},
				]}
				onChange={onChange}
			/>
			<output>{JSON.stringify(value)}</output>
		</>
	);
}
it.each([
	"ja",
	"en",
] as const)("keeps automatic, omitted and explicit numeric values distinct in %s", async (locale) => {
	const user = userEvent.setup();
	renderLocalized(<AutomaticFrameRate />, locale);
	const auto = screen.getByRole("checkbox", {
		name: locale === "ja" ? "自動" : "Auto",
	});
	const rate = screen.getByRole("spinbutton");
	const output = screen.getByRole("status");
	expect(output.textContent).toBe("{}");
	await user.click(auto);
	expect(rate).toBeDisabled();
	expect(output.textContent).toBe('{"rate":null}');
	await user.click(auto);
	expect(rate).toBeEnabled();
	expect(output.textContent).toBe("{}");
	await user.type(rate, "30");
	expect(output.textContent).toBe('{"rate":30}');
});
