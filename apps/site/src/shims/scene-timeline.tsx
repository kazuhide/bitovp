import { aisaBoxRect } from "@bitovp/core/aisa-insights";
import { type ComponentProps, useState } from "react";
import { markerTime } from "@/app/library/analysis-time";
import { SceneTimeline as AppTimeline } from "@/app/library/scene-timeline";
import { useT } from "@/lib/i18n/context";
import { IllustratedScene } from "../demo/illustrated-scene";
import { BunnyCredit } from "../demo/still-credit";
import { SITE_BASE } from "../site-config";

export function SceneTimeline(props: ComponentProps<typeof AppTimeline>) {
	const { document, time } = props;
	const { t } = useT();
	const [showBox, setShowBox] = useState(false);
	const shots = document.scenes.flatMap((scene) => scene.shots);
	const index = shots.findIndex(
		(shot) =>
			time !== null && time >= shot.startInSeconds && time < shot.endInSeconds,
	);
	const shot = shots[index];
	const subject = shot?.mainSubjects[0];
	const box = showBox && subject?.box2d ? aisaBoxRect(subject.box2d) : null;
	const bunny = document.title === "Big Buck Bunny";
	return (
		<>
			{shot && (
				<figure className="space-y-2">
					<div className="relative aspect-video overflow-hidden rounded-lg bg-zinc-950">
						{bunny ? (
							<img
								className="h-full w-full"
								src={`${SITE_BASE}demo-stills/bunny-${index + 1}-1080.jpg`}
								alt={shot.detailedDescription ?? ""}
								width={960}
								height={540}
							/>
						) : (
							<div
								role="img"
								aria-label={shot.detailedDescription}
								className="h-full w-full"
							>
								<IllustratedScene
									sample={
										document.title === "Harbor at Sunrise" ? "harbor" : "studio"
									}
									shot={index}
								/>
							</div>
						)}
						{box && (
							<span
								data-subject-box
								className="absolute ring-2 ring-inset ring-emerald-300"
								style={{
									left: `${box.x * 100}%`,
									top: `${box.y * 100}%`,
									width: `${box.w * 100}%`,
									height: `${box.h * 100}%`,
								}}
							>
								<span className="bg-zinc-950/90 px-1 text-xs text-zinc-100">
									{subject?.description}
								</span>
							</span>
						)}
					</div>
					<figcaption className="flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-300">
						<span className="font-mono">
							{markerTime(shot.startInSeconds)} –{" "}
							{markerTime(shot.endInSeconds)}
						</span>
						<label className="flex cursor-pointer items-center gap-2">
							<input
								type="checkbox"
								className="accent-emerald-400"
								checked={showBox}
								onChange={(event) => setShowBox(event.target.checked)}
							/>
							{t("library.subjectOverlay")}
						</label>
						{bunny && <BunnyCredit />}
					</figcaption>
				</figure>
			)}
			<AppTimeline {...props} />
		</>
	);
}
