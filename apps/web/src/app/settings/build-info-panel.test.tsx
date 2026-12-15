import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { LOCALES, messagesFor, translate } from "@/lib/i18n";
import { renderLocalized } from "@/test/render";
import { BuildInfoPanel } from "./build-info-panel";

describe("Settings Web build information", () => {
	for (const locale of LOCALES) {
		it(`${locale}: shows the full commit and identifies this Web only`, () => {
			const messages = messagesFor(locale);
			renderLocalized(
				<BuildInfoPanel version="0.1.0" commit={"a".repeat(40)} />,
				locale,
			);
			expect(
				screen.getByRole("heading", {
					name: translate(messages, "settingsBuild.title"),
				}),
			).toBeInTheDocument();
			expect(
				screen.getByText(translate(messages, "settingsBuild.scope")),
			).toBeInTheDocument();
			expect(screen.getByText("a".repeat(40))).toBeInTheDocument();
			expect(screen.getByText("0.1.0")).toBeInTheDocument();
			expect(
				screen.queryByText(/deployment profile|デプロイプロファイル/i),
			).toBeNull();
			expect(screen.queryByText(/UNRESTRICTED|AKAMAI_ONLY/)).toBeNull();
			expect(
				screen.getByRole("button", {
					name: translate(messages, "uiX.moreInformationFor", {
						label: translate(messages, "settingsBuild.title"),
					}),
				}),
			).toBeInTheDocument();
		});

		it(`${locale}: omits the commit row when the build has no commit metadata`, () => {
			renderLocalized(<BuildInfoPanel version="0.1.0" commit={null} />, locale);
			expect(
				screen.queryByText(
					translate(messagesFor(locale), "settingsBuild.commit"),
				),
			).toBeNull();
			expect(screen.getByText("0.1.0")).toBeInTheDocument();
			expect(document.querySelector("time")).toBeNull();
		});
	}
});

it("separates the current deployment, an unavailable check and a weekly rebuild of a different revision", async () => {
	const value = {
		head_sha: "a".repeat(40),
		head_branch: "main",
		status: "completed",
		conclusion: "success",
		id: 42,
		updated_at: "2026-12-13T01:02:03Z",
	};
	const fetch = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(async (url) => {
			const actual = String(url).includes("ci.yml");
			const weekly = String(url).includes("ffmpeg-source-build");
			return Response.json({
				workflow_runs: [
					{
						...value,
						head_sha: actual ? value.head_sha : "c".repeat(40),
						conclusion: weekly ? "failure" : "success",
					},
				],
			});
		});
	try {
		renderLocalized(
			<BuildInfoPanel
				version="1"
				commit={value.head_sha}
				previousCommit={"b".repeat(40)}
				deployedAt="2026-12-14T01:00:00.000Z"
			/>,
			"ja",
		);
		expect(screen.getByText("2026-12-14 01:00:00 UTC")).toBeVisible();
		expect(screen.getByText("前回配備からの差分")).toHaveAttribute(
			"href",
			expect.stringContaining("compare/"),
		);
		expect(fetch).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: /公開 GitHub/ }));
		expect(await screen.findByText("失敗")).toBeVisible();
		expect(screen.getByText("成功")).toBeVisible();
		expect(screen.getByText("取得不可")).toBeVisible();
		expect(screen.getByText(/別コミット/)).toBeVisible();
	} finally {
		fetch.mockRestore();
	}
});

it("only labels an empty workflow history as having no runs", async () => {
	const fetch = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(Response.json({ workflow_runs: [] }))
		.mockResolvedValueOnce(
			Response.json({ workflow_runs: [] }, { status: 403 }),
		)
		.mockResolvedValueOnce(Response.json({}));
	try {
		renderLocalized(
			<BuildInfoPanel version="1" commit={"a".repeat(40)} />,
			"ja",
		);
		fireEvent.click(screen.getByRole("button", { name: /公開 GitHub/ }));
		expect(
			await screen.findByRole("link", { name: "履歴なし" }),
		).toHaveAttribute("href", expect.stringContaining("workflows/ci.yml"));
		expect(screen.getAllByRole("link", { name: "取得不可" })).toHaveLength(2);
	} finally {
		fetch.mockRestore();
	}
});
