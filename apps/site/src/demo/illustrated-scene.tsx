import { useId } from "react";

const ink = "#172b42";
const paper = "#fff0cd";
const coral = "#e96747";
const mooringLine = "M-20 167l281 84q126 43 193 -9l203 -140";

// Wide shots and cutaways share the same waterfront and morning light.
function Harbor({ shot }: { shot: number }) {
	const sky = useId();
	const dawn = shot < 2;
	return (
		<>
			<defs>
				<linearGradient id={sky} x2="0" y2="1">
					<stop stopColor={dawn ? "#425c85" : "#65a4bb"} />
					<stop offset="1" stopColor={dawn ? "#eb9f93" : "#ffcf88"} />
				</linearGradient>
			</defs>
			<path fill={`url(#${sky})`} d="M0 0H640V208H0z" />
			{!dawn && <circle cx="159" cy="142" r="50" fill={paper} />}
			<path
				fill={paper}
				opacity=".48"
				d="M0 58h100l44 5H0zM80 80h90l60 5H40zM480 48h160v9H414zM289 113h86l36 4H250z"
			/>
			<path
				fill="none"
				stroke={ink}
				strokeWidth="3"
				d="M255 56q11 -1 18 10q2 -12 16 -14M311 88q9 -2 14 6q1 -9 11 -10M346 35q12 -5 23 6q5 -15 17 -18"
			/>
			<path
				fill="#747992"
				d="M0 126l56 17 54 26 52 -9 84 28 51 -21 33 4 70 -20 81 15 68 -29 91 4v68H0z"
			/>
			<path
				fill="#36516a"
				d="M0 153l66 14 47 19 92 17 233 -2 53 -20 51 1 98 -32v67H0z"
			/>
			<path fill={dawn ? "#426985" : "#38828e"} d="M0 203H640V360H0z" />
			<path
				fill="#19435b"
				d="M0 240l113 -9 -58 19 126 -6 253 -10 206 -12v138H0z"
			/>
			<path
				fill="none"
				stroke="#9cc9c6"
				strokeWidth="3"
				opacity=".56"
				d="M0 217h89m52 12h92m-28 40h108m40 -58h90m32 45h100m-73 28h138M0 316h238m54 -14h109m21 37h132M52 280h83"
			/>
			<path
				fill="#ffe1a1"
				opacity={dawn ? ".42" : ".93"}
				d="M89 206h146l-88 10 49 5 -77 8 105 12 -87 5 46 9 -110 7 55 -14 -76 -9 102 -16zM34 291l189 -14 -123 15zM0 351l256 -32 -101 27z"
			/>
			{shot === 0 && (
				<g>
					<path fill="#c38869" d="M197 204h61l216 156H45z" />
					<path
						fill="#765265"
						d="M191 212h78v3H189zM179 224h107v4H175zM160 241h149v5H155zM133 266h210v7H126zM96 302h294v10H86zM57 346h403v14H45z"
					/>
					<path
						fill={ink}
						d="M186 179h13v48h-13zM254 179h13v48h-13zM130 181h21v91h-21zM315 181h21v91h-21zM27 173h38v187H27zM424 173h38v187h-38z"
					/>
					<path
						stroke="#f6b791"
						strokeWidth="6"
						d="M186 179h13m55 0h13m-137 2h21m164 0h21M27 173h38m359 0h38"
					/>
					<path
						fill="none"
						stroke={ink}
						strokeWidth="5"
						d="M45 196q55 128 95 -2q30 61 51 -4m69 0q27 61 65 4q25 125 118 2"
					/>
				</g>
			)}
			{shot === 1 && (
				<g>
					<path fill="#ffecb2" opacity=".4" d="M468 102L0 35v81z" />
					<path
						fill={ink}
						d="M371 211l52 -20 49 -6 58 11 59 15zM446 115h42v-7h-42zm2 -25 19 -15 19 15z"
					/>
					<path fill={paper} d="M444 192l10 -77h27l10 77z" />
					<path fill={coral} d="M447 167l3 -27h34l4 27z" />
					<path fill={ink} d="M461 176h12v16h-12zM464 122h6v9h-6z" />
					<path fill="#ffdf76" d="M454 90h27v18h-27z" />
				</g>
			)}
			{shot === 2 && (
				<g>
					<path
						fill="none"
						stroke={ink}
						strokeWidth="3"
						d="M250 204l94 -86 114 90M344 105v88m82 5v-66m-23 36h43"
					/>
					<path fill={coral} d="M344 105l-42 9 42 9z" />
					<path
						fill={paper}
						d="M240 204h259l-40 44H270zM325 202v-46h79l12 46z"
					/>
					<path
						fill={ink}
						d="M333 164h21v22h-21zm28 0h17v22h-17zm24 0h13l7 22h-20zM236 198h264v9H236zM316 150h93v8h-93zM260 231h214l-13 19H268z"
					/>
					<path fill={coral} d="M244 207h252l-20 24H260z" />
					<path
						fill="none"
						stroke={ink}
						strokeWidth="8"
						d="M301 209a10 10 0 1 0 .1 0M422 209a10 10 0 1 0 .1 0"
					/>
					<path fill={paper} d="M180 248h345l-67 11 -37 -4 -82 11 38 -12z" />
				</g>
			)}
			{shot === 3 && (
				<g>
					<path fill="#b98162" d="M0 245l640 -65v180H0z" />
					<path
						fill="#8e584a"
						d="M0 315l640 -93v8L0 326zm155 45 485 -95v11L232 360z"
					/>
					<ellipse fill={ink} cx="341" cy="277" rx="135" ry="41" />
					<path fill="#384960" d="M261 164h160v117q-80 29 -160 0z" />
					<ellipse fill={ink} cx="341" cy="166" rx="105" ry="39" />
					<ellipse fill="#617686" cx="341" cy="150" rx="100" ry="33" />
					<path fill="none" stroke="#f5c675" strokeWidth="25" d={mooringLine} />
					<path
						fill="none"
						stroke="#be733f"
						strokeWidth="23"
						strokeDasharray="3 10"
						d={mooringLine}
					/>
				</g>
			)}
		</>
	);
}

