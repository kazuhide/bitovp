import { normalizeSceneAnalysis } from "@bitovp/core";
import { act, fireEvent, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { renderLocalized } from "@/test/render";
import { fittedVideoFrame, SubjectOverlay } from "./subject-overlay";

it("aligns observations to contained video instead of letterbox or pillarbox bars", () => {
	expect(fittedVideoFrame(400, 225, 100, 100)).toEqual({
		left: 87.5,
		top: 0,
		width: 225,
		height: 225,
	});
	expect(fittedVideoFrame(400, 225, 200, 100)).toEqual({
		left: 0,
		top: 12.5,
		width: 400,
		height: 200,
	});
	expect(fittedVideoFrame(400, 225, 0, 0)).toBeNull();
	expect(fittedVideoFrame(400, 225, 100, 100, "cover")).toEqual({
		left: 0,
		top: -87.5,
		width: 400,
		height: 400,
	});
	expect(fittedVideoFrame(400, 225, 100, 100, "fill")).toEqual({
		left: 0,
		top: 0,
		width: 400,
		height: 225,
	});
});

const document = normalizeSceneAnalysis({
	metadata: { version: "1" },
	duration: 10,
	scenes: [
		{
			id: "00000000-0000-4000-8000-000000000001",
			startInSeconds: 0,
			endInSeconds: 10,
			shots: [
				{
					startInSeconds: 2,
					endInSeconds: 5,
					mainSubjects: [
						{
							classification: "Person",
							description: "Observed visitor",
							appearanceTimeInSeconds: 1,
							centerX: 25,
							centerY: 75,
						},
					],
				},
			],
		},
	],
});

it("shows whole-shot observations at percent positions, clears shot gaps and remeasures video metadata", () => {
	const host = window.document.createElement("div");
	const video = window.document.createElement("video");
	host.append(video);
	Object.defineProperties(video, {
		clientWidth: { value: 400 },
		clientHeight: { value: 225 },
		videoWidth: { value: 100, configurable: true },
		videoHeight: { value: 100 },
	});
	video.style.objectFit = "contain";
	const view = renderLocalized(
		<SubjectOverlay host={host} analysis={document} time={2} />,
	);
	const marker = screen.getByTitle("Observed visitor");
	expect(marker).toHaveStyle({ left: "25%", top: "75%" });
	expect(screen.getByTestId("subject-frame")).toHaveStyle({
		left: "87.5px",
		width: "225px",
	});
	view.rerender(<SubjectOverlay host={host} analysis={document} time={5} />);
	expect(screen.queryByText("Person")).not.toBeInTheDocument();
	view.rerender(<SubjectOverlay host={host} analysis={document} time={3} />);
	Object.defineProperty(video, "videoWidth", { value: 200 });
	fireEvent(video, new Event("resize"));
	expect(screen.getByTestId("subject-frame")).toHaveStyle({
		top: "12.5px",
		width: "400px",
	});
	view.rerender(<SubjectOverlay host={host} analysis={document} time={null} />);
	expect(screen.queryByText("Person")).not.toBeInTheDocument();
});

it("renders the latest sampled rectangle group on the shot clock and inside the fitted frame", () => {
	const host = window.document.createElement("div");
	const video = window.document.createElement("video");
	host.append(video);
	Object.defineProperties(video, {
		clientWidth: { value: 400 },
		clientHeight: { value: 225 },
		videoWidth: { value: 100 },
		videoHeight: { value: 100 },
	});
	const scene = document.scenes[0];
	const shot = scene?.shots[0];
	if (!scene || !shot) throw new Error("Missing shot fixture");
	const bounds = [200, 100, 800, 700] as [number, number, number, number];
	const observed = (name: string, appearanceTimeInSeconds: number) => ({
		classification: name,
		description: name,
		appearanceTimeInSeconds,
		// Deliberately disagree with the bounding box's origin.
		centerX: 99,
		centerY: 99,
		box2d: bounds,
	});
	const analysis = {
		...document,
		scenes: [
			{
				...scene,
				endInSeconds: 3,
				shots: [
					{
						...shot,
						mainSubjects: [
							observed("First sample", 0.5),
							observed("Second sample", 1.75),
							observed("Same timestamp", 1.75),
							observed("Shot endpoint", 3),
						],
					},
				],
			},
			{
				...scene,
				id: "00000000-0000-4000-8000-000000000002",
				startInSeconds: 3,
				shots: [],
			},
		],
	};
	const view = renderLocalized(
		<SubjectOverlay host={host} analysis={analysis} time={2.49} />,
	);
	expect(screen.queryByText("First sample")).not.toBeInTheDocument();
	view.rerender(<SubjectOverlay host={host} analysis={analysis} time={2.5} />);
	expect(screen.getByTitle("First sample")).toHaveStyle({
		left: "10%",
		top: "20%",
		width: "60%",
		height: "60%",
	});
	expect(screen.getByTestId("subject-frame")).toHaveStyle({
		left: "87.5px",
		width: "225px",
	});
	view.rerender(<SubjectOverlay host={host} analysis={analysis} time={3.74} />);
	expect(screen.getByTitle("First sample")).toBeInTheDocument();
	expect(screen.queryByText("Second sample")).not.toBeInTheDocument();
	view.rerender(<SubjectOverlay host={host} analysis={analysis} time={3.75} />);
	expect(screen.queryByText("First sample")).not.toBeInTheDocument();
	expect(screen.getByTitle("Second sample")).toBeInTheDocument();
	expect(screen.getByTitle("Same timestamp")).toBeInTheDocument();
	view.rerender(<SubjectOverlay host={host} analysis={analysis} time={2.5} />);
	expect(screen.getByTitle("First sample")).toBeInTheDocument();
	expect(screen.queryByText("Second sample")).not.toBeInTheDocument();
	view.rerender(<SubjectOverlay host={host} analysis={analysis} time={5} />);
	expect(screen.queryByText("Shot endpoint")).not.toBeInTheDocument();
	expect(screen.queryByTestId("subject-frame")).not.toBeInTheDocument();
});

it("discovers a Bitmovin-owned video inserted after the overlay mounts", async () => {
	const host = window.document.createElement("div");
	renderLocalized(<SubjectOverlay host={host} analysis={document} time={3} />);
	expect(screen.queryByText("Person")).not.toBeInTheDocument();
	const video = window.document.createElement("video");
	Object.defineProperties(video, {
		clientWidth: { value: 400 },
		clientHeight: { value: 225 },
		videoWidth: { value: 1920 },
		videoHeight: { value: 1080 },
	});
	await act(async () => {
		host.append(video);
	});
	expect(screen.getByText("Person")).toBeInTheDocument();
	await act(async () => {
		video.remove();
	});
	expect(screen.queryByText("Person")).not.toBeInTheDocument();
});
