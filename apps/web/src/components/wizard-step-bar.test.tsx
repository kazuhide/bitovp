import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { expect, it, vi } from "vitest";
import { renderLocalized as render } from "@/test/render";
import { WizardStepBar, WizardStepButtons } from "./wizard-step-bar";

const steps = [
	{ step: 0, label: "Source" },
	{ step: 6, label: "Output" },
	{ step: 8, label: "Review" },
] as const;

it.each([
	false,
	true,
])("follows actual positions and retains focus when a move disappears (beside plan %s)", async (besidePlan) => {
	const user = userEvent.setup();
	const moved = vi.fn();
	function Flow() {
		const [currentStep, setCurrent] = useState(0);
		const props = {
			steps,
			currentStep,
			onStepChange: (id: number) => {
				moved(id);
				setCurrent(id);
			},
		};
		return (
			<section>
				<WizardStepBar {...props} besidePlan={besidePlan} />
				{besidePlan ? <WizardStepButtons {...props} /> : null}
			</section>
		);
	}
	const view = render(<Flow />);
	const moves = () =>
		[...view.container.querySelectorAll("button[data-wizard-move]")].map((b) =>
			b.getAttribute("data-wizard-move"),
		);
	expect(moves()).toEqual(["next"]);
	const next = screen.getByRole("button", { name: "Next" });
	expect(next).toHaveClass("border-control-edge", "bg-zinc-900");
	await user.click(next);
	expect(moves()).toEqual(["back", "next"]);
	expect(screen.getByRole("button", { name: "2. Output" })).toHaveAttribute(
		"aria-current",
		"step",
	);
	await user.click(screen.getByRole("button", { name: "Next" }));
	expect(moves()).toEqual(["back"]);
	expect(screen.getByRole("button", { name: "3. Review" })).toHaveFocus();
	await user.click(screen.getByRole("button", { name: "Back" }));
	await user.click(screen.getByRole("button", { name: "Back" }));
	expect(moves()).toEqual(["next"]);
	expect(screen.getByRole("button", { name: "1. Source" })).toHaveFocus();
	expect(moved.mock.calls).toEqual([[6], [8], [6], [0]]);
});

it("keeps the blocked reason visible when step navigation is disabled", () => {
	render(
		<WizardStepBar
			steps={steps}
			currentStep={6}
			navigationDisabledReason="Saving…"
			onStepChange={vi.fn()}
		/>,
	);
	expect(screen.getByRole("status")).toHaveTextContent("Saving…");
	for (const button of screen.getAllByRole("button"))
		expect(button).toBeDisabled();
});
