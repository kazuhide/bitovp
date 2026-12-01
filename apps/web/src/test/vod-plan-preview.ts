import { fireEvent, screen, within } from "@testing-library/react";

const planDialogName = /^(Plan preview|プランのプレビュー)$/;

export function openVodPlanPreview() {
	const button = screen.queryByRole("button", {
		name: /^(Show plan|プランを表示)$/,
	});
	if (button) fireEvent.click(button);
}

export function closeVodPlanPreview() {
	const dialog = screen.queryByRole("dialog", { name: planDialogName });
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