function Portrait({
	person,
	wave,
}: {
	person: "host" | "guest" | "auctioneer";
	wave: boolean;
}) {
	const host = person === "host";
	const cap = person === "auctioneer";
	const skin = host ? "#f6bc86" : cap ? "#cc8053" : "#b86849";
	const jacket = host ? "#448985" : cap ? "#45688a" : "#df9043";
	return (
		<>
			{!host && !cap && <circle cx="-43" cy="43" r="42" fill={ink} />}
			<path fill={ink} d="M-59 106C-106 -36 63 -22 63 62l-20 48z" />
			<path
				fill={skin}
				d="M-43 92q-26 -27 -26 2q3 20 25 23l19 20 -5 37 64 3 -8 -28q34 1 31 -39l14 -5 -18 -42 -5 -33L-38 56z"
			/>
			<path
				fill={ink}
				d="M-44 88Q-71 47 -35 22Q10 -12 59 30L61 50Q18 30 -19 66L-27 91zM23 74q14 -12 23 -2z"
			/>
			{cap && <path fill="#f6ac46" d="M-63 50Q-53 -35 54 17l8 20h32l-4 11z" />}
			<circle cx="35" cy="84" r="4" fill={ink} />
			<path fill="none" stroke={ink} strokeWidth="3" d="M21 118q13 10 25 1" />
			{!host && !cap && (
				<g fill="none" stroke={ink} strokeWidth="4">
					<circle cx="35" cy="86" r="20" />
					<path d="M15 84l-55 -4" />
				</g>
			)}
			<path
				fill={jacket}
				d="M-27 144q25 28 57 9l42 21q28 20 36 147h-223q-1 -138 46 -158z"
			/>
			<path fill={paper} d="M-33 144q37 26 62 8l-10 110z" />
			<path
				fill={ink}
				opacity=".6"
				d="M-30 145l47 118 -61 -58 14 -11 -29 -8zM33 149l-14 114 37 -57 -9 -10 16 -13zM-76 222l25 98h-39z"
			/>
			{wave && (
				<g>
					<path
						fill={jacket}
						d="M58 218l58 5 6 -67 56 3q5 102 -36 124l-76 -2z"
					/>
					<path
						fill={skin}
						d="M128 167l-7 -28 -22 -36q2 -13 12 -4l12 13 -1 -57q7 -11 12 0l4 35 3 -51q6 -9 11 1l1 49 7 -39q8 -6 10 6l-4 41 12 -24q8 -5 9 4l-12 59 -7 31z"
					/>
				</g>
			)}
		</>
	);
}

