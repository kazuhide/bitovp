import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { expect, it, vi } from "vitest";
import { renderLocalized as render } from "@/test/render";
import { CheckboxField } from "./checkbox-field";
import { Collapsible } from "./collapsible";

it("has one checkbox name and keeps help separate from label presses", async () => {
	const changed = vi.fn();
	function Example() {
		const [on, setOn] = useState(false);
		return (
			<CheckboxField
				id="example"
				label="Use this track"
				checked={on}
				onChange={(value) => {
					setOn(value);
					changed(value);
				}}
				help="When selected, the track is included."
				hint="Optional"
			/>
		);
	}
	const user = userEvent.setup();
	render(<Example />);
	const box = screen.getByRole("checkbox", { name: "Use this track" });
	expect(box).toHaveAccessibleDescription("Optional");
	expect(screen.getAllByText("Use this track")).toHaveLength(1);
	await user.click(screen.getByText("Use this track"));
	expect(box).toBeChecked();
	expect(box).toHaveFocus();
	await user.keyboard(" ");
	expect(box).not.toBeChecked();
	await user.tab();
	const trigger = screen.getByRole("button", { name: /Use this track/ });
	expect(trigger).toHaveFocus();
	await user.keyboard("{Enter}");
	expect(await screen.findByRole("note")).toHaveTextContent("When selected");
	await user.keyboard("{Escape}");
	await waitFor(() => expect(trigger).toHaveFocus());
	expect(changed.mock.calls).toEqual([[true], [false]]);
});

it("keeps a blocked reason available independently of the disabled checkbox", async () => {
	const onChange = vi.fn();
	render(
		<CheckboxField
			id="restricted"
			label="Include"
			checked
			disabled
			error="Permission required"
			onChange={onChange}
		/>,
	);
	const box = screen.getByRole("checkbox", { name: "Include" });
	expect(box).toHaveAccessibleDescription("Permission required");
	expect(box).toBeInvalid();
	expect(box).toBeDisabled();
	await userEvent.click(screen.getByText("Include"));
	expect(onChange).not.toHaveBeenCalled();
});

function toggle(details: HTMLDetailsElement, open: boolean) {
	details.open = open;
	fireEvent(details, new Event("toggle"));
}

it("delays expensive content until first open and retains drafts across closes", () => {
	const change = vi.fn();
	const view = render(
		<Collapsible summary="Advanced" deferContent onOpenChange={change}>
			<input aria-label="Draft" />
		</Collapsible>,
	);
	const details = view.container.querySelector("details");
	if (!details) throw new Error("Missing disclosure");
	expect(screen.queryByLabelText("Draft")).toBeNull();
	toggle(details, true);
	const input = screen.getByLabelText("Draft");
	fireEvent.change(input, { target: { value: "Edited" } });
	toggle(details, false);
	expect(screen.getByLabelText("Draft")).toHaveValue("Edited");
	expect(change.mock.calls).toEqual([[true], [false]]);
});

it("opens on a new error without discarding the operator’s choice or closing on correction", async () => {
	function section(error: boolean) {
		return (
			<Collapsible summary="Encoding" expandOnError={error}>
				Options
			</Collapsible>
		);
	}
	const view = render(section(false));
	const details = view.container.querySelector("details");
	if (!details) throw new Error("Missing disclosure");
	expect(details.open).toBe(false);
	view.rerender(section(true));
	await waitFor(() => expect(details.open).toBe(true));
	toggle(details, false);
	view.rerender(section(true));
	expect(details.open).toBe(false);
	view.rerender(section(false));
	view.rerender(section(true));
	view.rerender(section(false));
	expect(details.open).toBe(true);
});

it("accepts an explicit parent opening and reports a user close only once", () => {
	const onOpenChange = vi.fn();
	function Parent() {
		const [open, setOpen] = useState(false);
		return (
			<>
				<button type="button" onClick={() => setOpen(true)}>
					Locate
				</button>
				<Collapsible
					summary="Effects"
					initialOpen
					open={open}
					onOpenChange={(value) => {
						setOpen(value);
						onOpenChange(value);
					}}
					deferContent
				>
					<input aria-label="Nested" />
				</Collapsible>
			</>
		);
	}
	const view = render(<Parent />);
	const details = view.container.querySelector("details");
	if (!details) throw new Error("Missing disclosure");
	expect(details.open).toBe(false);
	expect(screen.queryByLabelText("Nested")).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "Locate" }));
	expect(details.open).toBe(true);
	expect(onOpenChange).not.toHaveBeenCalled();
	const nested = screen.getByLabelText("Nested");
	fireEvent.change(nested, { target: { value: "Kept" } });
	toggle(details, false);
	expect(onOpenChange.mock.calls).toEqual([[false]]);
	fireEvent.click(screen.getByRole("button", { name: "Locate" }));
	expect(screen.getByLabelText("Nested")).toHaveValue("Kept");
});
