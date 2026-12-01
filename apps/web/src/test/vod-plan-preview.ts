import { fireEvent, screen, within } from "@testing-library/react";

export function openVodPlanPreview() {
	const bar = screen.queryByTestId("wizard-step-bar");
	const button = bar
		? within(bar).queryByRole("button", { name: /^(Show plan|プランを表示)$/ })
		: null;
	if (button) fireEvent.click(button);
}

export function closeVodPlanPreview() {
	const dialog = screen
		.queryByTestId("vod-plan-preview")
		?.closest<HTMLElement>('[role="dialog"]');
	if (dialog)
		fireEvent.click(
			within(dialog).getByRole("button", { name: /^(Close|閉じる)$/ }),
		);
}

export function readVodPlanJson(): string {
	return readVodPlanPreview((preview) => {
		fireEvent.click(
			preview.getByRole("button", { name: /^(Plan JSON|プラン JSON)$/ }),
		);
		return preview.getByTestId("plan-json").textContent ?? "";
	});
}

export function countVodPlanIssues(match: RegExp): number {
	return readVodPlanPreview((preview) => preview.queryAllByText(match).length);
}

export function readVodPlanPreview<T>(
	read: (scope: ReturnType<typeof within>) => T,
): T {
	openVodPlanPreview();
	try {
		return read(within(screen.getByTestId("vod-plan-preview")));
	} finally {
		closeVodPlanPreview();
	}
}