function Market({ shot }: { shot: number }) {
	return (
		<>
			<path fill="#eeb576" d="M0 0h640v360H0z" />
			<path
				fill="#456174"
				d="M0 40h640v90H0zM35 124h34v151H35zm510 0h31v151h-31zM0 202h640v32H0z"
			/>
			{Array.from({ length: 10 }, (_, i) => (
				<path
					key={String(i * 64)}
					transform={`translate(${i * 64})`}
					fill={i % 2 ? paper : coral}
					d="M0 0h64v56q-30 37 -64 0z"
				/>
			))}
			<path fill="#a36b55" d="M0 246h640v114H0z" />
			<path fill="#724745" d="M0 296h640v64H0z" />
			{shot === 5 && (
				<g transform="translate(413 40) scale(-1 1)">
					<Portrait person="auctioneer" wave />
				</g>
			)}
			<g
				transform={
					shot === 4 ? "translate(105 125)" : "translate(-5 231) scale(.76)"
				}
			>
				<path fill={ink} d="M0 51q171 -66 351 0l-26 103H27z" />
				{[0, 1, 2].map((i) => (
					<g
						key={i}
						transform={`translate(${20 + i * 88} ${74 - i * 11}) rotate(-24)`}
					>
						<path
							fill="#bfe2cf"
							d="M0 0q48 -58 131 -5l28 -20v50l-28 -20Q46 55 0 0"
						/>
						<path fill="#397e88" d="M0 0q48 -58 132 -4l-18 3z" />
						<circle cx="27" cy="-2" r="6" fill={ink} />
					</g>
				))}
				<path fill="#ce8a45" d="M0 51q171 44 351 0l-26 103q-147 30 -298 0z" />
				<path
					fill="none"
					stroke="#805033"
					strokeWidth="8"
					d="M0 54q171 42 351 0M12 91q165 38 327 0M21 124q156 34 309 0"
				/>
				<path
					fill="none"
					stroke="#ffcc82"
					strokeWidth="10"
					d="M44 66l14 91m47 -84 8 91m62 -85v90m65 -96 -6 91m73 -101 -15 94"
				/>
			</g>
		</>
	);
}

function Studio({ shot }: { shot: number }) {
	const host = shot === 0 || shot === 4;
	const lamp = host ? 510 : 105;
	return (
		<>
			<path fill="#31546a" d="M0 0h640v360H0z" />
			<path fill="#263f57" d="M0 0h192v360H0zM326 0h314v360H326z" />
			<path
				stroke="#476b75"
				strokeWidth="360"
				strokeDasharray="4 14"
				d="M0 180h640"
			/>
			<path fill="#34506a" d="M0 0h245L485 360H0z" opacity=".46" />
			<g transform={`translate(${lamp} 94)`}>
				<path stroke={ink} strokeWidth="8" d="M0 0v229" />
				<circle r="77" fill="#e9905e" opacity=".18" />
				<circle r="39" fill={paper} />
				<path fill="#e6ac5f" d="M-49 -38h98l18 54h-134z" />
			</g>
			{shot === 3 ? (
				<g>
					<path
						fill={ink}
						stroke="#76919c"
						strokeWidth="4"
						d="M90 42h480v262H90z"
					/>
					<path
						fill="#6786a1"
						d="M100 54h118v112H100zm347 0h112v112H447zM109 180h153v20H109zm261 0h176v20H370z"
					/>
					<path
						fill="#22364e"
						d="M235 54h197v112H235zM278 325h107v12H278zM300 304h61v24h-61z"
					/>
					<g transform="translate(325 63) scale(-.32 .32)">
						<Portrait person="guest" wave={false} />
					</g>
					<path
						fill={coral}
						d="M268 180h96v20h-96zM168 207h135v18H168zM429 207h117v18H429z"
					/>
					<path
						fill="#4caa97"
						d="M109 234h210v24H109zm218 0h218v24H327zM307 207h113v18H307z"
					/>
					<path stroke={paper} strokeWidth="3" d="M350 170v120" />
				</g>
			) : (
				<>
					<g
						transform={
							[
								"translate(201 54)",
								"translate(446 62) scale(-1 1) rotate(6 0 170)",
								"translate(307 32) scale(-1.27 1.27)",
								"",
								"translate(260 43) scale(1.12)",
								"translate(406 39) scale(-1.05 1.05)",
							][shot]
						}
					>
						<Portrait person={host ? "host" : "guest"} wave={shot === 5} />
					</g>
					<path fill="#ab6c54" d="M0 324h640v36H0z" />
					<g transform={host ? "translate(392 262)" : "translate(174 262)"}>
						<path
							fill="none"
							stroke={paper}
							strokeWidth="9"
							d="M12 15q43 8 3 36"
						/>
						<path fill={paper} d="M-28 4h56l-6 60h-44z" />
						<ellipse rx="28" ry="6" cy="4" fill="#744338" />
					</g>
				</>
			)}
		</>
	);
}

export function IllustratedScene({
	sample,
	shot,
}: {
	sample: "harbor" | "studio";
	shot: number;
}) {
	return (
		<svg aria-hidden="true" width="100%" viewBox="0 0 640 360">
			{sample === "studio" ? (
				<Studio shot={shot} />
			) : shot >= 4 ? (
				<Market shot={shot} />
			) : (
				<Harbor shot={shot} />
			)}
		</svg>
	);
}
