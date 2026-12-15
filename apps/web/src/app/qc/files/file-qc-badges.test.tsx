import { screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { renderLocalized } from "@/test/render";
import { FileQcState } from "./file-qc-badges";

it.each([
	["PASS", "Pass"],
	["PASS_WITH_WARNINGS", "Pass with warnings"],
	["NEEDS_REMEDIATION", "要修正"],
	["FAIL", "Failure"],
] as const)("distinguishes a finished run from its %s verdict in Japanese", (verdict, label) => {
	renderLocalized(
		<FileQcState
			status="FINISHED"
			verdict={verdict}
			cancelRequestedAt={null}
		/>,
		"ja",
	);
	expect(screen.getByText("完了")).toBeVisible();
	expect(screen.getByText(label)).toBeVisible();
});

it.each([
	["PROBING", "ファイル形式とトラックを確認中"],
	["ANALYZING", "映像・音声を解析中"],
	["ERROR", "エラー"],
] as const)("keeps %s separate from a quality verdict", (status, label) => {
	renderLocalized(
		<FileQcState status={status} verdict={null} cancelRequestedAt={null} />,
		"ja",
	);
	expect(screen.getByText(label)).toBeVisible();
	expect(screen.getByText("未確定")).toBeVisible();
	expect(screen.queryByText(/Pass|Failure/)).toBeNull();
});

it("labels a structural probe as limited in scope without implying a verdict", () => {
	renderLocalized(
		<FileQcState
			status="FINISHED"
			mode="FAST_STRUCTURAL"
			verdict={null}
			cancelRequestedAt={null}
		/>,
		"ja",
	);
	expect(screen.getByText("ファイル形式とトラックのみ")).toBeVisible();
	expect(screen.queryByText(/Pass|Failure|未確定/)).toBeNull();
});
