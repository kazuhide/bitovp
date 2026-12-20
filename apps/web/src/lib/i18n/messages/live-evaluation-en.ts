export const liveEvaluation = {
	general: "General streaming",
	operations: "Contribution and operations",
	platforms: "External origins and experiments",
	chooseStorage:
		"Choose an S3, S3-compatible, Google Cloud Storage or Azure Blob credential and specify the bucket or container.",
	region:
		"For feeds from Japan, consider AWS_AP_NORTHEAST_1 (Tokyo) if available.",
	followOutput: "Follow the output folder",
	noAudio: "Video only",
	path: "Output folder · {path}",
	reuse:
		"A channel already used this folder. Generate a new folder before creating another channel.",
	overwrite:
		"Reusing this folder and channel name can overwrite existing files.",
	outside:
		"Recording outside the output folder changes paths on repeat broadcasts. First recording · {first}. Example for the second broadcast · {next}.",
	confirm: "I have checked the recording paths.",
	billing:
		"Creating a channel starts provisioning. Charges may apply before you send video. Stop the channel after testing, even if you stop the source or close the browser.",
	requested: "Requested region and encoder",
	processing: "Encoding option",
	inputs: "{kind} · {count} input(s)",
	fixed: "Fixed RTMPS",
	dynamic: "Dynamic RTMP",
	generated: "Update the sender with the new key for each broadcast.",
	assigned: "Reuse the sender setting after checking the assignment.",
	reserved: "Reserved key",
	shutdown: "Automatic shutdown",
	first: "First connection within {minutes} min",
	idle: "No input for {seconds} s",
	limit: "Runtime limit · {minutes} min",
	unlimited: "No runtime limit",
	paths: "Output paths",
	recording: "Recording",
	relay:
		"Dedicated ingest endpoint · the same root is used on every broadcast.",
	isolated: "Repeat broadcasts use separate run folders.",
	demo: "The demo simulates storage browsing for S3 and Generic S3. It does not send video or contact the encoder.",
} as const;

export const liveEvaluationSetup = {
	"ott-1080p-abr": "1080p · Four-rendition ABR",
	"ott-1080p-abrHelp":
		"Send a 30 fps source via fixed RTMPS and check adaptive playback in HLS and DASH.",
	"ott-1080p60-sports": "Sports · 1080p60",
	"ott-1080p60-sportsHelp":
		"Use a 60 fps source and check that your account can run Custom Live.",
	"low-latency-fmp4": "Short segments · 2 s",
	"low-latency-fmp4Help":
		"Measure HLS and DASH latency with two-second segments. Player buffering also affects the delay.",
	"srt-redundant": "SRT · Primary and backup",
	"srt-redundantHelp":
		"Send two SRT feeds separately to ports 2088 and 2089. Disconnect the primary to test failover.",
	"redundant-rtmps-dvr": "Redundant RTMPS · 10 min DVR",
	"redundant-rtmps-dvrHelp":
		"Send two feeds with different keys. After ten minutes, rewind to check the DVR window.",
	"scte35-ad-dvr": "SCTE-35 ad markers",
	"scte35-ad-dvrHelp":
		"Insert a cue manually and check the ad break in HLS. Test SCTE-35 signals from the source separately.",
	"live-archive-mp4": "Live stream and MP4 recording",
	"live-archive-mp4Help":
		"Record one video and audio pair alongside the live stream. Play the MP4 file after stopping.",
	"cmaf-abr-30fps": "For MediaPackage v2 (CMAF, 30 fps)",
	"cmaf-abr-30fpsHelp":
		"Use fixed RTMPS and a Live Media Ingest relay. Send three video tracks and one audio track as 1.6 s CMAF segments.",
} as const;

export const liveEvaluationGallery = {
	"ott-1080p-abr": {
		title: liveEvaluationSetup["ott-1080p-abr"],
		description: liveEvaluationSetup["ott-1080p-abrHelp"],
	},
	"ott-1080p60-sports": {
		title: liveEvaluationSetup["ott-1080p60-sports"],
		description: liveEvaluationSetup["ott-1080p60-sportsHelp"],
	},
	"low-latency-fmp4": {
		title: liveEvaluationSetup["low-latency-fmp4"],
		description: liveEvaluationSetup["low-latency-fmp4Help"],
	},
	"srt-redundant": {
		title: liveEvaluationSetup["srt-redundant"],
		description: liveEvaluationSetup["srt-redundantHelp"],
	},
	"redundant-rtmps-dvr": {
		title: liveEvaluationSetup["redundant-rtmps-dvr"],
		description: liveEvaluationSetup["redundant-rtmps-dvrHelp"],
	},
	"scte35-ad-dvr": {
		title: liveEvaluationSetup["scte35-ad-dvr"],
		description: liveEvaluationSetup["scte35-ad-dvrHelp"],
	},
	"live-archive-mp4": {
		title: liveEvaluationSetup["live-archive-mp4"],
		description: liveEvaluationSetup["live-archive-mp4Help"],
	},
	"cmaf-abr-30fps": {
		title: liveEvaluationSetup["cmaf-abr-30fps"],
		description: liveEvaluationSetup["cmaf-abr-30fpsHelp"],
	},

	"mediapackage-v1": {
		title: "MediaPackage v1 relay",
		description:
			"Send single-rendition HLS with H.264 and AAC in TS segments to a private S3-compatible folder for a v1 relay.",
	},
	msl5: {
		title: "Akamai MSL5 · CMAF",
		description:
			"Publish a 720p feed to an existing MSL5 stream. Match the stream format to the destination.",
	},
	moq: {
		title: "MoQ · 200 ms segments",
		description:
			"Try Media over QUIC with a compatible relay and player. Check the draft version before starting.",
	},
} as const;
