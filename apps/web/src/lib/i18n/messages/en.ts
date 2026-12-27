import {
	liveEvaluation,
	liveEvaluationGallery,
	liveEvaluationSetup,
} from "./live-evaluation-en";
import { liveKeys } from "./live-keys-en";
import { liveSend } from "./live-send-en";
import { wizardGuide } from "./wizard-guide-en";

/**
 * The English catalogue — the source of truth for BOTH locales' shape.
 *
 * `as const` is here for `MessageKey`, which needs the literal key names to build
 * dotted paths. It is NOT what makes `ja.ts` safe, and the first version of this
 * comment claimed it was: with literal LEAF types, `ja satisfies Messages` demands
 * every Japanese string equal its English original, so the check that was supposed
 * to force translation forbade it — 40 typecheck errors, each one a correct
 * translation. `Messages` therefore widens the leaves to `string` (see `Widen`)
 * and keeps the key structure, so a missing key still fails and a translated value
 * passes.
 *
 * The point of failing at typecheck rather than falling back to English at runtime:
 * an untranslated string that renders fine is one nobody notices, which is how
 * "i18n support" ships as a permanently half-English UI.
 *
 * Interpolation is `{name}`. There is no plural machinery: every count-bearing
 * string here reads naturally with a numeral in both languages (Japanese has no
 * grammatical plural), and inventing an ICU dependency for a case that does not
 * arise would be cost without a payer. If a genuine plural appears, add the
 * plural forms as separate keys and pick between them at the call site — the
 * types will force both locales to define them.
 */
// Share the provisioning and billing clause so every lifecycle hint stays consistent.
// No trailing punctuation: each call site continues the sentence its own way.
const PROVISIONS_AT_CREATE =
	"The channel begins starting up as soon as it is created, and charges may accrue before the planned feed time, depending on your Live Encoding pricing plan";

export const en = {
	liveEvaluation,
	liveSend,
	liveKeys,
	wizardGuide,
	wizardPois: {
		denied: "You do not have permission to view POIS credentials.",
		empty: "No POIS credentials are available.",
		failed: "Could not load POIS credentials. Retry the credential lookup.",
		loading: "Loading POIS credentials…",
		none: "Use no credentials",
		saved: "Saved credentials",
		unavailable:
			"The saved POIS credential is unavailable. Choose another one or clear the selection.",
	},
	localGpu: {
		timelineHelp:
			"Select a source to set a range or replace a clip. You can prepare the input on the CPU without generating an MP4 preview.",
		slateWait:
			"Compatibility will be checked when the live input connects. Only matching clips can be registered without a local GPU.",
		disabled:
			"This action requires a local GPU. This environment is configured for CPU only.",
		connectInput:
			"Connect an external encoder to the ingest URL. Output and slate insertion require a connected input.",
		auto: "This saved setting uses automatic GPU selection. Choose local CPU or an available cloud profile before submitting.",
		slate:
			"Automatic conversion needs a local GPU. Choose a matching MPEG-TS clip or a still image.",
		preview:
			"MP4 preview requires a local GPU. You can still edit the timeline and prepare the input.",
		still:
			"Placing an image on V1 requires a local GPU. You can still use the image as a logo.",
		preparation:
			"V1 and A1 are saved to output storage using CPU encoding at the main video’s resolution and frame rate. Video uses AV1 CRF 24, 8-bit BT.709 SDR. Audio uses AAC at 320 kbps. Maximum 1 hour and 4 GiB. Prepare again after editing.",
	},
	encodingNative: {
		title: "Bitmovin Encoding resources",
		caption: "Browse resources in a Bitmovin Encoding account.",
		resource: "Resource",
		templates: "Templates",
		watchFolders: "Watch folders",
		inputs: "Inputs",
		videoCodecs: "Video codecs",
		audioCodecs: "Audio codecs",
		subtitleCodecs: "Subtitle codecs",
		filters: "Filters",
		codecs: "Codec configurations",
		codecConfigurations: "Codec configurations",
		codecConfigurationHelp:
			"Save configurations for codecs that need to be managed separately from the job wizard.",
		operations: "Manage encoding resources",
		resourceOperations: "Manage this resource type",
		createResource: "Create resource",
		reviewDeletion: "Review deletion",
		errorCode: "Error code",
		diagnostics: "Storage diagnostics",
		encoding: "Start an encoding",
		openVodWizard: "Create VOD job",
		metadata: "Check metadata",
		metadataFields: "Custom metadata fields",
		typeCheck: "Check type",
		configType: "Type",
		bitrate: "Bitrate",
		resolution: "Resolution",
		frameRate: "Frame rate",
		accessUnitDelimiter: "Access unit delimiter (AUD)",
		bPyramid: "B-frame pyramid",
		on: "On",
		off: "Off",
		sampleRate: "Sample rate",
		protocol: "Storage or protocol",
		region: "Cloud region",
		templateType: "Template type",
		allTypes: "All types",
		details: "Details",
		statusLabel: "Status",
		status: { STOPPED: "Stopped", STARTED: "Started", ERROR: "Error" },
		created: "Created",
		modified: "Updated",
		inputId: "Input ID",
		outputs: "Outputs",
		outputCount: "Output count",
		empty: "No resources on this page.",
		loadFailed: "Could not load resources from Bitmovin.",
		detailFailed: "Could not load resource details.",
		pagination: "Resource pages",
		range: "{start}–{end} of {total}",
	},
	encodingStatistics: {
		title: "Bitmovin Encoding statistics",
		account: "Bitmovin account",
		selectAccount: "Select an account",
		view: "Statistics",
		limitDates: "Use a date range",
		from: "From (UTC)",
		to: "To (UTC)",
		endBoundary: "End boundary (UTC)",
		date: "Date (UTC)",
		label: "Label",
		load: "Load statistics",
		accountsFailed: "Could not load Bitmovin accounts.",
		failed: "Could not load statistics for this selection.",
		empty: "No statistics for this selection.",
		returned:
			"Bitmovin returned {count} of {total} entries for this date range.",
		totals: "Account totals",
		daily: "Daily usage",
		live: "Live encoding",
		vod: "VOD encoding",
		labels: "Usage by label",
		dailyLabels: "Daily usage by label",
		cdn: "CDN usage",
		liveOptions: "Live options usage",
		encodedBytes: "Bytes encoded",
		encodedSeconds: "Encoding time (s)",
		egressBytes: "Egress (bytes)",
		billableMinutes: "Billable minutes",
		transmuxingMinutes: "Billable transmuxing minutes",
		featureMinutes: "Billable feature minutes",
		queueSeconds: "Time queued (s)",
		realtimeFactor: "Real-time factor",
		cdnStorage: "Storage (GB/month)",
		cdnTransfer: "Transfer (GB)",
		encodingId: "Live encoding ID",
		optionType: "Option type",
		unitsUsed: "Units used",
	},
	streamConditions: {
		title: "Input conditions",
		enabled: "Input conditions set",
		add: "Add condition",
		remove: "Remove rule",
		rule: "Rule",
		attribute: "Input attribute",
		comparison: "Comparison",
		value: "Value",
		group: "Match",
		all: "All conditions (AND)",
		any: "Any condition (OR)",
		and: "Require another condition (AND)",
		or: "Allow an alternative (OR)",
		yes: "Yes",
		no: "No",
		attributes: {
			INPUTSTREAM: "Selected input stream exists",
			STREAMCOUNT: "Stream count",
			VIDEOSTREAMCOUNT: "Video track count",
			AUDIOSTREAMCOUNT: "Audio track count",
			DURATION: "Duration (seconds)",
			WIDTH: "Width (pixels)",
			HEIGHT: "Height (pixels)",
			BITRATE: "Bitrate (bps)",
			FPS: "Frame rate (fps)",
			ASPECTRATIO: "Aspect ratio",
			ROTATION: "Rotation (degrees)",
			SAMPLERATE: "Sample rate (Hz)",
			LANGUAGE: "Language",
			CHANNELFORMAT: "Channel count",
			CHANNELLAYOUT: "Channel layout",
			HEARINGIMPAIRED: "Hearing-impaired flag",
			STREAMID: "Stream ID / packet identifier",
		},
	},
	liveDvb: {
		versionError: "DVB TTML to IMSC requires Live encoder 2.295.0 or newer.",
		versionWarning:
			"Select encoder 2.295.0 or later to confirm DVB TTML compatibility.",
		keyConflict: "Choose a unique subtitle track key.",
		positionConflict: "This input position is already used by another track.",
		cmafInput: "CMAF subtitles require DVB TTML input.",
		destination:
			"Choose file storage that all selected manifests can access for subtitles.",
		labelConflict:
			"Use a unique name for each subtitle track in the HLS group.",
		ttmlManifest:
			"Choose an unencrypted DASH manifest for segmented TTML, or unencrypted HLS or DASH for fMP4 or CMAF IMSC.",
		webVttManifest:
			"Choose unencrypted DASH for fMP4 WebVTT, or unencrypted HLS or DASH for segmented WebVTT.",
		burnIn: "DVB subtitle burn-in",
		burnInPositionHint:
			"Enter the absolute track position in the Zixi MPEG-TS input.",
		burnInEligibility:
			"Choose Zixi input and H.264 to use DVB subtitle burn-in.",
		title: "DVB subtitles",
		add: "Add DVB subtitle track",
		help: "Set the zero-based subtitle track position in the MPEG transport stream.",
		inputFormat: "Subtitle input",
		bitmap: "DVB bitmap → WebVTT (OCR)",
		ttml: "DVB TTML → IMSC",
		ttmlHint: "Requires encoder 2.295.0 or newer. Input styling is removed.",
		imscPackaging: "IMSC delivery",
		imscFmp4: "IMSC in fMP4 (HLS/DASH)",
		imscCmaf: "IMSC in CMAF (HLS/DASH)",
		ttmlText: "Segmented TTML (DASH only)",
		position: "Input stream position",
		language: "Language tag",
		label: "Subtitle name",
		packaging: "WebVTT delivery",
		chunked: "WebVTT segments (HLS/DASH)",
		fmp4: "WebVTT in fMP4 (DASH)",
		remove: "Remove subtitle track",
		transport:
			"Use an SRT, Zixi or HLS transport-stream input for DVB subtitles.",
	},
	providerResources: {
		relatedResources: "Related resources",
		chooseType: "Select a resource type",
		allDrm: "All DRM systems",
		allId3: "All ID3 tags",
		drmPrefix:
			"The provider returned the first {count} entries. Choose a DRM system to browse its pages.",
		childChanged: "The selected child could not be verified. Reload the list.",
		linked: "Linked resource in the provider list",
		metadata: "Ownership metadata",
		remove: "Remove from provider",
		confirm:
			"This permanently removes the provider resource. A VOD retry may require a new job. Enter {id} to confirm.",
		verify: "Check removal",
		unconfirmed: "Removal is unconfirmed.",
		present: "The provider still reports this resource.",
		removed: "The resource has been removed or confirmed absent.",
		removeBlocked:
			"Removal is blocked. Refresh the execution and check its status and references.",
		removeFailed:
			"The removal could not be confirmed. Check the recorded outcome.",

		title: "Inspect provider resources",
		resource: "Resource",
		choose: "Select a recorded resource",
		detail: "Resource details",
		information: "Output information",
		informationUnavailable: "Output information is unavailable.",
		fileSizeBytes: "Size (bytes)",
		containerBitrateBps: "Container bitrate (bps)",
		durationSeconds: "Duration (seconds)",
		siblings: "Resources under the same parent",
		loading: "Loading resources…",
		missing: "This resource is unavailable.",
		changed: "The resource or its original account could not be verified.",
		failed: "Could not read the provider resource.",
		empty: "No supported resources were recorded for this execution.",
		emptyPage: "No resources on this page.",
		range: "{from}–{to} of {total}",
		previous: "Previous page",
		next: "Next page",
	},
	outputCompare: {
		title: "Compare outputs",
		pickTwo:
			"Select two or three finished jobs from the VOD list to compare their outputs.",
		loading: "Loading outputs",
		unavailable:
			"This output is unavailable. Open the job to check its status and playback links.",
		missing: "Unavailable output",
		loadFailed: "Could not load this job.",
		output: "Output",
		quality: "Video quality",
		auto: "Auto (adaptive)",
		fixed: "{height}p · fixed",
		audio: "Audio",
		left: "Left",
		center: "Center",
		right: "Right",
		muted: "Muted",
		play: "Play both",
		pause: "Pause both",
		playAll: "Play together",
		pauseAll: "Pause together",
		seek: "Playback position (seconds)",
		waiting: "Waiting for both outputs",
		waitingAll: "Waiting for all outputs",
		ready: "Ready",
		playing: "Playing together",
		failed:
			"Playback stopped. Retry the failed output before playing together.",
		format: "Output settings: {format}",
		formatUnknown: "Format not specified",
		displayNotice:
			"HDR / Dolby Vision output settings do not verify the display mode. Playback depends on this browser and display.",
		syncNotice:
			"Playback time is synchronized. Use outputs with the same content timeline.",
	},
	vodTimeline: {
		singleTs: "TS (single file)",
		singleMov: "MOV (single file)",
		singleWebm: "WebM (single file)",
		edit: "Edit on timeline",
		ordinary: "Use ordinary inputs",
		title: "Input sequence",
		sourceSettings: "Source settings",
		invalid: "Add valid clips to the input timeline.",
		notReady:
			"Input media is being prepared. Open Inputs to resolve unavailable sources.",
		help: "Edit video and audio together or independently, and replace selected intervals with another source. Preview runs on the CPU and does not create an encoding job.",
		graphUnsupported:
			"Timeline editing is available for a single encoding. Keep advanced multi-encoding plans in the source editor.",
	},
	clipDiagnostics: {
		gpuUnavailable: "No GPU available",
		modelUsable: "Available",
		modelRegistered: "Registered only",
		noModels: "No models registered",
		modelForNewJobs: "Model for new clip jobs",
		modelDefault: "Server default",
		modelSave: "Save model",
		modelSaveFailed:
			"Could not save the model. Refresh the inventory and try again.",
		modelRefreshToSelect: "Refresh GPU inventory to choose a model.",
		unavailable:
			"Clip creation is unavailable because a usable GPU-backed local model has not been verified.",
		title: "Clip editing",
		caption: "Check the local model and editing service.",
		diagnose: "Refresh",
		checking: "Refreshing…",
		inventory: "GPU and inference models",
		models: "Inference models",
		inventoryObservedAt: "Inventory checked {time}",
		configuration: "Configuration",
		worker: "Editing service",
		gateway: "Local model",
		native: "Native editing dependencies",
		nativeRecovery:
			"Check the missing executables, models, fonts and writable paths as the editing service user. Existing projects can still be edited.",
		nativeComponents: {
			MEDIA_TOOLS: "Media processing tools",
			ASR_RUNTIME: "Speech recognition runtime",
			ASR_MODEL: "Speech model",
			VAD_MODEL: "Speech detection model",
			CAPTION_ALIGNMENT: "Caption timing runtime",
			CAPTION_FONT: "Caption font",
			SCRATCH: "Temporary storage",
			VOD_PREVIEW_STORAGE: "Input preview storage",
		},
		nativeStates: {
			READY: "Available",
			MISSING: "Not installed",
			ACCESS_DENIED: "Access denied",
			MISMATCH: "File or version mismatch",
			FAILED: "Could not verify",
		},
		details: "Diagnosis details and recovery",
		scope:
			"Checks configuration, service initialization, model identity, GPU capability, native dependencies and writable paths. It does not load a model or run inference.",
		counts: "Ready: {ready}; initialization failed: {failed}",
		checkedAt: "Checked: {time}",
		stale: "Diagnosis expired",
		failed: "Could not complete the diagnosis. Try again.",
		workerRecovery:
			"Check the editing service log and deployment settings, then restart the service. Status expires after 45 seconds without a heartbeat.",
		gatewayRecovery:
			"Check the dedicated runtime, installed model and gateway version. For quarantine, follow the operator procedure to confirm runtime termination before clearing it.",
		configurationRecovery:
			"Configure the local gateway, token, trusted CA and GPU profile on the server, then restart web and service.",
		metadataOnly:
			"Model and GPU capability metadata are verified. Actual model placement and inference success require a real job.",
		states: {
			DISABLED: "Off",
			INVALID: "Configuration incomplete",
			CONFIGURED: "Configured",
			NOT_CHECKED: "Not checked",
			MISSING: "No recent service status",
			READY: "Ready",
			NATIVE_UNAVAILABLE: "Some dependencies are unavailable",
			MIXED: "Some services are unavailable",
			INITIALIZATION_FAILED: "Initialization failed",
			REGISTRY_UNAVAILABLE: "Service status unavailable",
			REGISTRY_LIMIT: "Service status exceeds the diagnostic limit",
			GATEWAY_STOPPING: "Gateway stopping",
			RUNTIME_QUARANTINED: "Runtime quarantined",
			RUNTIME_UNAVAILABLE: "Runtime unavailable",
			RUNTIME_VERSION_MISMATCH: "Runtime version mismatch",
			MODEL_MISMATCH: "Required model missing or different",
			MODEL_NOT_INSTALLED: "Selected translation model is not installed",
			GPU_UNVERIFIED: "A usable GPU could not be verified",
			CONNECTION_FAILED: "Gateway unreachable",
			AUTH_FAILED: "Authentication failed",
			TLS_FAILED: "Certificate could not be verified",
			INVALID_RESPONSE: "Unexpected diagnostic response",
			GATEWAY_VERSION_MISMATCH: "Gateway version mismatch",
			WORKER_UNAVAILABLE: "Service unavailable for the model check",
			DIAGNOSTIC_TIMEOUT: "Service diagnosis timed out",
		},
	},
	editing: {
		autoPortrait: {
			noWindow:
				"No whole-shot sequence fits this length. Increase the length or choose ranges in the editor.",
			selectionLimit:
				"This analysis exceeds the automatic selection limit. Choose ranges in the editor.",
			provenanceLocked:
				"The original generation record cannot be changed. Refresh before editing ranges or framing.",
			fixtureMetadata:
				"This output uses manually authored test metadata. It does not demonstrate real AISA analysis accuracy.",
			earlierRevision:
				"This output belongs to an earlier edit. Generate the MP4 again to include the current edit.",
			title: "Generate portrait video",
			help: "Choose a video, its AISA metadata, and a desired length to generate a portrait MP4.",
			media: "Source video",
			analysis: "AISA metadata",
			analysisHelp:
				"Choose an analysis linked to this content. Its match to the video is checked when generation starts.",
			duration: "Desired length (seconds)",
			durationHelp:
				"Use 1–180 seconds in whole 30 fps frames. The result stays within this length at shot boundaries.",
			durationInvalid: "Enter 1–180 seconds in whole 30 fps frames.",
			presetSeconds: "{seconds} s",
			generate: "Generate portrait video",
			generating: "Starting generation…",
			noReadyMedia:
				"No ready video is available. Prepare editing material first.",
			noAnalyses:
				"No AISA analysis is linked to this content. Add an analysis before generating.",
			limitations:
				"Generation uses fixed framing for each shot, with fit as a fallback. Captions and continuous tracking are not included.",
			resultTitle: "Portrait video result",
			resultHelp:
				"Play and download the finished video. Open the editor to adjust its ranges and framing.",
			waiting: "Waiting for an export.",
			manualResult: "This project has no recorded automatic-generation length.",
			retry: "Retry MP4 generation",
			download: "Download MP4",
			edit: "Edit video",
			requestedDuration: "Requested {seconds} s",
			actualDuration: "Output {seconds} s",
			unknownRetry:
				"The request result could not be confirmed. Retry with the same input to check the same request.",
			missingArtifact:
				"The export completed, but the video is unavailable. Refresh to try again.",
			videoError:
				"The video could not be played. Download it or refresh to try again.",
		},
		generatedInspect: "View generated preview",
		rangeToEdit: "Range to edit",
		liveTitle: "Live edit preview",
		liveHelp:
			"Inspect your current edit. Space plays or pauses; arrow keys step one frame; Home and End move to the first or last frame.",
		livePlay: "Play edit",
		livePause: "Pause edit",
		livePreviousFrame: "Previous frame",
		liveNextFrame: "Next frame",
		liveStart: "Go to first frame",
		liveEnd: "Go to last frame",
		liveLoop: "Loop playback",
		liveSpeed: "Playback speed",
		liveMute: "Mute preview",
		liveUnmute: "Enable preview audio",
		liveClipMuted: "This range is muted.",
		liveLoading: "Loading editing media…",
		liveBuffering: "Waiting for video…",
		liveUnavailable: "Prepare editing material to preview the edit.",
		liveError: "Playback failed. Retry the preview.",
		liveRetry: "Retry playback",
		livePosition: "{time} / {duration} · frame {frame}",
		liveBlocked: "Finish or cancel the current edit before playback.",
		sourceInspect: "Inspect source and AISA framing",
		sourceHelp:
			"The source shows the inspected frame and crop guide. The live preview shows the edited output.",
		selectedRange: "Editing range {number}",
		cursorRange: "Playhead in range {number}",
		splitAtCursor: "Split at playhead",
		removeSelected: "Remove selected range",
		moveSelectedEarlier: "Move selected range earlier",
		moveSelectedLater: "Move selected range later",
		selectionHelp:
			"Select a range to edit its edges. Split uses the playhead; move and remove use the selected range.",
		generatedPreviewStale:
			"This generated preview belongs to an earlier edit. Save a confirmed revision and generate again to update it.",
		errors: {
			nativePrerequisites:
				"{component} is unavailable. Check the diagnosis under Settings → Clip editing.",
			hlsUnsupported:
				"This HLS format cannot be prepared for editing. Choose an MP4 output or another content item.",
			hlsLimit:
				"This HLS source exceeds the preparation limits. Choose an MP4 output or a shorter content item.",
			clipUnavailable:
				"The clip editing service is unavailable. Check its connection in Settings or contact the administrator.",
			signIn: "Sign in again before retrying this operation.",
			permission:
				"You do not have permission for this operation. Contact the administrator.",
			sourceChanged:
				"The source changed. Prepare a new material version before continuing.",
			sourceLarge:
				"The source file is too large to prepare for editing. Choose a smaller file.",
			timeout:
				"Processing exceeded the time limit. Try again with a shorter range.",
			mediaNotReady: "Wait for the editing material to be ready.",
			mediaUnverified: "Prepare a verified material version before continuing.",
			sourceMissing:
				"The source file is no longer available. Choose another file.",
			sourceDenied:
				"The source cannot be read with the current storage access.",
			unsupportedMedia:
				"The video format could not be validated. Check the video settings and try again.",
			unsupportedRenderMedia:
				"The render job could not verify the video format. Check the source and export settings.",
			unsupportedPreparationMedia:
				"The video format prevented preparation. Check the supported formats and retry, or select another output.",
			sourceRead:
				"The source could not be read. Check storage access and retry.",
			outputUnsupported:
				"This storage connection cannot write output files. Choose another output folder.",
			watchedInput: "Choose an output folder outside the watched input prefix.",
			variant:
				"Create a separate project to change between landscape and portrait.",
			unconfirmed:
				"Review and confirm the suggested framing before generating a file.",
			subjectProtectionLimit:
				"This edit needs too many framing segments to preserve its current view. Reduce the number of clips or framing changes before saving.",
			requestKey:
				"This request could not be replayed. Refresh generation history before trying again.",
			mapping: "The source time mapping does not match this material version.",
		},
		title: "Clip editing",
		open: "Edit clips",
		projects: "Editing projects",
		clipDrafts: "Clip drafts",
		clips: "Clips",
		clipDraftCount: "{count} clip drafts",
		createAnotherClip: "Create another clip",
		noClipDrafts: "No clip drafts yet.",
		clipDraftsLoadFailed: "Clip drafts could not be loaded.",
		clipDraftPages: "Clip draft pages",
		draftOnly: "Draft",
		earlierExport: "Earlier version",
		watchExport: "Watch export",
		exportSettings: {
			title: "Editing settings",
			resolution: "Resolution",
			frameRate: "Frame rate",
			length: "Duration",
			captions: "Captions",
			addedAudioTracks: "Additional audio tracks",
			source: "Source {number}",
			secondsRange: "{from}–{to} s",
			muted: "Muted",
			unavailable: "Editing settings are unavailable for this export.",
			reedit: "Re-edit",
			preparing: "Opening edit…",
			reeditTitleSuffix: " (re-edit)",
			reeditUnavailable: "Re-editing requires the editing service.",
			reeditStorageUnavailable:
				"Re-editing requires browser storage for this tab.",
			originalEdit: "Open original edit",
		},
		downloadClip: "Download MP4",
		originalContent: "Original content",
		prepare: "Prepare editing material",
		prepareHelp:
			"Choose an existing output and a separate output folder. The original stays unchanged.",
		support:
			"Use unrotated SDR H.264 or 8-bit HEVC in MP4 or MOV at a constant 24, 25, 29.97 or 30 fps. Editing copies use square pixels and 30 fps. Non-square pixels are supported when the display aspect ratio can be preserved.",
		file: "Source file",
		output: "Output folder",
		chooseOutput: "Choose output folder",
		noFiles:
			"No supported file reference is available. Add an H.264 MP4 output first.",
		mediaVersions: "Editing materials",
		noMedia: "Prepare an editing material to create a project.",
		projectTitle: "Project title",
		variant: "Format",
		portrait: "Portrait 9:16",
		landscape: "Landscape 16:9",
		analysis: "Scene analysis (optional)",
		noAnalysis: "Manual editing without analysis",
		create: "Create project",
		noProjects: "No editing projects yet.",
		backContent: "Back to content",
		backProjects: "Back to editing projects",
		loading: "Loading editing data…",
		refresh: "Refresh",
		failed: "The operation failed. Try again.",
		readOnly:
			"You can browse this project. Editing and generation require Operator access.",
		source: "Source material",
		preview: "Output preview",
		previewHelp:
			"Save a confirmed revision, then generate a preview. Preview and export use the same rendering recipe.",
		noSource: "The editing material is not ready for playback.",
		saveDraft: "Save draft",
		saveRevision: "Save confirmed revision",
		saved: "Draft saved",
		unsaved: "Unsaved changes",
		reload: "Reload saved version",
		conflict:
			"This project was saved by another editor. Your changes are still here. Reload the saved version or keep a copy before retrying.",
		add: "Add range",
		range: "Range {number}",
		in: "In (seconds)",
		out: "Out (seconds)",
		applyRange: "Apply range",
		resetRange: "Reset range",
		splitAt: "Split after frame",
		split: "Split range",
		guide:
			"The crop guide shows the framing at the inspection position. The generated preview shows the complete edit.",
		undo: "Undo",
		redo: "Redo",
		rangeHelp:
			"Changing the numeric bounds resets this range to fit. Boundaries snap down to 30 fps. Apply the range before saving.",
		rangeInvalid: "Use a positive range within the source duration.",
		rangePending: "Apply or discard the changed range before saving.",
		moveUp: "Move range up",
		moveDown: "Move range down",
		remove: "Remove range",
		audio: "Audio",
		sourceAudio: "Original audio",
		mute: "Mute",
		framing: "Framing",
		segment: "Framing segment",
		fit: "Fit with padding",
		crop: "Fixed crop",
		centerX: "Horizontal center (%)",
		centerY: "Vertical center (%)",
		cropZoom: "Crop zoom",
		cropZoomHelp: "Adjust the position and size of this framing segment.",
		shotProposal: "Suggest framing for unadjusted ranges",
		coordinateConfirm:
			"I checked that the analysis uses this material’s timeline and displayed orientation.",
		proposalNotice:
			"Your manual and confirmed framing is preserved. Subject centers and available boxes suggest a fixed view for each shot, including its size. This is not continuous tracking. Review every shot against the video.",
		confirmProposals:
			"I reviewed the suggested ranges and framing against the source.",
		timeline: "Output timeline",
		timelineCursor: "Output {time} · frame {frame}",
		timelineZoom: "Timeline zoom",
		timelineTrack: "Video ranges",
		timelineSelect: "Select range {number}",
		timelineTrimIn: "Trim start of range {number}",
		timelineTrimOut: "Trim end of range {number}",
		timelineSeek: "Timeline position (frames)",
		timelineHelp:
			"Select a position to inspect the edit. Drag the selected range’s edges to trim. Arrow keys move an edge by 1 frame, Shift by 10; Home/End move to the limit. Escape cancels a drag. Timecode is minutes:seconds:frames at 30 fps. Existing framing is preserved; newly exposed source uses fit.",
		timelineTrimError:
			"This trim cannot be applied. Check the source bounds and framing segment limit.",
		duration: "{seconds} seconds · {frames} frames",
		maximum: "Up to 20 ranges and 180 seconds per edit.",
		invalidDocument:
			"Check the ranges, framing, and output length before saving.",
		framingLimit:
			"The edit can contain up to {limit} framing segments. Reduce the segments before trying again. Your draft has been kept.",
		candidates: "Scene candidates",
		query: "Find a scene",
		find: "Find candidates",
		candidateHelp:
			"Candidates reuse scene descriptions. They are suggestions to review, not guaranteed highlights.",
		emptyCandidates:
			"No candidates for this query. Choose a scene or set a range manually.",
		addCandidate: "Add candidate",
		budget:
			"This candidate exceeds the remaining output length. Set a shorter range manually.",
		analysisUnverified: "The analysis-to-material match needs review.",
		previewAction: "Generate preview",
		export: "Export MP4",
		renders: "Generation history",
		noRenders: "No generated files yet.",
		revisionNeeded: "Save a confirmed revision to generate a file.",
		cancel: "Request cancellation",
		derived: "Open derived content",
		processing: "Processing",
		states: {
			PENDING: "Waiting",
			QUEUED: "Queued",
			PREPARING: "Preparing material",
			READY: "Ready",
			RUNNING: "Processing",
			RENDERING: "Rendering",
			VALIDATING: "Checking output",
			SUCCEEDED: "Generated",
			ERROR: "Failed",
			FAILED: "Failed",
			CANCEL_REQUESTED: "Cancellation requested",
			CANCELED: "Canceled",
		},
	},
	aisaLive: {
		viewTabs: "Analysis view",
		verticalClips: "Vertical clips",
		receivedMedia: "Media received {start}s to {end}s",
		openRecording: "Open recording",
		timelineLabel: "Key moment timeline",
		timelineMomentLabel: "{time} · Importance {level} · {state}",
		timelineSelection: "Selected key moment",
		timelinePlayable: "Playable",
		timelineOutside: "Not in recording",
		timelineCatchingUp: "Recording catching up",
		timelineGap: "Recording has a gap",
		timelineExpired: "Playback expired",
		timelineWindow: "Playable {start}–{end}",
		timelineRecordingPending: "Checking recording range…",
		timelineRecordingUnknown: "Recording range unavailable",
		momentsSummary: "{count} moments",
		manifestsUnavailable:
			"Manifest links have not been resolved for this stream. When a recording is available, view it from Key moments.",
		unavailableTimeshift:
			"Timeshift reset is not implemented for this analysis-enabled configuration. Input and output monitoring remain available.",
		unavailableAutoShutdown:
			"Changing automatic shutdown is not implemented for this configuration. Use Stop channel to finish the broadcast and its analysis together.",
		unavailableRuntimeCap:
			"Changing the runtime cap is not implemented for this configuration. Use Stop channel to finish the broadcast and its analysis together.",
		unavailableCue:
			"SCTE-35 cue insertion is not implemented for this configuration. Content insertion remains available separately.",
		unavailableEsam:
			"ESAM signaling is not configured for this broadcast. Content insertion remains available separately.",
		unavailableVmaf:
			"VMAF capture is not implemented for this configuration. Heartbeat metrics and broadcast history remain available.",
		unavailableLiveToVod:
			"Live to VOD conversion is not implemented for this configuration. The recording can be viewed from Key moments.",
		compatibleClipRequired:
			"Choose an MPEG-TS clip that matches the current input. Automatic clip conversion is not implemented for this configuration.",
		scheduledStartUnavailable:
			"Scheduled start is not implemented for this configuration. After the analysis has finished, use Start a new broadcast. Stop and slate insertion can be scheduled.",
		selectedRunUnavailable: "The requested run is unavailable in this channel.",
		channelId: "Channel ID",
		viewRunResults: "View results for run #{n}",
		keyMomentDetection: "Key moment detection",
		featureDescription:
			"Automatically detect highlights in this stream and show them in the channel details.",
		featureBadge: "Key moments enabled",
		poweredBy: "Powered by AISA Live",
		analysisDetails: "Analysis details",
		featureWaiting: "Key moments will be detected once the stream starts.",
		resultDescription: "Play detected moments from the recording.",
		configureOutput: "Configure recording and analysis outputs",
		enableInLive: "Detect key moments automatically",
		managedPreset: "Preview delivery configuration",
		managedGraphHelp:
			"This integration currently uses a predefined encoding ladder, packaging, and manifests. Custom ladders and DRM are unavailable. Disable it to return to your standard settings.",
		acceptManagedGraph: "Use this Preview delivery configuration",
		managedGraphRequired:
			"Select the Preview delivery configuration before replacing your custom encoding settings.",
		unsupportedSettings:
			"Preview does not support custom ladders, advanced encoding, Nielsen, DVB subtitles, DRM, mirror, archive, or ad settings. Clear them explicitly to continue.",
		clearUnsupportedSettings: "Clear unsupported Preview settings",
		previewUnavailable:
			"Key moment detection Preview is disabled on this server. Turn off this feature to create a standard live stream.",
		supportedInputs: "Preview supports RTMP or live HLS input.",
		managedSchedule:
			"Scheduling is unavailable with this Preview. Explicitly disable the existing schedule to continue.",
		clearSchedule: "Disable schedule",
		componentVersionsHint:
			"Optional service component versions are applied when the analysis starts.",
		managedStartHint:
			"This Preview uses its own delivery configuration. Standard run-safety settings are unavailable.",
		rtmpInputHint:
			"Leave blank to create an RTMP input automatically. Enter an existing Input ID to use a reference input.",
		previewPlay: "Play this moment",
		previewPause: "Pause",
		previewReplay: "Replay this moment",
		previewLoading: "Loading moment…",
		previewUnavailableMedia: "This moment is outside the available recording.",
		previewFailed: "The recording could not be loaded.",
		previewSeek: "Position within this moment",
		previewMute: "Mute",
		previewUnmute: "Unmute",
		previewThumbnail: "Frame from this key moment",
		resultLanguage: "Description language",
		japanese: "Japanese",
		original: "Original (English)",
		translationDerived:
			"Japanese descriptions are local translations. The original Bitmovin result is preserved.",
		translationModel: "Local model: {model}",
		translationPending:
			"Translation is not available yet; the original is shown.",
		translating: "Translating with the local model…",
		translationFailed:
			"Translation could not be completed. The original is available.",
		translationUnavailable:
			"The local translation model is not configured on this server.",
		translate: "Translate missing descriptions",
		clipsUnavailable: "Vertical clips are unavailable.",
		clipsEmpty: "No vertical clips yet.",
		clipFailed: "Render failed",
		clipPreparing: "Rendering",
		clipExpired: "Playback expired",
		clipPlaybackUnavailable: "Clip playback unavailable",
		clipPrevious: "Previous",
		clipNext: "Next",
		clipDownload: "Download",
		clipRetry: "Retry playback",
		clipSource: "Open source moment",
		clipSourceAt: "Source at {time}",
		importedRun: "Imported completed stream",
		importedReadOnly:
			"This is a completed stream in the channel history. Its settings cannot be changed and it cannot be started again.",
		managedActionsHint:
			"Restart, timeshift reset, ad insertion, and other advanced controls are unavailable with this delivery configuration.",
		title: "AISA Live Preview",
		newAnalysis: "New AISA analysis",
		list: "AISA analyses",
		normalLive: "Standard Live Encoding",
		sports:
			"Key moment detection Preview supports soccer (football), tennis, and American football. Detection is not guaranteed, including for supported sports.",
		managed:
			"This Preview uses a dedicated Live Encoding and recording. Custom ladders, DRM, and ESAM settings cannot be carried over.",
		account: "Bitmovin account",
		loadingAccounts: "Loading Bitmovin accounts…",
		noAccounts: "Add a Bitmovin account before creating an analysis.",
		addAccount: "Manage Bitmovin accounts",
		name: "Analysis name",
		input: "Input",
		rtmp: "RTMP stream",
		hls: "Live HLS URL",
		reference: "Existing RTMP / SRT / HLS Input",
		streamKey: "Stream key",
		streamKeyHint: "3–20 ASCII letters. Required for RTMP inputs.",
		hlsUrl: "Live HLS URL",
		hlsHint:
			"Use an ongoing live or EVENT playlist with EXT-X-PROGRAM-DATE-TIME. An ended or VOD playlist is not supported.",
		inputId: "Encoding Input ID",
		outputId: "Encoding Output ID",
		outputHint:
			"Use an existing Output from this Bitmovin account. Recording and analysis files are written to separate paths.",
		recordingPath: "Recording path",
		analysisPath: "Analysis results path",
		advanced: "Advanced settings",
		region: "Cloud region",
		encoderVersion: "Encoder release",
		defaultHint: "Leave blank to use the service default.",
		create: "Create analysis",
		creating: "Creating…",
		createHint:
			"Creation provisions resources. Start the analysis separately from its detail page.",
		invalidForm: "Check the account, input, and output settings.",
		requestFailed: "The request could not be completed.",
		createUncertain:
			"If the outcome is uncertain, refresh the analysis list before creating another analysis.",
		loading: "Loading analysis…",
		refresh: "Refresh",
		noAnalyses: "No AISA Live analyses in this account.",
		previous: "Previous",
		next: "Next",
		analysisId: "Analysis ID",
		encodingId: "Encoding ID",
		lifecycle: "Analysis lifecycle",
		start: "Start analysis",
		stop: "Stop analysis",
		working: "Sending request…",
		versions: "Start component overrides",
		esVersion: "Encoding Resource Service version",
		aicaVersion: "AICA version",
		actionUncertain:
			"Refresh the analysis state before repeating an operation whose outcome is uncertain.",
		checkState: "Check analysis state before another operation",
		ingest: "Ingest connection",
		ingestWaiting:
			"Connection details become available when the stream starts.",
		ingestHint:
			"An available endpoint does not confirm that media is being received.",
		keyMoments: "Key moments",
		pending: "Waiting for key moments.",
		terminalNoResults: "No analysis results are available.",
		invalidResult: "The latest result could not be accepted.",
		empty:
			"No key moments in this result. This Preview supports soccer, tennis, and American football; not every event is detected.",
		final: "Final result",
		evolving: "Results may still change",
		awaitingFinal: "Waiting for the final result.",
		retained:
			"The latest update could not be accepted. The last valid result is shown.",
		pollFailed:
			"Results could not be refreshed. Any last valid result is kept below.",
		sequence: "Snapshot {sequence}",
		coverage: "Analyzed: {start}–{end} s",
		importance: "Importance {level}",
		range: "{start}–{end} s · peak {anchor} s",
		readOnly: "Viewing only. An operator can create, start, and stop analyses.",
	},
	banding: {
		title: "Banding detection",
		toggle: "Run banding detection after encoding",
		hint: "CAMBI detects visible contouring in the encoded video. It needs no reference video or VMAF model. Higher scores indicate more banding.",
		metric: "Measurement",
		only: "Banding only (CAMBI)",
		combined: "VMAF + banding",
		cloudUnsupported:
			"Banding requires local CPU or local AUTO. Select a local execution target to continue.",
		autoHint:
			"AUTO tries NVIDIA CUDA or AMD Vulkan when available, then local CPU. Every GPU frame is checked against official CPU CAMBI; verdicts use the CPU reference scores.",
		threshold: "Maximum CAMBI (≤)",
		severity: "Severity",
		warn: "Warning",
		fail: "Failure",
		gateHint:
			"A CAMBI limit is a per-rendition upper bound. Start with a warning and review examples under your viewing conditions; 5 is a suggested starting point, not a universal visibility threshold.",
		qcOnly: "QC only (skip delivery outputs)",
		report: "Banding report",
		noThreshold: "No thresholds configured — scores only",
		assessmentMissing: "Full-frame assessment is unavailable",
		mean: "Mean CAMBI",
		max: "Peak CAMBI",
		min: "Minimum CAMBI",
		frames: "Frames measured",
		duration: "Measured duration",
		seconds: "{value} s",
		plot: "CAMBI by presentation time",
		plotHint:
			"Peak-preserving chart samples. Affected intervals below use every measured frame; interval ends are exclusive.",
		time: "Presentation time (s)",
		ranges: "Affected intervals",
		start: "Start (s)",
		end: "End (s, exclusive)",
		noRanges: "No frames exceed the configured limits.",
		previewColumn: "Inspect",
		previewInterval: "Play {start}–{end} s",
		previewTitle: "Banding interval preview · {label}",
		previewClose: "Close interval preview",
		previewReplay: "Replay interval",
		previewPlay: "Play",
		previewPause: "Pause",
		previewLoading: "Loading measured video…",
		previewFailed:
			"Playback failed. The measured video may be missing, replaced, or unsupported by this browser.",
		previewEnded: "Interval finished",
		previewUnavailable:
			"The version-pinned measured video is unavailable. Scores and intervals remain available.",
		previewTimingUnavailable:
			"The browser could not establish the video presentation time. Reopen the preview in a browser that supports video frame callbacks.",
		previewRangeUnavailable:
			"The video does not cover the complete selected interval.",
		previewCaveat:
			"Time-based visual inspection. Seeking can show an adjacent frame; playback does not change the measured scores.",
		previewTime: "Presentation time (s)",
		previewPrevious: "Previous measured point",
		previewNext: "Next measured point",
		previewTiming: "{seconds}s · presentation time",
		compareMixedKinds:
			"Compare VMAF reports together, or CAMBI-only reports together.",
		affected: "Affected duration: {value} s",
		bounds: "Configured limits",
		cpu: "Actual execution: CPU · official libvmaf CAMBI",
		cuda: "Actual execution: NVIDIA CUDA",
		vulkan: "Actual execution: AMD Vulkan",
		decision: "Decision source: official CPU reference · full-frame coverage",
		unknownExecution: "Execution provenance is unavailable",
		autoNoGpu: "AUTO used CPU because no supported GPU was available.",
		autoNoRuntime: "AUTO used CPU because the GPU runtime was unavailable.",
		running: "Measuring banding… {done} / {total} renditions",
		unavailable: "Banding evidence is unavailable for this result.",
	},
	liveProtection: {
		add: "Add",
		remove: "Remove",

		encryption: "Encryption",
		encryptionHelp:
			"Keys are stored in credentials. Choose the same encryption kind in each manifest. FairPlay playback with HLS CENC needs CBC and FairPlay metadata. Encrypted output replaces clear output unless selected below.",
		cmafHelp: "Use fMP4 for these encryption methods.",
		writeClear: "Also write unencrypted output (use a separate folder)",
		copyToAll: "Copy encryption settings to all compatible tracks",
		orphan: "An encrypted output refers to a removed track.",
		fallbackUnsupported:
			"Live Encoding does not support fallback regions. Clear the saved regions to create this channel.",
		clearFallbackRegions: "Clear fallback regions",
		clear: "Unencrypted",
	},
	manifestDetail: {
		defaultHlsConflict:
			"Default HLS cannot use the saved per-rendition playlist names or media groups. Remove those settings, keep manual generation, or retain a separate manual HLS manifest that uses them.",
		defaultHlsSelection:
			"Default HLS uses the first rendition's encoding and generates playlist names and media groups. Its output folder must be the same directory as, or a parent of, the selected media folders. Use manual generation for ../ media references.",
		publicVttUrl:
			"Use a public URL without credentials, query strings (?) or fragments (#). Signed URLs are not supported.",
		templateUnavailable:
			"Advanced manifest settings use Plan JSON or execution in the app. Encoding-template YAML export is unavailable.",
		progressiveWebm: "Single WebM file",
		title: "Additional manifest options",
		generation: "Manifest generation",
		manual: "Use the configured tracks",
		default: "Default API (after encoding)",
		add: "Add",
		remove: "Remove",
		unset: "Not specified",
		apiField: "API field {name}",
		apiFields: "API fields {names}",
		addLabel: "Add label",
		addAccessibility: "Add accessibility descriptor",
		addAttribute: "Add attribute",
		addNamespace: "Add namespace",
		addTimingSource: "Add timing source",
		addAudioGroup: "Add audio group",
		addMedia: "Add media",
		addTag: "Add tag",
		addXmlElement: "Add XML element",
		addRepresentation: "Add representation",
		removeEntry: "Remove entry {number} from {label}",
		namespaceUri: "Namespace URI",
		periods: "Periods",
		periodNumber: "Period {number}",
		addPeriod: "Add period",
		periodEncodings: "Encodings in this period",
		adaptationConditions: "Adaptation set conditions",
		conditionType: "Rule type",
		singleCondition: "Single condition",
		allConditions: "Match all conditions (AND)",
		anyCondition: "Match any condition (OR)",
		addCondition: "Add condition",
		fields: {
			startSegmentNumber: "First segment number",
			endSegmentNumber: "Last segment number",
			assocLanguage: "Associated language",
			characteristics: "Track characteristics",
			isDefault: "Default track",
			autoselect: "Eligible for automatic selection",
			forced: "Forced subtitles",
			roles: "Roles",
			labels: "Labels",
			value: "Value",
			lang: "Language",
			id: "ID",
			accessibilities: "Accessibility descriptors",
			schemeIdUri: "Scheme identifier URI",
			customAttributes: "Custom XML attributes",
			key: "Attribute name",
			positionMode: "Position unit",
			time: "Time (s)",
			segment: "Segment number",
			keyframeKey: "Keyframe",
			data: "Tag text",
			channelsAttributeForAudio: "Audio CHANNELS attribute",
			targetDurationRoundingMode: "Target duration rounding",
			dashEditionCompatibility: "DASH edition compatibility",
			iso8601TimestampFormat: "ISO 8601 timestamp format",
			minBufferTime: "Minimum buffer time (s)",
			namespaces: "XML namespaces",
			prefix: "Prefix",
			uri: "Playlist URI",
			utcTimings: "UTC timing sources",
			audioMedia: "Audio tracks",
			subtitleMedia: "Subtitle tracks",
			streams: "Variant streams",
			forceFrameRateAttribute: "Always include FRAME-RATE",
			forceVideoRangeAttribute: "Always include VIDEO-RANGE",
			video: "Video group ID",
			audioGroups: "Audio group selection",
			droppingMode: "Dropping mode",
			groups: "Audio groups",
			name: "Name",
			priority: "Priority",
			additionalMedia: "Additional media",
			type: "Media type",
			groupId: "Media group ID",
			language: "Language",
			muxingKey: "Muxing",
			drmKey: "DRM configuration",
			vttUrl: "WebVTT URL",
			instreamId: "In-stream caption ID",
			customTags: "Playlist tags",
			mediaCustomTags: "Tags in media playlists",
			streamCustomTags: "Tags in the multivariant playlist",
			period: "Period settings",
			start: "Start time (s)",
			duration: "Duration (s)",
			customXmlElements: "Custom XML elements",
			videoAdaptationSet: "Video adaptation sets",
			audioAdaptationSet: "Audio adaptation sets",
			subtitleAdaptationSet: "Subtitle adaptation sets",
			representations: "Representation settings",
			mode: "Segment template scope",
			startKeyframeKey: "First keyframe",
			endKeyframeKey: "Last keyframe",
			dependencyMuxingKey: "Dependent muxing",
			drmRepresentation: "Use protected representation",
			contentProtection: "Content protection scope",
			additionalRepresentations: "Additional representations",
			spriteKey: "Thumbnail sprite",
			attribute: "Track attribute",
			operator: "Comparison",
		},
		choices: {
			TIME: "Time",
			SEGMENT: "Segment number",
			KEYFRAME: "Keyframe",
			ALWAYS: "Always include",
			STANDARD_CONFORM: "Follow the HLS standard",
			LEGACY: "Legacy behavior",
			NORMAL_ROUNDING: "Round to nearest",
			UPWARD_ROUNDING: "Round up",
			LONG: "Long",
			SHORT: "Short",
			STREAM: "Drop streams",
			AUDIO: "Drop audio",
			VIDEO: "Video",
			CLOSED_CAPTIONS: "Closed captions",
			VTT: "WebVTT subtitles",
			SPRITE: "Thumbnail sprite",
			PROGRESSIVE_WEBM: "Single WebM file",
			TEMPLATE_REPRESENTATION: "Representation",
			TEMPLATE_ADAPTATION_SET: "Adaptation set",
			REPRESENTATION: "Representation",
			ADAPTATION_SET: "Adaptation set",
		},
	},
	liveOutputs: {
		destination: "Output destination",
		access: "Access permissions",
		addMirror: "Add storage mirror",
		removeMirror: "Remove storage mirror",
		mirrorNumber: "Storage mirror {number}",
		addHls: "Add HLS manifest",
		addDash: "Add DASH manifest",
		removeHls: "Remove HLS manifest",
		removeDash: "Remove DASH manifest",
		manifestNumber: "{kind} {number}",
		manifestSettings: "{kind} manifest settings",
		destinationHelp:
			"Choose an output destination that receives the video and audio data.",
		path: "Output path",
		pathHelp:
			"Folder within the selected destination where the manifest file is written.",
		referenced:
			"This mirror is in use. Reassign any archives or manifests that use it, and remove any DVB subtitle tracks that write to it.",
	},
	creationSubmission: {
		responseUnavailable:
			"The creation response was incomplete. Retry without changing the form to recover the same job or channel.",
		legacyReceiptUnavailable:
			"Check VOD jobs for the result of the previous launch before retrying.",
		sessionUnavailable:
			"Your session could not be confirmed. Reload this page before creating a job or channel.",
		storageUnavailable:
			"This browser could not save a safe retry receipt. Enable session storage and retry. No new request was sent.",
		pendingLimit:
			"This tab has too many unconfirmed creation requests. Retry an existing request or check the job and channel lists before starting another.",
	},
	branding: {
		title: "App name and icon",
		scope:
			"Customize the navigation name and icon for all users in this organization. Changes apply after saving.",
		name: "App name",
		nameHint: "Enter 1–64 characters.",
		icon: "App icon",
		iconHint: "Static PNG, JPEG or WebP, up to 256 KiB and 1024 × 1024 pixels.",
		preview: "Preview",
		removeIcon: "Remove icon",
		reset: "Restore defaults",
		loadFailed: "Could not load the app name and icon. Retry before editing.",
		saveFailed: "Could not save. Your changes are retained; try Save again.",
		saved: "Saved. Navigation has been updated.",
		iconInvalid:
			"Could not read this image. Choose a static PNG, JPEG or WebP up to 256 KiB and 1024 × 1024 pixels.",
		readOnly: "Only administrators can change the app name and icon.",
	},
	tenant: {
		organization: "Organization",
		organizations: "Organizations",
		accessAudit: "Access history",
		accessCaption: "Access history and client IP policy",
		organizationsCaption: "Organizations and member dashboards",
		name: "Name",
		slug: "ID",
		create: "Create organization",
		save: "Save",
		saved: "Saved",
		current: "Current organization",
		ipPolicy: "Allowed client IPs",
		ipHelp:
			"One IP or CIDR per line. Empty allows all clients. Applies to every organization member, including administrators. The platform owner can recover the policy.",
		ipPlaceholder: "203.0.113.10\n2001:db8::/32",
		noHistory: "No access records",
		historyHelp:
			"Page visits and API changes; background reads are omitted. Administrator and view-as access is never recorded. Decision indicates the access check, not the final operation result.",
		who: "Who",
		when: "When",
		path: "Page / API",
		ip: "Client IP",
		decision: "Access decision",
		allowed: "Allowed",
		denied: "Denied",
		more: "Load more",
		viewAs: "View dashboard as ",
		viewingAs: "Viewing {name} · {organization}",
		readOnly: "Read only",
		exitViewAs: "Exit view-as",
		member: "Member",
		password: "Your password",
		view: "Open dashboard",
		noMembers: "No active members",
		active: "Active",
		ownerOnly: "Available to the platform owner",
		redisMemory: "Queue service memory (entire instance)",
		redisCapped: "Used {used} · Limit {limit}",
		redisUnlimited: "Used {used} · No service memory limit configured",
		redisUnavailable: "Service memory usage is unavailable.",
		usersRequired: "User accounts are required",
		loading: "Loading…",
	},
	ladder: {
		videoCopySource: "Video settings to reuse",
		audioCopySource: "Audio settings to reuse",
		defaultSettings: "Default settings",
		copyHelp:
			"Reuse a rendition’s settings, or choose Default settings to start fresh.",
	},
	theme: {
		label: "Appearance",
		neon: "Neon · Dark",
		slate: "Slate · Dark",
		paper: "Paper · Light",
		dimmed: "Dimmed · Dark",
		"solarized-dark": "Solarized · Dark",
		"solarized-light": "Solarized · Light",
		"high-contrast": "High contrast · Dark",
		system: "Follow system",
		hint: "Saved in this browser.",
	},
	vodFlow: {
		av1BitrateHint:
			"To set a target bitrate for AV1, enter it in bps. CRF is unavailable.",
		switchTitle: "Change what to create?",
		switchExplanation:
			"Settings specific to this workflow will be here when you switch back. The job name, account, region, encoder version and input files carry over.",
		switchConfirm: "Switch",
		audioTemplateUnavailable:
			"Export Plan JSON to retain the verified source and selected audio track.",
		exportAudio: "Export audio only",
		returnVideo: "Return to video files",
		audioFileFormat: "Audio file format",
		convertMp3: "MP3 audio",
		packedAudio: "Packed Audio (AAC segments)",
		segmentedRaw: "Segmented RAW (AAC)",
		segmentedRawNaming:
			"Include %number% in the filename. Default: audio_%number%.aac",
		packedAudioNaming: "Advanced segment naming",
		convertPcm: "Convert to PCM WAV",
		copyAudio: "Copy original audio",
		audioTrack: "Audio track",
		audioRate: "Sample rate (Hz)",
		audioChannels: "Channels",
		sampleFormat: "Sample format",
		audioContainer: "Audio container",
		audioFilename: "Audio filename",
		inspectAudio: "Inspect source tracks",
		chooseAudioTrack: "Select an audio track",
		audioNeedsStorage: "Select a versioned S3 or GCS source in Sources.",
		audioInspectionFailed:
			"Could not verify this source. Check its version and inspect it again.",
		audioNoTracks: "The inspection found no supported AAC or PCM tracks.",
		label: "What to create",
		streaming: "Package for streaming",
		file: "Export files",
		streamingHint:
			"A rendition ladder with HLS or DASH manifests, for playback in a player.",
		fileHint:
			"MP4 or similar files with the audio inside, for editing or hand-off. No manifests.",
		preferenceLabel: "New VOD job flow",
		preferenceHint:
			"The flow a new VOD job opens in. Saved in this browser; switching on the New VOD job page changes it too.",
		stepFormat: "Format",
		stepDestination: "Destination",
		showAll: "Show all settings",
		backToSimple: "Back to simple view",
		simpleBlocked:
			"Settings the simple view does not show are in use in: {steps}.",
		files: "Output files",
		addFile: "Add file",
		fileN: "File {n}",
		removeFileN: "Remove file {n}",
		container: "Container",
		unmeasuredContainer:
			"Some codec combinations for this container remain unverified. Inspect an initial output.",
		fileName: "File name",
		fileNameRequired: "Enter a file name.",
		sameFileName:
			"Another file has this name, and one would replace the other.",
		sameSettings:
			"Another file has the same height and codec, and the same bitrate once both are rounded to kbps. Two files made in this view have to differ in one of the three. Change one on either file.",
		sourceHeight: "Same as source",
		bitrateOrCrf: "Enter a bitrate, or set CRF in the advanced options.",
		bitrateRequired: "Enter a bitrate.",
		hevcV2WholeJob:
			"Choose HEVCv2 for every file and enable HEVCv2 in Encoding.",
		oneModeForCodecs:
			"The files use more than one video codec, and a job runs in one encoding mode. Choose a mode other than “(default)”, the same one for every file, or the job will be rejected.",
		hevcV2NeedsHeight: "HEVCv2 needs a height. Enter one.",
		hevcV2NeedsBitrate: "HEVCv2 needs a bitrate. Enter one.",
		bcfOverrideAlone:
			"No video uses HEVCv2. Select HEVCv2 for every video or turn off BCF override to start the job.",
		unverifiedCodec:
			"The container's format defines this codec, but no Bitmovin document was found that lists the combination. The job may be refused: check the first file it writes.",
		unverifiedDolbyVision:
			"Bitmovin's documents name Dolby Vision for MP4 and not for this container. The job may be refused, or the file may not be marked as Dolby Vision: check the first file it writes.",
		videoSource: "Video source",
		includeAudio: "Include audio",
		audioCodec: "Audio codec",
		audioBitrate: "Audio bitrate (bps)",
		codecNotHeld: "{container} cannot hold this codec.",
		sampleRateRequired: "Enter a sample rate.",
		atmosNeedsSource:
			"Dolby Atmos is encoded from a Dolby Atmos stream. Add one in the Sources step, then choose it as this file's audio source.",
		atmosStreamForAtmos:
			"This is a Dolby Atmos stream, which only a Dolby Atmos track can read. Choose another source, or the job will be rejected.",
		visionStreamForVideo:
			"This is a Dolby Vision stream, which only H.264, H.265 or AV1 video can read. Choose another source, or the job will be rejected.",
		sourceNotForVideo:
			"A file's video cannot be made from this stream. Choose another source, or the job will be rejected.",
		sourceNotForAudio:
			"A file's audio cannot be made from this stream. Choose another source, or the job will be rejected.",
		sourceUnusedWithSequence:
			"Not used while the input sequence is on: every file is made from the sequence in the Sources step.",
		sequenceWithoutAudio:
			"The input sequence in the Sources step has no audio, so this file is written without audio. Switch audio on in the sequence and place audio clips, or return to ordinary inputs.",
		av1DolbyVision:
			"AV1 with Dolby Vision is written as fMP4 only, which is not a file of this screen. Choose another dynamic range in the options below, or the job will be rejected.",
		dolbyVisionAudio:
			"Bitmovin's rules name AAC and Dolby Atmos audio only beside Dolby Vision video in one file. The job may be refused: check the first file it writes, or use AAC.",
		av1WebmAudio:
			"Bitmovin's release notes say that a WebM file with AV1 video takes no other stream, and no later note was found that says otherwise. The job may be refused: to be sure, write this file without audio, or use MP4.",
		noAudio: "This file is written without an audio track.",
		audioSource: "Audio source",
		folderHelp:
			"Files are written directly into this folder. No subfolder is added for the job.",
		reviewWrites: "What this job writes",
		reviewAlsoMirrored:
			"The files and the measured copies are also written to the additional destinations ({count}).",
		reviewNotMirrored:
			"The AI Scene Analysis result and the Kantar report are written to this destination only.",
		reviewAnalysis: "AI Scene Analysis result",
		reviewQcMirrors: "Copies measured for quality (folder)",
		reviewKantarReport: "Kantar report (folder)",
		reviewMeasureOnly:
			"“{option}” is on: this job measures the video of each file and does not write the files.",
		blockerEncodings: "Sources (multi-encoding partition)",
		blockerPerTitle: "Encoding (Per-Title configuration)",
		blockerQualityGate: "Encoding (a QC gate that blocks manifest generation)",
		blockerGateTargets: "Encoding (a QC gate rule for selected renditions)",
		qcGateHint:
			"Threshold rules over what is measured (VMAF, PSNR, banding). PER_RENDITION holds every file to the bar; OVERALL judges the mean over the files. A failed rule is recorded on the job and sends the “QC gate failed” notification; it does not stop the files from being written.",
		bandingGateHint:
			"A CAMBI limit is an upper bound every file is held to. Start with a warning and review examples under your viewing conditions; 5 is a suggested starting point, not a universal visibility threshold.",
		qcMirrorFolderHelp:
			"Relative to the destination folder. The copies are written to qc/ inside it; empty puts qc/ straight into the destination folder. A copy is named after its file's video settings (v1080.mp4, for example) and not after the job, so jobs that write to one destination folder should each keep a folder of their own.",
		relativeToDestination: "Relative to the destination folder",
		kantarHelp:
			"Embeds an inaudible Kantar watermark in the audio of the files. A job whose files have no audio has nothing to mark and is rejected. One configuration applies to the whole job. The Kantar service login and password are vault-only (managed in Settings → Credentials under “Kantar audio watermarking”) — the plan carries the credential reference, never the login itself.",
		kantarReportPathHelp:
			"Relative to the destination folder — where Kantar's processing report is written",
		kantarReportPrivateHelp:
			"The processing report is operational data, so it is normally written PRIVATE even when the files are public. Unchecked, the report is public or private as the files are.",
		encodingModeFromFiles: "Use each file's encoding mode / preset",
		encodingModeFromFilesHint:
			"Set the encoding mode or preset of each file in the Format step. The job-level mode is omitted to avoid conflicting settings.",
		kantarNeedsAudio:
			"No file has an audio track. Turn on “Include audio” for a file in the Format step, or the job will be rejected (Kantar watermarks audio).",
		qcHelp:
			"Adds a copy of each file's video to measure (MP4, or WebM for a VP9 file), written to qc/ in the folder for the measured copies. After encoding finishes, libvmaf compares it with the source automatically. View the report in VMAF Lab (/qc).",
		vmafOnly: "VMAF only (do not write the files)",
		qcOnly: "QC only (do not write the files)",
		measureOnlyHelp:
			"Writes only the copies that are measured: one per file (MP4, or WebM for a VP9 file), in qc/ in the folder for the measured copies. The files set in the Format step are not written, and audio is left out. Use it to measure quality without keeping the files.",
		measureOnlyFormatNote:
			"“{option}” is on (Encoding → Quality control). This job writes only the copies it measures, which the Review step lists: the files below are not written, and audio is left out.",
	},
	shell: {
		skipToContent: "Skip to content",
		resizeNavigation: "Resize navigation",
		resizeNavigationHint:
			"Drag left to hide the menu. Use Left/Right arrows or Enter with the keyboard.",
		showNavigation: "Show navigation",
	},
	autoShutdownUpdate: {
		title: "Encoder automatic stop",
		inputLoss: "No input received (seconds)",
		runtime: "Stop after update (minutes)",
		firstInput: "Wait for first input (minutes)",
		disabled: "Disabled",
		emptyDisabled: "Leave blank to disable this timer.",
		recordedHint:
			"These are the last settings recorded for this broadcast. Changes made elsewhere may differ. Updating replaces all three timers; it does not change the next broadcast's saved start settings.",
		timingHint:
			"The runtime timer starts again when the encoder accepts the update. The input-loss timer counts from the last received data. Waiting for first input has no effect after input connects.",
		limitHint:
			"Your organization's maximum live runtime still applies. The encoder can refuse an update when a shutdown timer is within 10 seconds of firing.",
		replaceHint:
			"Review all three timers. Any blank timer will be disabled; leaving all three blank disables all automatic stop timers on the encoder.",
		review: "Review settings",
		reviewDelivery: "Review and retry",
		unrecorded:
			"No delivery record was found for this update. Review the proposed settings before trying again.",
		reviewTitle: "Replace automatic stop settings",
		apply: "Apply to this broadcast",
		disarmAll: "Disable all three timers",
		invalid:
			"Use whole numbers: at least 30 seconds for input loss and at least 5 minutes for each other timer. Leave a field blank to disable it.",
		queued:
			"Update queued. Acceptance by the encoder has not been confirmed yet. Reload the status if it stays pending.",
		applied: "The encoder accepted this update.",
		unknown:
			"The outcome of this update needs to be resolved. Do not resend it; the runtime timer could start again. Stop remains available.",
		resolved:
			"The previous operation was resolved. Review all settings before applying another update.",
		failed:
			"The update was not confirmed. Reload the status before trying again.",
		unavailable:
			"Recorded automatic stop settings could not be read. Reload before preparing an update.",
		loadFailed: "Could not load automatic stop settings.",
		reload: "Reload settings and status",
		scheduled:
			"Encoder's scheduled shutdown: {at}. Input loss may stop it earlier.",
	},
	rtmpUpdate: {
		title: "RTMP ingest points",
		include: "Include in update",
		includePoint: "Include {name} (point {n}) in update",
		apply: "Apply selected points",
		hint: "After applying the selected ingest points, reconnect your sender if needed and check the input status.",
		queued: "Update queued",
		failed: "Could not queue the RTMP update",
	},
	moqPlayback: {
		continuousVideo: "Continuous video",
		continuousCanvas: "Continuous Canvas changes",
		awaitingProgress: "Waiting for frame progress",
		targetReached: "Observation target reached",
		continuityHelp:
			"This tab measures advancing video frames or distinct Canvas images. The reading expires after one second without progress. Gaps of {gap} seconds or more, pauses and hidden tabs reset the timer.",
		longestSpan: "Longest continuous span this attempt",
		interruptions: "Observation interruptions",
		encoderAlpn: "Negotiated encoder ALPN",
		relayObjects: "Objects forwarded by relay",
		endpointDraft: "Relay endpoint draft",
		draftMismatch:
			"The configured draft differs from the Cloudflare playback endpoint.",
		clientPlaybackTime: "Browser clock",
		archivedClientPlaybackTime: "Client playback time (original, estimated)",
		archiveClockBasis:
			"Estimated from the recording start and current position. Older recordings use the first observed frame.",
		title: "MoQ playback",
		viewerMetrics: "Player",
		noLiveSamples: "Measurements appear during playback",
		playerDetails: "Playback details",
		play: "Play",
		stop: "Stop",
		idle: "Not playing",
		loading: "Loading",
		waiting: "Waiting for video",
		frames: "Video frames received",
		stopped: "Stopped",
		unavailable: "MoQ playback unavailable",
		failed: "MoQ playback failed",
		stopping: "Stopping",
		cleanupPending: "Previous player shutdown is unconfirmed",
		statistics: "Video statistics",
		configuration: "Configuration",
		moreMeasurements: "More measurements",
		moreObservations: "More observations",
		encoderCorrelation: "Encoder Push / Heartbeat",
		correlationUnavailable: "Requested run or UTC window is unavailable.",
		correlationWindow:
			"UTC window · Push received time / Poll observed time · loaded rows only",
		correlationEmpty: "No loaded samples in this UTC window.",
		correlationNoMatchedEvents:
			"No loaded events can be matched to this UTC window.",
		correlationExport: "Export full run JSON",
		fps: "Video FPS",
		renderingSource: "Rendering source",
		renderingVideo: "Video element",
		renderingCanvas: "Canvas (video-only capture)",
		canvasUpdates: "Canvas image updates",
		canvasMeasurement:
			"The browser counts distinct images observed on the Player Web X Canvas each second. Static content can reduce the update count even at a steady source frame rate.",
		frameHistory: "Frame observations",
		frameHistoryMeasurement:
			"These rates use browser frame counts for the video element and observed image changes for Canvas. Older samples may omit the rendering source.",
		resolution: "Resolution",
		dropped: "Dropped frames",
		buffer: "Buffer",
		bufferPlayer: "Player buffer",
		bufferVideo: "Video buffer ahead",
		startup: "Startup to first frame",
		decoded: "Decoded frames",
		presented: "Presented frames",
		totalFrames: "Total video frames",
		latency: "Video latency (barcode)",
		unmeasured: "Unmeasured",
		latencyMethod:
			"Player Web X estimates video latency from compatible timecodes within the image. Browser time and buffer level do not measure end-to-end latency.",
		draft: "Configured draft",
		namespace: "Configured namespace",
		catalog: "Catalog track",
		liveClockBasis:
			"Current UTC on this device. The clock continues during a stall. Video latency requires a compatible in-picture timecode.",
		targetSummary: "Target buffer {value} ms",
		targetHelp:
			"Choose a suggestion or enter milliseconds, then apply. A smaller target can increase stalls. The player reports actual buffer in seconds. Video latency is measured separately.",
		qualityHelp:
			"Choose a video track advertised by this playback session. The selection follows the active track reported by Player Web X.",
		copyHistory: "Copy run history link",
		sessionHelp:
			"Select a playback start in UTC. The recording and player charts follow this session. Encoder readings cover the run.",
		scope: "Save limits · metrics {minutes} min · recording {seconds} s",
		savedSamples: "Samples {count}",
		captureOnly: "Recording started · save unconfirmed",
		archivePlaybackFailed: "Could not play the saved recording",
		retry: "Retry",
		settings: "Playback settings",
		targetBuffer: "Target buffer (ms)",
		applySetting: "Apply",
		volume: "Volume",
		videoQuality: "Video quality",
		chooseQuality: "Choose quality",
		invalidTargetBuffer: "Enter a whole number of milliseconds, 0 or greater.",
		settingFailed: "Could not apply this playback setting.",
		currentQuality: "Current quality",
		availableQualities: "Available qualities",
		openPlayer: "Open player",
		backToChannel: "Back to Live channel",
		relayConfigured: "Cloudflare Relay (configured)",
		relayClaims:
			"Relay ID, expiry and operations come from unverified token claims.",
		relayOrigin: "Relay origin",
		relayId: "Relay ID",
		relayExpiry: "Configured token expiry",
		relayOperations: "Configured token operations",
		savedHistory: "Saved MoQ observations",
		historyFailed: "Could not load saved observations",
		noHistory: "No saved playback observations",
		observationSession: "Observation session",
		browserSource: "Browser observations · Player Web X / MoQ",
		historyClock:
			"Browser clock UTC · start time + elapsed time; clocks may differ.",
		bufferHistory: "Playback buffer",
		bufferMeasurement:
			"Player Web X reports its buffer level when available. In video-element playback, the browser can also report the seconds buffered ahead. Earlier observations may lack a source label.",
		noSamples: "No saved samples",
		recordedScope:
			"Up to {sessions} playback sessions per run. Metrics start at Play. WebM covers received preview video only, up to {megabytes} MiB. Playback continues past these limits.",
		receivedVideo: "Received MoQ video recording",
		downloadRecording: "Download received video",
		noRecording: "No received-video recording",
		archiveIssue: {
			storage:
				"The recording location is unavailable. Ask an administrator to check the directory and write permissions.",
			media:
				"The server could not process WebM. Ask an administrator to check recording conversion and analysis settings.",
		},
		recording: {
			idle: "Recording waits for received video",
			recording: "Recording received video",
			saving: "Saving received video",
			saved: "Received video saved",
			unsupported: "Recording cannot start in this browser",
			empty: "Recording produced no media",
			unconfirmed: "Recording save could not be confirmed",
			failed: "Received-video recording failed",
			unavailable: "Recording requires an owned observation session",
		},
		historySave: {
			idle: "Observations have not started",
			saving: "Saving observations",
			saved: "Observations saved",
			failed: "Could not save observations",
			limit:
				"Up to 5 observation sessions can be saved per run. Live playback continues.",
		},
		analyticsState: {
			ready: "Analytics collector ready; barcode latency uses custom data",
			unavailable: "Analytics unavailable",
			"not-configured": "Analytics not configured",
		},
		stagesTitle: "Playback stages",
		observationWindowEnded: "Observation window ended",
		event: {
			started: "Started",
			"descriptor-ready": "Playback configuration loaded",
			"subscribe-requested": "Subscription requested",
			"first-frame": "First frame",
			"frame-gap": "No new frame observed",
			"frame-resumed": "New frames observed again",
			"canvas-unchanged": "No Canvas changes observed",
			"canvas-updated": "Canvas changed again",
			"observation-limit": "Observation limit reached",
			"recording-started": "Recording started",
			stopped: "Stopped",
			failed: "Failed",
			ended: "Ended",
		},
	},
	moqEncoder: {
		title: "Encoder",
		poll: "Heartbeat · Poll",
		push: "Heartbeat · Push",
		lastReport: "Heartbeat · Last run report",
		sourceHelp:
			"The input charts use the provider sample time for Push and the API request time for Poll (UTC).",
		details: "Input packets",
		ingestUnhealthy: "Input unhealthy",
		ingest: {
			CONNECTED: "Input connected",
			DISCONNECTED: "Input disconnected",
			WAITING_FOR_FIRST_CONNECT: "Waiting for input",
			ERROR: "Input error",
		},
		source: "Encoder API · receipt time UTC",
		empty: "No saved data",
		yes: "Yes",
		no: "No",
		inputBitrate: "Input bitrate",
		videoFps: "Input video FPS",
		segmentProcessing: "Output segment processing time",
		output: "Output",
		outputHelp:
			"Segment processing times reported by Bitmovin Live Heartbeat via Poll or signed Push. Times are UTC.",
		pushReadFailed: "Could not load Push measurements.",
		inputPackets: "Input packet errors (cumulative)",
		video: "Video",
		audio: "Audio",
		mean: "Mean",
		min: "Min",
		max: "Max",
		droppedVideo: "Video dropped",
		droppedAudio: "Audio dropped",
		corruptVideo: "Video corrupt",
		corruptAudio: "Audio corrupt",
		healthy: "Input healthy",
		truncated: "The history retrieval limit was reached.",
	},
	moqAnalytics: {
		title: "Bitmovin Analytics",
		source: "customData1 · same barcode latency measurement as the Player.",
		unavailable: "Could not verify Analytics records.",
		pending: "No matching Analytics data yet.",
		received: "{count} Analytics observations",
	},
	providerDiagnostics: {
		channelStartHint: "Available only for broadcasts started as 24/7 channels.",
		title: "Provider diagnostics",
		view: "View",
		summary: "Status",
		events: "Events",
		streams: "Streams",
		srt: "SRT statistics",
		"hd-start": "HD start request",
		"channel-start": "24/7 channel start request",
		hdStartHint:
			"Shows this run's provider start settings with stream keys, URLs and credentials omitted.",
		refresh: "Refresh",
		fetched: "Fetched {time}",
		srtInput: "SRT input",
		allInputs: "All inputs",
		inputId: "Input ID",
		apply: "Apply",
		invalidId: "Enter a valid SRT input UUID.",
		unavailable: "Could not fetch provider diagnostics. Try refreshing.",
		previous: "Previous",
		next: "Next",
		page: "Page {page}",
		total: "{count} entries",
		getFinal: "Get final heartbeat",
		downloadFinal: "Download final heartbeat",
		status: "Provider status",
		empty: "No provider data is available for this selection.",
		received: "Receive rate",
		lost: "Lost packets",
		dropped: "Dropped packets",
		retransmitted: "Retransmitted packets",
		details: "Response details",
	},
	audioMix: {
		twoSources: "Add two audio tracks in Sources before combining mono tracks.",
		title: "Audio channel mix",
		preset: "Start from a preset",
		swap: "Swap left / right",
		mono: "Two mono tracks → stereo",
		downmix: "5.1 → stereo (LFE omitted)",
		custom: "Custom mapping",
		layout: "Mix channel layout",
		output: "Output channel",
		source: "Source audio",
		channel: "Source channel",
		gain: "Gain",
		number: "Channel number (zero-based)",
		add: "Add output channel",
		addSource: "Add source channel",
		remove: "Remove channel",
		disable: "Remove mix from this rendition",
		unset: "Default (not sent)",
		unknown: "Missing source",
		hint: "Define each output channel once. Use only names or only numbers for source channels. Combine channels within an output row. Gain is linear (1 = unchanged); check the input layout.",
	},
	vmafSetup: {
		computeAuthHelp:
			"Select the saved credential allowed to submit and stop compute jobs. Application identity requires prior setup inside the application environment.",
		storageAuthHelp:
			"Select the saved credential allowed to read, write, delete and sign working-storage objects. It can be the same identity if both sets of permissions are granted.",
		step1: "Cloud & preparation",
		step2: "Connect prepared resources",
		step3: "Time & budget",
		next: "Next",
		back: "Back",
		saveHint:
			"Saving stores this profile only. Start a measurement separately in VMAF Lab.",
		preparation: "Prepare these resources first",
		preparationHint:
			"Follow the steps for the selected cloud, then copy the resulting values into the next screen. Resource creation and image storage can incur charges. Nothing is created by this form.",
		exampleHint:
			"Values shown below are examples, not resources in your account. Replace project/account IDs, names and image digests with your own.",
		officialInstructions: "Open provider instructions",
		credentialsLink: "Register credentials in another tab",
		identityHelp:
			"Use application identity only when credentials/roles are configured inside the running application. A login in your Mac terminal is not automatically available inside Docker. Otherwise register a cloud credential here first, then select it in both fields as appropriate.",
		buildTitle: "How to prepare the VMAF image",
		buildHelp:
			"Build from this repository’s root. Replace <REGISTRY_PATH> with your ECR or other repository URI. Push the base image first, copy its 64-character digest as <BASE_DIGEST>, then build and push the VMAF image. Use the final image’s digest in the form. These commands publish to your cloud registry and may incur storage charges. The example targets x86 nodes; match the architecture to your compute nodes.",
		awsImageTitle: "1. Create an ECR repository and publish the image",
		awsImageBody:
			"In Amazon ECR → Private repositories, create vmaf in the compute region. Build the VMAF image below, then use View push commands to upload it. Open the uploaded image and copy its repository URI and image digest. ECR stores the image; it does not run the measurement.",
		awsComputeTitle:
			"2. Prepare EC2 Batch capacity, a queue and a job definition",
		awsComputeBody:
			"In AWS Batch, create a managed EC2 environment with minimum vCPUs 0, bounded maximum capacity and instances that can pull from ECR. Provide a 500 GiB node disk for staged media; task CPU and memory are selected automatically. Attach a job queue. Create a classic containerProperties EC2 job definition using exactly the same digest image URI; copy its name with revision, such as vmaf:1. Fargate, EKS and ecsProperties definitions are not supported by this integration.",
		awsStorageTitle: "3. Create a private S3 working bucket",
		awsStorageBody:
			"Create an S3 bucket near the compute region. Copy the bucket name without s3://. Permit the application to upload, read and delete its working objects. Add lifecycle expiry as a fallback for abandoned data; input and result files use this bucket.",
		awsAuthTitle: "4. Give the application Batch and storage access",
		awsAuthBody:
			"The application needs Batch submit, describe, list and terminate permissions, and S3 access for the working bucket. Node roles separately need ECR pull access. Select saved AWS credentials or configure an IAM role for the application. Do not paste keys into the image URI.",
		gcpImageTitle: "1. Select a project and publish to Artifact Registry",
		gcpImageBody:
			"Enable billing and the Batch, Compute Engine, Artifact Registry and Cloud Logging APIs. In Artifact Registry, create a Docker repository named vmaf in the chosen region. Publish the VMAF image below and open its version details to copy the URI with its sha256 digest.",
		gcpComputeTitle: "2. Prepare the task service account and compute region",
		gcpComputeBody:
			"In IAM & Admin → Service Accounts, create a task account such as vmaf-task. Grant Batch Agent Reporter, Logs Writer and Artifact Registry Reader for the required project/repository. Choose a region with CPU quota; this integration currently uses the default VPC with outbound connectivity. The application selects the machine size and disk for each task. Batch creates the VM when a measurement starts; no queue ID is needed.",
		gcpStorageTitle: "3. Create a private Cloud Storage working bucket",
		gcpStorageBody:
			"Create a regional GCS bucket near the compute region and copy its globally unique name without gs://. The application’s storage identity needs object upload/read/delete and signed-URL capability. A service-account key can sign locally; keyless signing needs a suitable signing service account and signBlob permission.",
		gcpAuthTitle: "4. Register the application’s service account",
		gcpAuthBody:
			"The submitting identity needs Batch Job Editor and Service Account User on the task account. For a local Docker installation, register an allowed service-account JSON key using its client_email, private_key and project_id fields, or explicitly configure workload identity in Docker. The task service-account email in step 2 is a separate setting.",
		azureImageTitle: "1. Publish a compatible container image",
		azureImageBody:
			"Publish the VMAF image to Azure Container Registry or a registry your Batch pool can pull from. Record the immutable digest URI and configure registry access on the pool.",
		azureComputeTitle: "2. Prepare a Batch account and Linux pool template",
		azureComputeBody:
			"In the Azure portal, open the Batch account overview for its account endpoint. Prepare a Linux container pool as a template and copy its pool ID. The application automatically sizes a temporary pool for each measurement. The template itself is retained.",
		azureStorageTitle: "3. Create a Blob container",
		azureStorageBody:
			"Create a private container in a nearby storage account. Copy the Blob service endpoint and the container name separately. Configure object access and user-delegation signing permissions for the application identity.",
		azureAuthTitle: "4. Register a service principal",
		azureAuthBody:
			"Register tenant ID, client ID and client secret for an identity allowed to manage Batch tasks and access the working storage. Compute and storage credentials can be selected separately.",
		akamaiImageTitle: "1. Publish an image that the VM can pull publicly",
		akamaiImageBody:
			"This integration currently requires a publicly pullable digest-pinned VMAF image. Publish code only; never include credentials or customer media. Private-registry login is not configured by this form.",
		akamaiComputeTitle: "2. Choose a region and boot image",
		akamaiComputeBody:
			"Use Akamai’s region and image IDs from Cloud Manager/API, with a cloud-init-capable Linux image. The application selects a suitable dedicated instance automatically. The VM is created when measurement starts.",
		akamaiStorageTitle: "3. Prepare Object Storage and its endpoint",
		akamaiStorageBody:
			"Create a nearby Object Storage bucket. Copy its S3 endpoint, bucket name and region. Register Object Storage access keys as an AWS/S3 credential; these are different from the Akamai compute API token.",
		akamaiAuthTitle: "4. Keep an independent cleanup controller running",
		akamaiAuthBody:
			"Register the Akamai compute token and run the application’s cleanup controller independently of this Mac. Powering off a VM does not stop its charges; it must be deleted. Do not enable this profile while cleanup depends on a laptop staying awake.",
		labelHelp: "A name you will recognize in VMAF Lab.",
		idHelp:
			"Choose a unique ID using letters, digits and hyphens. It cannot change after saving.",
		regionHelp:
			"Copy the region code where your compute resources and quota are available. Keep working storage nearby.",
		imageHelp:
			"Copy the published image URI with @sha256: followed by all 64 digest characters. A local Docker tag or :latest is not sufficient.",
		queueHelp:
			"AWS Batch → Job queues → select your queue → copy its name or ARN.",
		definitionHelp:
			"AWS Batch → Job definitions → active revision. Use name:revision and the exact same image digest as above.",
		projectHelp:
			"Google Cloud project selector → Project ID, not the display name or numeric project number.",
		serviceAccountHelp:
			"IAM & Admin → Service Accounts → copy the task account email. This is the identity used by Batch VMs, not the application’s private key.",
		accountUrlHelp:
			"Azure portal → Batch account → Overview → copy the account endpoint.",
		poolHelp:
			"Batch account → Pools → copy the Linux container pool template ID.",
		bootHelp:
			"Use an available cloud-init-capable image ID from Akamai, not a Docker image URI.",
		bucketHelp:
			"Copy the bucket name only, without s3://, gs:// or a folder path.",
		containerHelp:
			"Storage account → Containers → copy the container name only.",
		endpointHelp:
			"For AWS S3 leave blank. For Akamai copy the bucket’s HTTPS S3 endpoint without a bucket path or keys.",
		blobHelp:
			"Storage account → Endpoints → Blob service URL, without the container path or SAS token.",
		runHelp:
			"Maximum task runtime. Too short a limit can stop a valid measurement.",
		queueTimeHelp: "Maximum time allowed for scheduling and startup.",
		hourlyHelp:
			"Enter a conservative per-task hourly ceiling from your cloud calculator, including node/pool overhead. No current price is prefilled.",
		costTransferHelp:
			"Include transfer directions and storage costs for your region. Enter 0 only when they are covered elsewhere or confirmed free.",
		overheadHelp:
			"Reserve an additional USD amount per task for requests, logs and other overhead.",
		stagingHelp:
			"Reject a task before submission if its staged input exceeds this size.",
	},
	vmafSettings: {
		title: "VMAF compute profiles",
		intro:
			"Save execution settings and credentials for reuse in VMAF Lab. Saving does not start cloud resources.",
		profiles: "Execution profiles",
		credentials: "Cloud compute credentials",
		addProfile: "Add profile",
		addCredential: "Add cloud credential",
		empty: "No saved profiles yet. Local execution remains available.",
		emptyCredentials:
			"No cloud credentials saved. Workload identity can be used without storing a key.",
		save: "Save",
		edit: "Edit",
		disable: "Disable",
		enabled: "Available for new measurements",
		disabled: "Disabled",
		version: "Version {version}",
		provider: "Cloud",
		label: "Name",
		id: "Profile ID",
		identity: "Use application identity",
		computeCredentialId: "Compute management credential",
		stagingCredentialId: "Working storage credential",
		secretHelp:
			"Keys are encrypted and never displayed again. To rotate a key, add a new credential and select it in the profile.",
		error:
			"Could not save or load the configuration. Check the fields and retry.",
		invalid:
			"Complete the required fields with valid values. Existing profiles also require the current version.",
		platform: "Compute environment",
		autoCompute:
			"Compute resources are selected automatically: SD uses 4 vCPU / 8 GiB, HD 8 vCPU / 32 GiB, and higher resolutions 16 vCPU / 64 GiB. Disk is sized for the media. Selected pairs determine cloud concurrency, subject to budget and provider capacity.",
		limits: "Time, storage and cost ceilings",
		storage: "Working storage",
		storageProvider: "Storage service",
		bucket: "Bucket",
		container: "Container",
		endpoint: "S3 endpoint (optional)",
		storageRegion: "Storage region",
		storageAccountUrl: "Blob service URL",
		region: "Compute region",
		image: "Container image (immutable digest)",
		timeoutSeconds: "Run timeout per attempt (seconds)",
		queueTimeoutSeconds: "Queue timeout per attempt (seconds)",
		maxCostUsdPerHour: "Hourly cost ceiling (USD)",
		transferUsdPerGiB: "Transfer ceiling (USD/GiB)",
		overheadUsd: "Other cost allowance per task (USD)",
		maxStagingGiB: "Maximum staged input (GiB)",
		jobQueue: "AWS Batch queue",
		jobDefinition: "AWS job definition (revision pinned)",
		project: "GCP project",
		serviceAccount: "Task service account",
		accountUrl: "Azure Batch account URL",
		poolId: "Azure pool ID",
		bootImage: "Akamai boot image",
		spot: "Use Spot capacity",
		spotFallback: "Keep Spot, then allow Standard fallback",
		spotMaxRetries: "Maximum Spot retries",
		spotDeadlineSeconds: "Overall Spot window (seconds)",
		spotPolicyHelp:
			"Retry interrupted pairs on Spot. Switch to Standard only after this deadline or retry limit. The total job budget still applies; the hourly ceiling must cover Standard pricing.",
		reaperEnabled: "An independent cleanup controller is running",
		accessKeyId: "Access key ID",
		secretAccessKey: "Secret access key",
		clientEmail: "Service account email",
		privateKey: "Private key",
		projectId: "Project ID (optional)",
		tenantId: "Tenant ID",
		clientId: "Client ID",
		clientSecret: "Client secret",
		token: "API token",
		costHelp:
			"Enter conservative ceilings for your region and contract, including startup, idle time and storage. These are admission limits, not a guaranteed final bill.",
	},
	library: {
		analysisAll: "All analysis fields",
		analysisProvider: "Original AISA analysis (secrets masked)",
		analysisNormalized: "Stored normalized analysis (original unavailable)",
		analysisEmptyString: "Empty string",
		analysisEmptyObject: "Empty object {}",
		analysisEmptyArray: "Empty array []",
		analysisMore: "Show next 50 items ({shown}/{total})",
		analysisFields: {
			metadata: "Analysis metadata",
			version: "Provider version",
			disclaimer: "Disclaimer",
			inputLanguageCodes: "Input languages",
			ratings: "Content ratings",
			rating: "Rating",
			region: "Region",
			system: "Rating system",
			credits: "Content credits",
			persons: "People",
			songs: "Songs",
			copyright: "Copyright",
			name: "Name",
			role: "Role",
			department: "Department",
			artist: "Artist",
			scenes: "Scenes",
			content: "Scene content",
			characters: "Characters",
			characterAppearance: "Character appearance",
			approximateAge: "Approximate age",
			playedBy: "Played by",
			shots: "Shots",
			mainSubjects: "Subjects",
			box2d: "Bounding box",
			centerX: "Center X (%)",
			centerY: "Center Y (%)",
			appearanceTimeInSeconds: "Appearance time within shot (seconds)",
			startInSeconds: "Start time (seconds)",
			endInSeconds: "End time (seconds)",
			duration: "Duration (seconds)",
			title: "Title",
			description: "Description",
			summary: "Summary",
			verboseSummary: "Detailed summary",
			detailedDescription: "Detailed description",
			keywords: "Keywords",
			sensitiveTopics: "Sensitive topics",
			iabSensitiveTopicTaxonomies: "IAB sensitive topics",
			iab: "IAB classification",
			adOpportunityInformation: "Ad opportunity",
			score: "Score",
			reason: "Reason",
			shotAdvisories: "Shot advisories",
		},
		contentCredits: "Content credits",
		creditPersons: "People (cast and crew)",
		creditRole: "Role",
		creditDepartment: "Department",
		creditSongs: "Songs",
		creditArtist: "Artist",
		creditCopyright: "Copyright",

		contentTab: "Content",
		scenesTab: "Scenes",
		gridView: "Grid view",
		listView: "List view",
		sceneSearch: "Search scenes",
		sceneSearchHint: "Enter keywords to find scenes.",
		sceneSearchEmpty: "No scenes match this search.",
		sceneMatch: "Match",
		sceneMatchAll: "All words",
		sceneMatchAny: "Any word",
		sceneMatchHelp:
			"Separate words with spaces. Match all words or at least one across the scene title, keywords, summary and shot descriptions.",
		sceneSort: "Sort",
		sceneSortRelevance: "Relevance",
		sceneSortRecent: "Recently updated",
		sceneSortHelp:
			"The 0–100 relevance score compares results within the same search. Matching word count comes first, then weights for titles, keywords, summaries and shot descriptions. It is not a probability or AI confidence. Recently updated uses the content update time.",
		sceneRelevance: "Relevance {score}/100",
		sceneLanguage: "Analysis language",
		sceneLanguageAll: "All languages",
		sceneLanguageHelp:
			"Search saved scene analyses in the selected language. This does not translate the search words.",
		sceneLanguagesLoading: "Loading languages…",
		sceneLanguagesFailed: "Could not load analysis languages.",
		sceneLanguagesRetry: "Retry languages",
		thumbnailLoading: "Loading thumbnail…",
		thumbnailFileMissing: "MP4 file missing",
		thumbnailWebmFileMissing: "WebM file missing",
		updating: "Updating…",
		sceneLinkChanged:
			"This scene link no longer matches the saved content. Select a scene again.",
		sceneNavigationHelp:
			"Select a scene to view its details and seek the video. Without playback, selection changes the details only.",
		scenePage: "Page {page} of {pages} · {count} scenes",
		noSceneMatches: "No scenes match this search.",
		filterAll: "All",
		filterPlayback: "Playback metadata",
		filterMetadataOnly: "No playback metadata",
		playbackHelp:
			"HLS, DASH or MP4 metadata is present; availability is checked when playback starts.",
		noPlaybackMetadata: "No playback metadata",
		thumbnailUnavailable: "No thumbnail",
		previewUnavailable: "Preview unavailable",
		clearFilters: "Clear filters",
		range: "{start}–{end} of {count}",
		emptyFiltered: "No assets match these filters.",
		refresh: "Retry",
		recapture: "Register in library again",
		captureSuppressed:
			"This job was removed from the library during reset. Register it again to restore its library content.",
		editingDisabled: "Editing unavailable",
		sceneCount: "{count} scenes",
		subjectOverlay: "Show subject observations",
		subjectOverlayHint:
			"Observed positions within this shot, not tracking or bounding boxes.",
		globalMetadata: "Global metadata",
		sceneMetadata: "Scene metadata",
		currentScene: "Current scene",
		noCurrentScene: "No scene at the current playback position.",
		adOpportunity: "Ad Opportunity Score",
		adThreshold: "Highlight: Ad Score > 0.5",
		adReason: "Opportunity reason",
		dynamics: "Tension / pacing",
		settings: "Setting / atmosphere",
		characters: "Characters",
		objects: "Objects",
		adCategories: "IAB ad categories",
		unreported: "Not reported",
		timeline: "Scene timeline",
		zoom: "Timeline zoom",
		sceneOverlay: "Show scene overlay",
		automaticImport:
			"Analysis is imported automatically after encoding finishes.",
		omittedSubjects:
			"{count} out-of-shot subject observations were omitted. Original metadata is retained.",
		qcSnapshot: "QC / source snapshot (read-only)",
		qcSnapshotNotice:
			"Saved when this source was registered: up to 20 QC reports and 100 results per report. Dates belong to the original records. This is historical evidence, not a new measurement or playback verification.",
		playback: "Playback manifest",
		title: "Content Library",
		analysis: "AI Scene Analysis",
		loading: "Loading…",
		empty: "No content yet. Completed VOD jobs are registered automatically.",
		search: "Search titles and tags",
		archived: "Archived content",
		remove: "Remove from Library",
		removeAria: "Remove from Library: {title}",
		removeTitle: "Remove “{title}” from Library?",
		removeDescription:
			"The entry moves to Archived content and can be restored there. Cloud media, encoding jobs and clip history are kept.",
		restoreAria: "Restore to Library: {title}",
		restoreTitle: "Restore “{title}” to Library?",
		restoreDescription:
			"The entry returns to the active Library with its existing clips and history.",
		permissionDenied:
			"You do not have permission to change this Library entry.",
		active: "Active content",
		previous: "Previous",
		next: "Next",
		count: "{count} items",
		openJob: "Open source job",
		capture: "Import analysis",
		captureHint:
			"Import existing provider analysis and playback references. This does not start an encoding.",
		pending: "Analysis import queued",
		running: "Importing analysis…",
		ready: "Analysis imported",
		error: "Analysis import failed",
		retry: "Retry import",
		unavailable: "No analysis has been imported.",
		missingLocale: "No analysis is available for this language.",
		locale: "Analysis language",
		summary: "Summary",
		scenes: "Scenes",
		shots: "Shots",
		subjects: "Subjects",
		classification: "Classification",
		searchScenes: "Search scene titles, summaries and keywords",
		noScenes: "No matching scenes.",
		seek: "Seek to {seconds}s",
		raw: "Provider analysis (read-only)",
		noPlayback: "No playback source.",
		metadata: "Editorial metadata",
		contentTitle: "Title",
		description: "Description",
		tags: "Tags (comma-separated)",
		register: "Register in Library",
		save: "Save",
		saved: "Saved",
		archive: "Archive",
		restore: "Restore",
		conflict:
			"This content changed in another session. Reload the latest content before saving again.",
		reload: "Reload latest",
		linked: "Linked content",
		identity:
			"Source identity is unverified; this reference does not prove media equivalence.",
		newContent: "Create new content",
		destination: "Registration destination",
		registerSuccess: "Content registered",
	},
	nav: {
		contentLibrary: "Content Library",
		signedInAs: "{name} · {role}",
		brand: "bitovp",
		tagline: "encoding console",
		sectionQuality: "Quality control",
		fileQc: "File QC",
		sectionPlatform: "Platform",
		sectionLibrary: "Library",
		sectionSystem: "System",
		/** The below-`md` sheet: its heading, and its trigger's label. */
		menu: "Navigation",
		openMenu: "Open the navigation menu",
		dashboard: "Dashboard",
		vodJobs: "VOD Jobs",
		liveChannels: "Live Channels",
		pseudoLiveFeeds: "Pseudo-Live Feeds",
		vmafLab: "VMAF Lab",
		storage: "Storage",
		presets: "Presets",
		templates: "Templates",
		verification: "Verification",
		settings: "Settings",
		signOut: "Sign out",
		signingOut: "Signing out…",
		authDisabled: "Auth is disabled — this install is open to anyone.",
		// The ADMIN-only diagnostics section is hidden together with its heading below the required role.
		sectionDiagnostics: "Diagnostics",
		apiCoverage: "API coverage",
	},
	// The shared permission screen explains denied direct links. Role names match the session menu.
	permission: {
		title: "Permission required",
		body: "You do not have permission to view this screen. Ask an administrator for access.",
		roles: "Required role: {required} · Your role: {current}",
		checking: "Checking your permissions…",
		unverified:
			"Your permissions could not be confirmed. Reload the page or try again.",
		retry: "Retry",
		reauthenticationTitle: "Sign in required",
		reauthenticationBody:
			"Your session has expired or was revoked. Sign in again to continue.",
		reauthenticationAction: "Sign in again",
	},
	locale: {
		label: "Language",
		en: "English",
		ja: "日本語",
		description:
			"Applies to UI copy only. Bitmovin API values, resource ids and log output stay verbatim.",
	},
	login: {
		title: "Sign in",
		subtitle: "Enter the shared team password for this installation.",
		passwordLabel: "Team password",
		usersSubtitle: "Sign in with your email address and password.",
		userPasswordLabel: "Password",
		emailLabel: "Email",
		emailRequired: "Email is required",
		passwordRequired: "Password is required",
		submit: "Sign in",
		submitting: "Signing in…",
		failed: "Sign-in failed",
		notConfiguredTitle: "Authentication is not configured",
		notConfiguredBody: "This install cannot sign anyone in yet.",
		disabledTitle: "Authentication is disabled",
		disabledBody:
			"Authentication is not used in this environment. Restrict access to approved users at the network boundary.",
		continueToConsole: "Continue to the console",
	},
	setup: {
		title: "First-boot setup",
		subtitle:
			"This install has no users yet. Create the first ADMIN account with the one-time setup code from the server log.",
		codeLabel: "Setup code",
		codeHint:
			"Printed once to the server log — run: docker compose logs web | grep setup-code",
		codeRequired: "Setup code is required",
		emailLabel: "Admin email",
		emailRequired: "Email is required",
		displayNameLabel: "Display name",
		displayNameRequired: "Display name is required",
		passwordLabel: "Password (12+ characters)",
		passwordRequired: "Password is required",
		passwordTooShort: "At least 12 characters",
		submit: "Create admin and sign in",
		submitting: "Creating…",
		failed: "Setup failed",
	},
	rotate: {
		title: "Set a new password",
		subtitle:
			"Your temporary password must be replaced before this account can act. Pick a new password only you know.",
		currentLabel: "Current (temporary) password",
		currentRequired: "Current password is required",
		newLabel: "New password (12+ characters)",
		newRequired: "New password is required",
		newTooShort: "At least 12 characters",
		confirmLabel: "Repeat new password",
		confirmMismatch: "Passwords do not match",
		submit: "Change password",
		submitting: "Changing…",
		failed: "Password change failed",
	},
	operationAnalytics: {
		title: "Operation analytics",
		caption: "Live MoQ preview outcomes and first-frame times",
		collecting: "Collecting",
		paused: "Collection paused",
		collectionSettings: "Collection settings",
		loadFailed: "Could not load operation analytics.",
		period: "Live MoQ preview · Weeks start Monday in UTC",
		attempts: "Playback attempts",
		firstFrameTime: "Time to first frame",
		noFirstFrame: "No first-frame measurements in this period.",
		empty: "No recorded attempts in this period.",
		table: "Weekly MoQ playback data",
		week: "Week of (UTC)",
		partial: "In progress",
		started: "Starts",
		firstFrame: "First frames",
		failed: "Failed",
		canceled: "Canceled",
		unconfirmed: "Unconfirmed",
		pending: "Pending",
		share: "First-frame share",
		p50: "p50",
		p95: "p95",
		milliseconds: "{value} ms",
		shareNote: "The first-frame share excludes pending attempts.",
	},
	common: {
		resizeColumn: "Resize {name} column",
		accessAdminOnly:
			"This area is for administrators. Ask an admin if you need access.",
		cancel: "Cancel",
		close: "Close",
		confirm: "Confirm",
		copy: "Copy",
		copied: "Copied",
		delete: "Delete",
		edit: "Edit",
		loading: "Loading…",
		none: "None",
		refresh: "Refresh",
		retry: "Retry",
		save: "Save",
		saving: "Saving…",
		/** The sentence-ending glyph: JA uses 「。」, so it cannot be a JSX literal. */
		sentenceEnd: ".",
		unknown: "Unknown",
		unknownError: "unknown error",
		deleting: "Deleting…",
		deleteAria: "Delete {resource}",
		deleteAriaDisabled: "Delete {resource} (disabled)",
		renditionNumbered: "Rendition {n}",
		errorPrefix: "Error",
		name: "Name",
		fullName: "Full name",
		showAll: "Show all",
		status: "Status",
		created: "Created",
		duration: "Duration",
		progress: "Progress",
		actions: "Actions",
		labels: "Labels",
		region: "Region",
		clear: "Clear",
		select: "Select…",
		view: "View",
		provider: "Provider",
		requestFailed: "Request failed. Try again.",
	},
	customerError: {
		awsSyncError:
			"Could not sync the watch folder. Check the host connection and try again.",
		awsApprovalRequired:
			"Open the held upload and review its settings to continue.",
		awsChanged:
			"The rule changed after upload. Review the changes before resuming.",
		awsMissingOutput: "Choose a registered output location.",
		awsCycle:
			"A watch folder would process its own output. Use a different bucket or folder to break the loop.",
		tenantIpDenied:
			"This IP address is not allowed for this organization. Contact an administrator.",
		tenantChanged:
			"The organization changed. Reload this page before continuing.",
		tenantMembershipRequired:
			"Access to this organization is unavailable. Check your membership and permissions.",
		tenantIpInvalid: "Enter a valid IP address or CIDR on each line.",

		authNotConfigured:
			"Authentication setup is incomplete. Ask an administrator to review the sign-in method and authentication settings.",
		authProviderUnavailable:
			"This sign-in method is not available. Ask an administrator to choose a supported sign-in method.",
		authInvalidCredentials: "The email address or password is incorrect.",
		authPasswordExpired:
			"This temporary password has expired. Ask an administrator to issue a new one.",
		authRateLimited:
			"Too many sign-in attempts failed. Wait a moment and try again.",
		authBusy:
			"Too many sign-in attempts are being checked. Wait a few seconds and try again.",
		authPasswordRequired: "Enter your password.",
		authEmailRequired: "Enter your email address.",
		authCredentialsChanged:
			"Your credentials changed while sign-in was being checked. Try again with your current password.",
		authModeUnsupported:
			"This sign-in method cannot create a browser session. Ask an administrator to review the authentication settings.",
		authSetupRequired:
			"Initial administrator setup is required. Open Setup to create the first administrator account.",
		storageEndpointNotAllowed:
			"This storage endpoint is not allowed in the current deployment. Ask an administrator to review the storage endpoint allowlist before saving the credential.",
		vodClipCredentialInUse:
			"This storage credential is used by VOD clipping and cannot be deleted.",
		fileQcCredentialInUse:
			"An active File QC, remediation or publication job uses this storage credential.",
		storageBrowseUnsupported:
			"This credential cannot browse storage from this screen. Enter the bucket and object path manually, or choose a browsable storage credential.",
		resetCleanupUnconfirmed:
			"Data cannot be reset because cleanup of delivery resources from an earlier operation could not be confirmed. Contact your system administrator or support team.",
		resetProviderResourcesUnconfirmed:
			"Some cloud encoding resources may still be active. Check the listed encoding IDs in Bitmovin, stop any active resources, and try the data reset again.",
		resetLocalWorkActive:
			"A File QC job, VMAF measurement, or pseudo-live feed is still active. Finish or stop it from its page, then try the data reset again.",
		vmafMeasurementActive:
			"Wait for the VMAF measurement to finish before deleting it or its encoding job.",
		vmafReportRequired:
			"Keep this automatic QC report for delivery or retry. Check the encoding job before deleting the report.",
		watchS3HandoffPending:
			"Wait for the watch-folder job and its QC measurements to finish before deleting the rule or its history.",
		resetActiveWork:
			"Encoding or live processing is still active. Stop the active work, wait for it to finish stopping, and try the data reset again.",
		resetVodClippingRetained:
			"VOD job history is retained for Clipping API requests and their results.",
		resetStateChanged:
			"The system status changed before the data reset could start. Review the current status and try again.",
		resetAisaSnapshotRequired:
			"Some completed AI Scene Analysis jobs are waiting for automatic Content Library capture. Open the job to check progress, then return here. Reset remains blocked until capture finishes. Captured library data is kept when job history is reset.",
		resetLibraryEditingReferences:
			"{count} editing media and history records are protected. Content Library and its related credentials cannot be reset while these records exist. Clear Content Library from the selection to reset other data.",
		resetCmafOperationPending:
			"Review the pending CMAF operation in Settings → Encoding resources before resetting Bitmovin accounts.",
		jobLibraryEvidenceReferences:
			"This job is retained by Library source evidence and cannot be deleted.",
		streamKeyDuplicate: "Choose a different reserved key for each input.",
		streamKeyInUse:
			"The reserved key is in use. Choose another key or wait for the current live stream to end.",
		streamKeyReselect:
			"This key is unavailable. Check the account and select a key again.",
		streamKeyCheckPending:
			"The key status is unavailable. Check again in a moment.",
		liveNotStartable:
			"The channel is {status}. It can be started from CREATED, ERROR or STOPPED. Refresh the page and check its current state.",
		liveRunAlreadyActive:
			"This channel already has an active run. Open that run instead of starting another one.",
		liveNotStoppable:
			"The channel is {status}. Stop is available while it is RUNNING or ERROR. Refresh the page and check its current state.",
		liveStopHandoffMissing:
			"The previous stop request cannot be confirmed for this run. Refresh the page before trying again.",
		liveStopHandoffComplete:
			"The previous stop request is no longer in progress. Refresh the page and check the channel state.",
		liveNotRestartable:
			"The channel is {status}. Restart is available while it is RUNNING or ERROR. Refresh the page and check its current state.",
		liveRestartRequiresNewRun:
			"This run has ended and cannot be restarted. Choose Start channel to begin a new run.",
		liveStateChanged:
			"The channel changed while this request was being accepted. Refresh the page and try the appropriate action again.",
		liveNoEncoding:
			"This channel does not have an encoding for the requested action yet. Start the channel and wait for provisioning to finish.",
		liveCurrentRunMissing:
			"The current run could not be identified. Refresh the page; if the state does not recover, contact an administrator.",
		liveProviderEncodingMissing:
			"The current run has no encoder assigned yet. Wait for channel provisioning to finish and try again.",
		liveProviderTransitional:
			"The encoder has not reached RUNNING yet. Wait for the provider status to become RUNNING and try again.",
		liveProviderUnobserved:
			"The encoder status has not been confirmed yet. Wait for the next status check and try again.",
		liveProviderUnknown:
			"The encoder status cannot be confirmed right now. It is checked every 30 seconds; retry after a fresh reading, or stop the channel.",
		liveProviderTerminal:
			"The encoder for this run has ended. Choose Start channel to begin a new run.",
		liveDeploymentRestricted:
			"This channel's configuration is not allowed in the current deployment. Review its region and destinations before starting it.",
		liveTimeshiftRequiresRunning:
			"Timeshift can be reset while the channel is RUNNING. Its current state is {status}.",
		liveCueRequiresRunning:
			"An SCTE-35 cue can be sent while the channel is RUNNING. Its current state is {status}.",
		liveRequestConflict:
			"This request identifier is already assigned to different cue settings. Submit the intended cue with a new request identifier.",
		liveRequestAmbiguous:
			"The cue may already have been applied. Check the live-effect status before trying again.",
		liveRequestInProgress:
			"This cue request is already in progress. Wait for its result before trying again.",
		liveAccountMissing:
			"This channel no longer has a Bitmovin account attached. Attach the correct account before using live controls.",
		liveAccountMismatch:
			"The selected Bitmovin account does not belong to this channel. Refresh the page and select the channel's account.",
		liveRequiresRunning:
			"This operation is available while the channel is RUNNING. Its current state is {status}. Start the channel, confirm the input is connected, and try again.",
		liveIngestNotConnected:
			"The input is not CONNECTED yet. Wait for the Input state to become CONNECTED, then try again.",
		liveEncodingUnavailable:
			"The channel's encoding is not ready yet. Wait for channel provisioning to finish and try again.",
		liveAccountUnavailable:
			"The channel's Bitmovin account could not be found. Attach an available account before using live controls.",
		vmafNotRunning:
			"VMAF capture is available while the channel is RUNNING. Its current state is {status}.",
		vmafOutputUnreadable:
			"VMAF cannot read output {output} for rendition {rendition}. Use a readable object-storage destination for this capture.",
		vmafSegmentNumberRequired:
			"VMAF capture needs %number% in rendition {rendition}'s segment filename to determine segment order. Encoding with this filename is still available.",
		vmafFeederRequired:
			"VMAF capture requires one confirmed looping file feed for this airing. Check the source version and feed history before retrying.",
		vmafFirstSegmentPending:
			"Not every capture target has current segments yet. Check the input and output, wait briefly, then try again.",
		vmafReadinessUnobservable:
			"Capture readiness could not be verified. Check output settings and read access, then try again.",
		channelStopBeforeDelete:
			"The channel is {status}. Stop it first, then delete it after the stop completes.",
		channelVmafInProgress:
			"This channel's VMAF measurement is {status}. Wait for it to finish before deleting the channel.",
		channelStateChanged:
			"The channel changed while the request was being processed. Refresh the page, confirm its current state, and try again.",
		runtimeCapBeforeProgramEnd:
			"The maximum run time ends before the scheduled programme. Extend the maximum run time beyond the programme end.",
		feederLimitReached:
			"Up to {limit} file inputs can run at once ({current} now). Stop an unused input, wait for shutdown to complete, and try again.",
		feederChannelOccupied:
			"Another file input is active on this channel. Stage the new input as a switch, or stop the current input first.",
		feederSwitchRequiresActive:
			"There is no active file input to switch from. Start this as a normal file input instead.",
		feederChannelNotReady:
			"The channel is {status}. A file input can start while the channel is PROVISIONING or RUNNING.",
		feederRunMissing:
			"The current run cannot be found. Start the channel and wait for its run to be created, then try again.",
		feederStopNotNeeded:
			"The file input has already ended (status: {status}). Refresh the page to confirm its current state.",
		feederStopBeforeDelete:
			"Stop the file input before deleting it. Refresh after the stop completes, then delete it again.",
		feederShutdownPending:
			"The file input shutdown has not been confirmed yet. Wait briefly, refresh the page, and delete it after shutdown completes.",
		feederStateChanged:
			"The file-input session changed while the request was being processed. Refresh the page, confirm its current state, and try again.",
		feederChannelNotFound:
			"The selected channel no longer exists. Refresh the channel list and choose an available channel.",
		feederSourceCredentialMissing:
			"The selected storage credential is no longer available. Select or create a credential that can read the source file.",
		feederSrtCredentialInvalid:
			"The selected SRT passphrase credential is unavailable or has the wrong type. Select an SRT passphrase credential and try again.",
		feederSourceUnreadable:
			"The source file cannot be read. Check the storage credential, bucket, object path and read permission, then try again.",
		scheduleLeadTimeTooShort:
			"The air time does not leave the required {seconds} seconds for channel startup. Move the air time later or choose an earlier start time.",
		scheduleFireTimeNotFuture:
			"Choose a scheduled time in the future, then arm the schedule action again.",
		scheduleOutsideRunWindow:
			"This schedule action is after the channel's maximum run time. Move it earlier or extend the maximum run time.",
		scheduleContentNotFound:
			"The selected insertable content is not available on the current encoding. Refresh the content list and select it again.",
		scheduleContentNotReady:
			"The selected insertable content is {status}. Wait until it is READY, refresh the content list, and try again.",
		scheduleNotCancellable:
			"This schedule action is already {status} and cannot be cancelled. Refresh the schedule to see its latest state.",
		contentRequestConflict:
			"This request identifier belongs to different insertable-content settings. Submit the intended insertion with a new request identifier.",
		contentStateChanged:
			"The current run or encoder changed before the insertion was accepted. Refresh the page, confirm the channel is RUNNING and the input is CONNECTED, then try again.",
		contentRequestBlocked:
			"This content-insertion request cannot be started yet. Check the current insertion in the schedule, then retry or use a new request identifier.",
		contentInsertNotActive:
			"No inserted content is currently playing, so no stop is needed. Refresh the scheduled insertions to confirm their current state.",
		contentReservationNotCancellable:
			"This scheduled insertion can no longer be cancelled. Refresh the scheduled insertions to see its latest state.",
		// C36 (WP-A2): the slate compatibility preflight.
		slateIncompatible:
			"This clip does not match the live stream. Bitmovin would register it as READY and the insertion would fail at air time. Choose a clip whose frame rate, audio sample rate and other attributes match the ingest.",
		slateUnsupportedImage:
			"The still-image slate could not be registered. Use a JPG or PNG and set a display duration when inserting.",
		slateUninspected:
			"The clip is still being inspected. Wait for the compatibility check to finish, then register again.",
		slateSourceUnsupported:
			"This storage credential cannot serve insertable content. Pick a file in S3, S3-compatible, GCS (HMAC) or Azure Blob storage.",
		alertChannelNotFound:
			"The selected channel no longer exists. Return to the channel list and choose an available channel before adding the rule.",
		alertAlreadyResolved:
			"This alert has already been resolved. Refresh the page to see its latest state.",
	},
	nextAction: {
		outputUnknownTitle: "Check output delivery",
		outputUnknownBody:
			"Output updates are unconfirmed. Check the output monitor for details.",
		goOutput: "Check output",
		regionLabel: "Next action",
		startEncoderTitle: "Start the channel",
		startEncoderBody:
			"Nothing is running yet. Starting boots an encoder instance, which then waits for your input to connect. Startup time varies by region and configuration.",
		recoverTitle: "Review the previous run's status",
		recoverBody:
			"Review diagnostics, the end reason and the encoder state before choosing the next action.",
		bootTitle: "Starting",
		bootBody: "Startup time varies by region and configuration.",
		stoppingTitle: "Stopping — nothing to do",
		stoppingBody:
			"The encoder is shutting down. The step log below shows the stop steps; the channel becomes STOPPED when they finish.",
		connectInputTitle: "Connect your input",
		connectInputBody:
			"The encoder is up and waiting. Until an input binds there is no output timeline, so a slate insert would render nothing — start a feeder or point your encoder at the ingest URL.",
		outputTitle: "Waiting for the first segments",
		outputBody:
			"Input is connected. The origin check is waiting for the first media segment.",
		alertsTitle: "An alert is open",
		alertsBody:
			"The channel is live but a rule is firing. Review it before anything else — resolve it or stop the channel.",
		alertsUnknownTitle: "Alert state could not be read",
		alertsUnknownBody:
			"The alert list did not load, so nobody can say this channel is healthy — a failed read is not zero alerts. Open the alerts card, retry, and check that the app can reach its own API before treating the channel as monitored.",
		// A failed provider status read leaves the encoder state unconfirmed.
		providerUnknownTitle: "Bitmovin encoder status unconfirmed",
		providerUnknownBody:
			"Bitmovin has not confirmed this run's encoder status yet, or the latest check failed, so do not treat the channel as on air. It is checked again every 30 s. Stop remains available; wait for a fresh reading before other live actions.",
		onAirTitle: "On air",
		onAirBody:
			"Input is connected, output is advancing, and no alerts are open.",
		startNewRunTitle: "Start a new run",
		startNewRunBody:
			"This channel's last run has ended — its encoding is finished and cannot be restarted (that is Bitmovin's model, not a fault). Starting begins a NEW run: a fresh encoder, the same channel, its schedules and rules intact.",
		scheduledTitle: "The schedule will act",
		scheduledBody:
			"An armed schedule row will fire on its own. You do not have to start anything by hand.",
		idleTitle: "Nothing to do",
		idleBody:
			"The channel is not running and nothing is armed. Start the channel, or schedule an action.",
		goFeeders: "Feeders",
		goSchedule: "Schedule",
		goAlerts: "Alerts",
		goManifests: "Manifests",
		goSteps: "Step log",
	},
	/**
	 * : the six body LAYERS, in operator order. Each heading is a
	 * landmark; each lead line says why the layer exists, so the order is
	 * legible rather than merely imposed.
	 */
	liveLayer: {
		// Name each section by its operational concept; explain its contents beside the heading.
		operations: "Channel state",
		operationsLead: "Alerts, manifests and slate reservations",
		operationsHelp:
			"Check alerts, playback links and slate reservations here. Current readings are in Delivery status above.",
		programme: "Programme",
		programmeLead: "Programme schedule, content insertion and emergency stop.",
		input: "Input & pseudo-live",
		inputLead: "Where the feed comes from, and what is pushing it.",
		delivery: "Output & delivery",
		deliveryLead: "DVR, DNS, VOD after the broadcast and VMAF quality capture",
		deliveryHelp:
			"Covers output groups and manifests, DVR, VOD after the broadcast and VMAF quality reports.",
		diagnostics: "Diagnostics & history",
		diagnosticsLead:
			"Raw telemetry, past runs, and the settings you change once.",
		danger: "Danger zone",
		dangerLead: "Irreversible. Nothing here is part of running a broadcast.",
	},
	// Section help distinguishes input state, output monitoring, slate insertion, file inputs,
	// and automatic stops using operator outcomes rather than API constraints.
	liveHelp: {
		ingest:
			"The address and stream key your encoder connects to over RTMP or SRT. The direction (push, listener or caller) comes from the input settings. Once video arrives here, the input and encoder state shows it as received.",
		heartbeat:
			"Every 30 seconds the encoder's own input and encoding statistics are collected and shown here. This does not confirm output updates or viewer playback — see Output monitoring for that.",
		origin:
			"Reads the HLS media playlists at the output destination and shows segment updates, ENDLIST and live-edge delay. This is a separate check from the channel state and from the input and encoder state, and it does not prove viewer playback.",
		schedule:
			"Reservations that start or stop the channel, or insert a slate, at a set time. Reserved, requested, accepted by the provider and confirmed on media are shown as separate states. A late stop still runs; a start or slate that is too late is marked not run.",
		slate:
			"Reservations of insertable content (a slate) that overrides the program. Reserved does not mean currently inserted. This is not AWS MediaLive's input switch, static image overlay or input-loss slate: it neither switches inputs nor overlays a still image.",
		insertion:
			"Register the content to insert here. Set a timed insertion in Schedule actions below.",
		insertionStop:
			"Stop content inserted via Schedule actions right now. This does not touch the reservation list.",
		feeders:
			"Repeatedly sends a stored MP4 and uses it as input to a live channel. It is not an AWS Elemental MediaLive Input resource.",
		runtimeCap:
			"A safety stop. Once the channel has been running for this many minutes it stops automatically, measured from the moment it was seen running. It can stop before the planned end of the program, and billing continues until the stop completes.",
		liveToVod:
			"After the broadcast, builds VOD manifests from the live output. It reuses the segments written during the broadcast, so it is not the same as an AWS Archive output group, which records a separate archive.",
	},
	// Live-specific wizard keys use AWS MediaLive vocabulary without renaming shared VOD labels.
	liveMirror: {
		privateConflict:
			"A private mirror also receives a public write. Change its source access or choose a different destination.",
		accessOverlap:
			"Two outputs with different access may write to the same S3 object. Separate their paths or match their access.",
		unresolved:
			"The mirror destinations could not be verified. Check the output settings.",
		title: "Storage mirror",
		enable: "Also deliver to storage",
		help: "Copies segments and manifests at their original paths. For each S3 mirror, choose private access or inherit each source grant.",
		access: "S3 mirror access",
		choose: "Choose access",
		private: "Private",
		inherit: "Inherit from each source",
		confirmTarget: "Confirm destination",
		effective: "Effective access · {access}",
		review: "Review the destination and access for {keys} before continuing.",
		invalidDraft:
			"The saved mirror list is incomplete or has conflicting keys. Re-enter all mirror destinations.",
		restart: "Reset mirror list",
		details: "S3 access by destination",
		copy: "Copy",
		direct: "Direct",
		confirm: "I confirm public read access for the listed S3 mirror writes.",
		paused:
			"Live draft restore and autosave are paused. Stored drafts are unchanged.",
		unsupported:
			"Choose a storage destination for the mirror, not MSL or a delivery server.",
		sameDestination:
			"Choose a different storage credential or bucket from the primary destination.",
		unavailable: "Mirror credential unavailable — select a storage credential.",
	},
	liveArchive: {
		title: "MP4 archive",
		recordingRun: "Recording run",
		runUnavailable:
			"The recording path for this run could not be verified. Check the path you recorded at shutdown in Storage.",
		enable: "Save an MP4 archive",
		help: "Save one existing H.264 video and AAC audio together, alongside live delivery. No separate encoding is created. Storage outputs only; not Akamai MSL.",
		requiresStreams: "Add an H.264 video and AAC audio in Encodes first.",
		video: "Video",
		audio: "AAC audio",
		selectStream: "Select a stream",
		unavailableStream: "Selected stream is unavailable — select again",
		unavailableDestination: "Selected storage is unavailable — select again",
		destination: "Archive destination",
		separateStorage: "Separate storage output",
		originStorage: "Existing primary storage output",
		mirrorStorage: "Existing mirror storage output",
		credential: "Credential",
		bucket: "Bucket / container",
		path: "Archive path",
		pathHelp:
			"The first airing uses this path; later airings add a run prefix. Choose a unique path when duplicating a channel. Storage delivery mirrors also receive the archive, except its own destination. An MSL delivery mirror is incompatible.",
		filename: "Filename",
		access: "Archive access",
		private: "Request private access (default)",
		publicRead: "Allow public read",
		destinationDefault: "Use destination default (no permission specified)",
		verifyAfterStop:
			"After stopping, download and check the file and audio/video duration. Private requests PRIVATE; verify that bucket policies or other settings do not grant public access. The destination default may be public. This is not a live playback URL. Delivery checks alone do not verify the archive or whole plan.",
	},
	liveRendition: {
		inputPosition: "Input track position",
		inputPositionHint:
			"Zero-based source track index. Leave unset for video 0 or audio 1.",
		inputPath: "Input path",
		inputPathHint: "Leave unset to use the input protocol's default path.",
		outputPath: "Media output subdirectory",
		outputPathHint:
			"Replaces the complete automatic media subdirectory. Give each container a separate folder; / selects the output root.",
		segmentNaming: "Segment filename pattern",
		segmentNamingHint:
			"Use a flat filename containing %number%. Leave unset for automatic naming; the container determines the media format.",
		segmentTemplate: "Segment naming template",
		segmentTemplateHint:
			"Use %number% with {rand_chars:8} for a new prefix on restart, or {segment_rand_chars:8} per segment. Choose a pattern or a template.",
		initName: "Init segment filename",
		storageRequired:
			"Custom media filenames and paths are available for storage outputs. MSL and Live Media Ingest use their delivery settings.",
		ownContainerRequired:
			"Enable this audio rendition's own container to customize its media files.",
		clearMediaSettings: "Reset media filenames and path",
		conflictingNaming:
			"Choose either a segment filename pattern or a naming template.",
		invalidSegmentName:
			"Use a flat segment filename with %number% or a per-segment random template, without directory or URL characters.",
		initRequiresFmp4:
			"The custom init filename requires an fMP4 container. Restore fMP4 or reset the media settings.",
		invalidInitName:
			"Use a flat init filename without directory or URL characters.",
		invalidOutputPath:
			"Use an output subdirectory without parent traversal, encoded paths, whitespace or URL characters.",
		sharedFolder:
			"Give each Live media container a separate output folder; this path overlaps another rendition.",
	},
	moqReadiness: {
		checking: "Checking MoQ preview settings…",
		ready: "MoQ preview configured",
		"publisher-only": "Publishing only",
		"needs-configuration": "MoQ preview needs configuration",
		"binding-unverified": "MoQ preview unconfirmed for the existing output",
		unavailable: "MoQ preview settings could not be checked",
		advisory: "Relay connectivity and playback are checked after starting.",
		recheck: "Check again",
		"credential-unavailable": "Verify the MoQ relay credential.",
		"namespace-unsupported": "Preview requires a single namespace component.",
		"subscriber-url-missing": "Set a subscriber URL to enable preview.",
		"subscriber-url-invalid": "Set a valid HTTPS subscriber URL.",
		"subscribe-only-required": "Use a separate subscribe-only URL.",
		"subscriber-expired":
			"Renew the Cloudflare subscriber token. Its configured expiry has passed.",
		"subscriber-draft-mismatch":
			"Use a Cloudflare subscriber endpoint on the plan’s MoQT draft.",
		"player-license-unavailable": "Verify your organization’s Player license.",
		"player-bundle-unavailable": "Verify the Player Web X bundle.",
	},
	liveOrigin: {
		saveFailed: "Could not save playback URLs.",
		title: "Origin playback URLs",
		hls: "HLS playback URL",
		dash: "DASH playback URL",
		urlHint:
			"Enter a public HTTPS playback URL without credentials, query parameters, or a fragment.",
		standardOnly: "Origin playback URLs require a standard HLS or DASH preview",
		changed:
			"Playback URLs have changed. Reopen the editor to use the latest values.",
	},
	liveWizard: {
		moqDraft: "MoQT draft",
		moqNamespace: "Track namespace",
		moqNamespaceHelp: "Enter one namespace component per line.",
		moqCatalog: "MoQ publishes a catalog through the relay.",
		outputWidth: "Width (px)",
		outputWidthHint:
			"Blank inherits the input aspect ratio; specifying both dimensions fixes the output size. A single dimension is judged for Live HD at 16:9.",
		customLiveNotice: "This configuration will use Custom Live.",
		liveService: "Live service",
		liveAutomatic: "Automatic (Live HD or Custom Live)",
		liveChannel: "24/7 live channel",
		channelNotice:
			"Requires a plan with 24/7 channels. Charges may continue until stopped. Running channels count toward both the channel limit and the live encoding limit.",
		customLiveExplanation:
			"Custom Live billing applies for the following reasons.",
		customMissingFps:
			"The output frame rate is unspecified. Set a frame rate to check Live HD eligibility.",
		customCodec: "Codec {actual} is outside Live HD (H264 / AAC).",
		customOutputProtocol: "The selected output protocol uses Custom Live.",
		customInputProtocol:
			"Live HD support is not confirmed for {actual}; supported inputs are RTMP, redundant RTMP and SRT.",
		customInput:
			"{actual} depends on the input or is not fixed; Live HD compatibility cannot be confirmed.",
		customVideoCount: "Video streams: {actual}; Live HD allows up to {limit}.",
		customHdCount: "HD video streams: {actual}; Live HD allows up to {limit}.",
		customLongEdge: "Video long edge: {actual}px; Live HD limit {limit}px.",
		customShortEdge: "Video short edge: {actual}px; Live HD limit {limit}px.",
		customFps: "Frame rate: {actual}fps; Live HD limit {limit}fps.",
		customVideoBitrate:
			"Video bitrate: {actual}bps; Live HD limit {limit}bps per stream.",
		customPixels: "Combined video pixels: {actual}; Live HD limit {limit}.",
		customTotalBitrate:
			"Combined video bitrate: {actual}bps; Live HD limit {limit}bps.",
		customAudioCount: "Audio streams: {actual}; Live HD allows up to {limit}.",
		customAudioBitrate: "Audio bitrate: {actual}bps; Live HD limit {limit}bps.",
		customSampleRate: "Audio sample rate: {actual}Hz; Live HD limit {limit}Hz.",
		customChannels: "Audio channels: {actual}; Live HD allows up to {limit}.",
		customMode:
			"Encoding mode {actual} is outside Live HD single-pass encoding.",
		customPreset: "Preset {actual} is outside the Live HD preset range.",
		customManifests:
			"Output manifests: {actual}; Live HD allows up to {limit}.",
		stepScheduleActions: "Schedule",
		presetRetained:
			"This saved preset is outside the Live choices. It is kept until you select another preset; validation still applies.",
	},
	/**
	 * : the in-page navigation over those layers — a rail in the right
	 * margin at `xl`, the same list behind a "Jump to" button below it.
	 */
	liveNav: {
		regionLabel: "Sections",
		jumpTo: "Jump to",
		jumpToClose: "Close",
	},
	/**
	 * : the page's one polite live region. Everything here is spoken
	 * only on a CHANGE — never on a poll that measured the same thing again —
	 * so each string reads as an event, not as a status label.
	 */
	liveAnnounce: {
		ingestConnected: "Ingest connected.",
		ingestDisconnected: "Ingest disconnected.",
		heartbeatFresh: "Heartbeat is current again.",
		heartbeatStale: "Heartbeat has gone stale.",
		alertOpened: "An alert opened — {count} open.",
		alertResolved: "An alert resolved — {count} open.",
		scheduleArmed: "Scheduled: {action} at {time}.",
		scheduleCancelled: "Schedule cancelled.",
	},
	status: {
		regionLabel: "Channel status",
		ingest: "Ingest",
		ingestConnected: "Connected",
		playable: "Preview links",
		never: "never",
		unknown: "unknown",
		awaitingData: "Waiting for data",
		none: "None",
		clockSkew: "clock skew",
		secondsAgo: "{seconds}s ago",
		summaryNextFire: "next {action} {time}",
		summaryNoneArmed: "none armed",
		summaryFeeders: "{count} running",
		summaryRenditions: "{count} renditions",
		summaryOpenAlerts: "{count} open",
		summaryStepsDone: "{done}/{total} done",
		summaryStreams: "{count} streams",
		summaryLinks: "{count} links",
		// A failed read must remain distinct from an empty or zero result.
		summaryUnavailable: "could not be read",
		readUnavailable:
			"This could not be read, so it is not the same as “nothing”. Retry, and check that the app can reach its own API — anything shown below is the last successful read.",
		// Show the next scheduled event and elapsed or remaining run time in the header.
		nextEvent: "Next event",
		nextEventIn: "{action} in {countdown}",
		// An armed row past its fireAt is evidence the sweep is not running,
		// not a row about to fire — the same reading `overdueArmedCount` uses.
		nextEventOverdue: "{action} overdue by {countdown}",
		nextEventSlate: "slate {seconds}s",
		runtime: "Encoder runtime",
		runtimeElapsed: "{elapsed} elapsed",
		runtimeRemaining: "{elapsed} elapsed · {remaining} left",
		runtimeCapReached: "{elapsed} elapsed · cap reached",
		// The POST-MORTEM figure, frozen at the stop. Past tense on purpose:
		// nothing about it is still running.
		summaryResolvedAlerts: "{count} resolved",
	},
	notFound: {
		title: "Page not found",
		body: "The address is wrong, or the thing it pointed at was deleted. Encoding jobs and reports are removable, and a link to one that is gone lands here.",
		backToDashboard: "Back to the dashboard",
	},
	dashboard: {
		accountUnavailable: "Account unavailable",
		setupEyebrow: "Getting started",
		setupHeading: "Create your first encoding",
		setupIntro:
			"Register your account and an output destination, then choose VOD or Live. Your next step is highlighted below.",
		setupAccount: "Register a Bitmovin account",
		setupAccountDescription:
			"Add your Bitmovin API key and choose the default region and encoder version.",
		setupOutput: "Register an output destination",
		setupOutputDescription:
			"Add storage credentials for encoded video and manifests. A public HTTPS video can be used as a VOD input without input credentials.",
		setupEncode: "Create a VOD job or Live channel",
		setupEncodeDescription:
			"VOD encodes an existing video file. Live receives an incoming stream. The wizard guides you through input, ladder, and delivery settings.",
		setupAddAccount: "Add Bitmovin account",
		setupAddOutput: "Register output destination",
		setupManageOutputs: "Manage output destinations",
		setupCreateVod: "Create VOD job",
		setupCreateLive: "Create Live channel",
		setupRegistered: "Registered",
		setupNext: "Next step",
		setupAskAdministrator: "Ask an administrator to register this.",
		setupAskOperator:
			"Ask an operator or administrator to create the first job or channel.",
		setupPrepareFirst:
			"Register an account and an output destination to continue.",
		setupLiveOnly:
			"This destination supports Live. Register a VOD output destination to create a VOD job.",
		setupUsageNote:
			"Once an account is registered, you can view its usage here, including encodings run outside this application.",
		setupLoading: "Checking your workspace…",
		setupLoadFailed: "Could not check your setup progress.",
		setupPermissionsLoading: "Checking your permissions…",
		setupPermissionsFailed: "Could not check your permissions.",
		allPanelsHidden: "All dashboard panels are hidden.",

		heading: "Dashboard",
		panelsButton: "Panels",
		panelsHint:
			"Choose which panels to show. This preference is saved in this browser.",
		panelsUsage: "Usage",
		panelsReset: "Show all panels",
		trends: "Trends",
		loadFailed: "Could not load the overview:",
	},
	insights: {
		encodedVolume: "Encoded data per day (GiB)",
		egressVolume: "Egress per day (GiB)",
		statisticsNote:
			"Based on the selected account and period, including usage outside this application.",

		clear: "Clear",
		codecs: "Codecs",
		containers: "Containers",
		drm: "DRM",
		formatMix: "Delivery format mix (recent finished jobs)",
		jobsByDay: "Jobs per day (14 days)",
		liveAirtime: "Live airtime per channel (7 days)",
		minutesByDay: "Pipeline minutes per day (wall-clock, 14 days)",
		moreChannels:
			"+{count} channel(s) not shown — the chart caps at the top 10 by airtime.",
		noFinishedJobs: "No finished jobs yet.",
		noJobsYet: "No jobs in the window yet.",
		noLiveRuns: "No live runs in the window.",
		seriesCanceled: "Canceled",
		seriesError: "Error",
		seriesFinished: "Finished",
		seriesMinutes: "Minutes",
		seriesOther: "In progress / other",
		unparsedPlans:
			"{count} stored plan(s) no longer parse and are excluded from the format mix — counted, not silently dropped.",
	},
	jobs: {
		stepCount: "{done}/{total} steps",
		stageSource: "Webhook stage",
		downloadStage: "Input file download",
		analysisStage: "Input file analysis",
		generalAnalysisStage: "Analysis",
		perTitleStage: "Per-Title analysis",
		encodeStage: "Encoding",
		muxingStage: "Progressive Muxing",
		encoderPoll: "Last poll",
		noEncoderObservation: "Awaiting encoder progress",
		progressCoverage:
			"Progress webhooks registered for {active}/{total} encodings",
		progressRegistered: "Progress webhook registered",
		progressNotRegistered: "Progress webhook unregistered",
		lastWebhook: "Last webhook",
		notReceived: "None received",
		manifestNotification: "Manifest",
		encoderProgress: "Encoder progress",
		encoderProgressHelp:
			"Webhook percentages describe individual stages. Polling checks the overall encoding progress with Bitmovin. Job steps include other tasks, such as preparing outputs.",
		encoderHistory: "Encoder history",
		awaitingQcDeletionBlocked:
			"Wait for the QC decision before deleting this job.",
		columns: "Columns",
		title: "VOD Jobs",
		importWorkOrders: "Import work orders",
		newJob: "New VOD Job",
		// QC gate column + filter .
		qc: "QC",
		qcPass: "Pass",
		qcFail: "Failure",
		filterByLabel: "Filter by label…",
		selectAllLoaded: "Select all loaded jobs",
		loadFailed: "Failed to load jobs.",
		label: "Label",
		all: "All",
		deleteConfirmMany:
			"Removes each job, its VMAF reports and local snapshots. The Bitmovin encodings (if any) are left untouched. This cannot be undone.",
		deleteConfirmOne:
			"Removes the job, its VMAF reports and local snapshots. The Bitmovin encoding (if any) is left untouched. This cannot be undone.",
		rerunning: "Re-running…",
		rerunSelected: "Re-run selected",
		noActiveInSelection: "Selection contains no queued or running jobs",
		noTerminalInSelection:
			"Selection contains no terminal jobs — cancel them first",
		rerunFailed: "Re-run failed",
		rerunUnconfirmed:
			"The new job was created, but queue delivery is unconfirmed. Check the job before starting another run.",
		cancelFailed: "Cancel failed",
		bulkDeleteFailed: "Bulk delete failed",
		deleteFailed: "Delete failed",
		noMatches: "No jobs match the current filters.",
		emptyHint: "No jobs yet — start one with “New VOD Job”.",
		loadMore: "Load more",
		statusDraft: "Draft",
		statusQueued: "Queued",
		statusRunning: "Running",
		statusAwaitingQc: "Awaiting quality check",
		statusFinished: "Finished",
		statusError: "Failed",
		statusCanceled: "Cancelled",
		statusQcFailed: "Quality check failed",
		providerFailure:
			"The encoding failed. Review the technical details before running it again.",
		technicalDetails: "Technical details",
		providerFailureDetail: "Provider error details",
	},
	livePreview: {
		observations: "Browser observations",
		hls: "Origin · complete HLS segments",
		variant: "First HLS variant · complete segments",
		audio: "HLS audio · complete segments",
		dash: "Origin · DASH MPD",
		playerEvent: "Last player event",
		lastAdvanced: "Last advance",
		fetched: "Fetched",
		unchangedSince: "Unchanged since",
		staticMpd: "Static MPD",
		final: "Final manifest",
		readFailed: "Read failed",
		playing: "Playing",
		waiting: "Buffering",
		stalled: "Download stalled",
		paused: "Paused",
		ended: "Ended",
		error: "Playback error",
	},
	playback: {
		skipToDetail: "Skip to job detail",
		railLabel: "Playback and manifests",
		/** Why a manifest has no playable URL (PublicUrlReason, one key per case). */
		whyNoUrl: "No playable URL",
		enlarge: "Enlarge",
		previewTitle: "Playback preview",
		retry: "Retry playback",
		mp4FileMissing: "MP4 file is missing from storage.",
		webmFileMissing: "WebM file is missing from storage.",
		accessDenied:
			"Access to the output was denied (401/403). For private outputs, check playback URL authentication and read permissions.",
		storageAccessDenied:
			"Storage denied access to this MP4. Check the storage credential and read permissions.",
		previewWhileRunning: "Encoding still running — just-in-time manifest",
		previewWaitingForOutput:
			"Playback waits until video output is confirmed; it starts automatically once segments are seen.",
		previewPlayNow: "Play now",
		previewAfterFinish:
			"Playback preview appears here once the encoding has finished.",
		initialManifestTimeout:
			"Initial playback readiness could not be confirmed within the wait period. Check the input feed and publication buffer, then retry playback.",
		waitingForFirstSegment:
			"Waiting for the channel's first segment — the manifest is not published until the encoder writes one (attempt {attempt}).",
		recovering:
			"Playback is interrupted. Shaka Player is retrying automatically. This notice clears when delivery recovers.",
		recoveryStalled:
			"Playback has not recovered after 60 seconds. Shaka Player is still retrying; check the delivery path and the playback prerequisites below.",
		hlsUnsupported:
			"HLS playback is not supported by this browser (neither hls.js nor native HLS is available).",
		dashUnsupported: "DASH playback is not supported by this browser.",
		corsCheckTitle: "Playback prerequisites",
		corsOk:
			"The bucket's CORS rules allow this page and expose the range headers, so CORS is not the cause.",
		corsNoRules:
			"The bucket has no CORS configuration. A player fetches manifests and segments with XHR, so the bucket must allow this page's origin — public-read alone is not enough.",
		corsOriginNotAllowed:
			"No CORS rule allows {origin} for GET, so the browser blocks every fetch before playback starts.",
		corsRangeHeaderNotAllowed:
			"The CORS rules do not allow the Range request header. A player that requests byte ranges is preflighted, and the bucket rejects the preflight.",
		corsMissingExposeHeaders:
			"The CORS rules do not expose {headers}. Player requirements differ, so this check cannot rule the headers out. Add them to Access-Control-Expose-Headers, then verify the manifest and segment requests in the browser network log.",
		corsMissingExposeHeadersAdvisory:
			"The CORS rules do not expose {headers}. The open-source HLS preview does not treat this as causal: its hls.js path plays without those exposed headers. This is advisory and is not identified as the cause of this failure.",
		corsDeclaredBase:
			"This bucket has a public base URL declared on its credential, so playback goes through that host. This check reads the origin bucket's CORS rules, and it cannot tell whether the declared host is a CDN in front of the bucket — in which case those rules are not the ones the player is subject to — or the bucket's own address, in which case they are exactly right. Rather than guess, no verdict is given. If the declared host is the bucket itself, this bucket's CORS rules ARE the ones to check; if it is a CDN or custom domain, check CORS there.",
		corsUnknownDriver:
			"This provider's CORS configuration cannot be read yet, so CORS is neither confirmed nor ruled out.",
		corsUnknownForbidden:
			"The credential is not allowed to read the bucket's CORS configuration (s3:GetBucketCORS), so CORS is neither confirmed nor ruled out.",
		corsUnknownNoBucket:
			"This output is not served over HTTP, so it has no CORS configuration.",
		licenseDomainRefused:
			"Player licence: this domain is not authorised for the configured Bitmovin Player key. Register this host in the Bitmovin dashboard, or switch back to hls.js / Shaka Player (default).",
		corsCheckFailed: "Could not check the bucket's CORS configuration.",
		reasonNoCredential:
			"The credential this output writes through is not available, so its public host is unknown.",
		reasonNotPublic:
			"The plan does not request a public-read ACL. Anonymous access depends on the storage or CDN policy.",
		anonymousHlsCheck: "Check anonymous HLS access",
		anonymousHlsChecking: "Checking HLS access…",
		anonymousHlsChecked: "Sampled HLS playlists read anonymously at {time}.",
		anonymousHlsUnconfirmed:
			"This browser could not verify anonymous access to HLS playlists with segments.",
		reasonAzureNoAcl:
			"Azure has no per-blob ACL: anonymous access is a container setting, so the plan cannot say the container is public. Declare its public base URL on the credential.",
		reasonOciCompatAuth:
			"OCI's S3-compatibility endpoint requires authentication even for publicly readable objects. Declare the public base URL (native API path or a Pre-Authenticated Request) on the credential.",
		reasonSftpNoHttp:
			"SFTP outputs are not served over HTTP — copy the path into whatever origin fronts them.",
		reasonNoBuckets:
			"This credential holds no HTTP-addressable buckets, so no playback URL exists.",
		reasonMissingConfig:
			"The credential carries no {field}, which its public URL is built from.",
		reasonBadBaseUrl:
			"The public base URL declared for {bucket} is not usable. It must be an absolute http(s) URL with no query or fragment.",
		reasonInsecureEndpoint:
			"This output is served over http, not https — the browser blocks it as mixed content. Front the bucket with TLS and declare that base URL on the credential.",
		reasonMslEdgeUrlNotConfigured:
			"This Akamai MSL credential has no delivery edge base URL, so no playback link can be built. Register the Akamai edge base URL on the credential.",
		openCredentialSettings: "Open credentials",
	},
	jobDetail: {
		uploadFailed: "Could not upload “{file}”",
		outputFailed: "Could not upload the output file",
		checkS3Output:
			"Check the output path and write permissions on your S3-compatible storage.",
		checkOutput: "Check the output path and write permissions on your storage.",
		encodingFailed: "Encoding failed",
		jobFailed: "Job failed",
		standaloneAnalysisComplete: "Analysis complete",
		standaloneAnalysisPaused: "Paused in this release",
		standaloneAnalysisJson: "Analysis JSON",
		standaloneClipGeneration: "Clip generation",
		standaloneClipsComplete: "Complete",
		standaloneClipDownload: "Download {title}",
		encodingModeFromLadder: "Configured per rendition",
		vmafLoadFailed: "Could not load VMAF reports.",
		retryVmafOnly: "Retry VMAF only",
		retryVmafOnlyHint:
			"Recalculate locally using existing outputs. No re-encoding.",
		vmafRunning: "VMAF measurement is in progress.",
		vmafRetryQueued: "VMAF retry queued. The encoding will not run again.",
		ridesInContainerOf: "inside {key}'s container",
		alsoCarries: "also carries {keys}",
		chainIngest: "ingest {mode} pos {position}",
		chainFile: "file {type}",
		chainDolby: "Dolby {kind} {detail}",
		chainHdr10PlusVideoAuto: "HDR10+ video (AUTO)",
		chainHdr10PlusVideo: "HDR10+ video ({mode} pos {position})",
		chainHdr10PlusMetadata: "HDR10+ JSON metadata",
		chainTrim: "clip {kind}",
		chainConcat: "concat pos {position}",
		chainConcatMain: "concat pos {position} (main)",
		readByEncoding: "read by the encoding",
		encodingId: "Encoding id",
		renditions: "Renditions",
		videoRenditions: "Video",
		audioRenditions: "Audio",
		subtitleRenditions: "Subtitles",
		colKey: "Key",
		colCodec: "Codec",
		colResolution: "Resolution",
		colChannels: "Channels",
		colBitrate: "Bitrate",
		colProfile: "Profile",
		colSampleRate: "Sample rate",
		colMode: "Mode",
		colMuxings: "Muxings",
		// Per-Title RESULT capture (design §4a). "Results" is deliberately not
		// "renditions": these are what the encoder produced, not what was asked for.
		ptResults: "Per-Title results (what the encoder produced)",
		ptAbsent:
			"Not captured. Jobs that ran before this feature existed can be backfilled while Bitmovin still has the encoding (about 90 days).",
		ptFailed: "The capture could not read the results: {error}",
		ptCaptureNow: "Capture now",
		ptCapturing: "Capturing…",
		ptCaptureFailed: "Capture failed: {error}",
		ptFromRun: "Captured at the end of the run, {at}",
		ptFromBackfill: "Backfilled from Bitmovin, {at}",
		ptScanStreamsListed: "streams listed",
		ptScanResultsCaptured: "results captured",
		ptScanMuxingsListed: "muxings listed",
		ptScanTemplatesListed: "templates listed",
		ptScanTemplatesDeclared: "templates declared",
		ptScanUnattributed: "unattributed",
		ptScanConfigErrors: "codec-config read errors",
		ptScanDetailLabel: "Scan accounting — what was listed vs captured",
		ptIncomplete:
			"This scan stopped before the end of the list — the rungs below may not be all of them.",
		ptConfigErrors:
			"{count} codec configuration(s) could not be read, so those rows show no parameters.",
		ptNoResults:
			"The capture succeeded and found no result streams. The per-title algorithm produced nothing for this encoding.",
		ptColStream: "Stream",
		ptColApplied: "Applied",
		ptColAvgBitrate: "Avg bitrate",
		ptColMaxBitrate: "Max bitrate",
		ptColSegments: "Segments",
		ptColMuxing: "Muxing",
		ptPathTitle:
			"The path this rendition was actually written to — final once the encoding completes.",
		ptDrmPathTitle: "Encrypted output of the {type} DRM on this leg",
		// Copy-button names include the target and purpose so each control is distinct to screen readers.
		ptCopyPath:
			"Copy the output path of rendition {rendition} ({muxing}): {path}",
		ptCopyDrmPath:
			"Copy the {drm}-encrypted output path of rendition {rendition} ({muxing}): {path}",
		ptColParams: "Parameters",
		ptResultParamCount: "{count} settings",
		ptResultParamsLabel: "Encoder-chosen codec settings (observed)",
		ptResultParamsMissing: "not read",
		ptFromTemplate: "From template {rendition}",
		ptUnattributed: "Unattributed ({count})",
		// Keep the four fail-closed witnesses aligned with attributeResult.
		ptWhyUnattributed:
			"Results are matched first by a unique QC-mirror filename. Without that filename, fixed results require matching encoder-returned fixed settings; flexible results use a unique template-specific output path, or fall back to a sole flexible template of the same codec when no path evidence applies. Ambiguous or mismatched evidence remains “Unattributed”; it is never guessed.",
		perTitle: "Per-Title",
		perTitleScaled: "chosen by the algorithm",
		noMuxings: "no muxings",
		muxingDetail: "Muxing detail",
		viaDrmOutputs: "writes via the DRM resource's outputs",
		filterChain: "Filter chain",
		streamId: "Stream id",
		codecConfigId: "Codec config id",
		planParameters: "Plan parameters",
		schemaDefault: "default",
		expandRow: "Show details",
		expandRowNamed: "Show details for {rendition}",
		collapseRowNamed: "Hide details for {rendition}",
		collapseRow: "Hide details",
		inputFiles: "Input files",
		withheldInputPath: "Source path withheld",
		deletedCredential: "deleted credential",
		storageIo: "Storage I/O",
		storageInputs: "Read from",
		storageOutputs: "Written to",
		templatedPath: "templated",
		playable: "playable",
		region: "Region",
		encoderVersion: "Encoder version",
		encodingMode: "Encoding mode",
		labels: "Labels",
		created: "Created",
		encodeDuration: "Encode duration",
		encoderStartup: "Encoder startup",
		template: "Template",
		templateRevBehind: "{name} (rev {launched} → now {current})",
		templateDeleted: "Template deleted (rev {rev})",
		loadFailed: "Failed to load the job.",
		loading: "Loading job",
		canceling: "Canceling…",
		manifests: "Manifests",
		copyManifestUrl: "Copy the {kind} manifest URL: {value}",
		copyManifestPath: "Copy the {kind} manifest path: {value}",
		play: "Play",
		vmafReports: "VMAF reports",
		measureVmaf: "Measure VMAF again",
		// QC gate panel .
		fileQcPreparing: "Preparing output for QC",
		fileQcWaiting: "Waiting for output QC",
		fileQcVerifying: "Verifying delivery",
		fileQcPublished: "Delivery verified",
		fileQcBlocked: "Publication blocked",
		fileQcCanceled: "Publication canceled",
		fileQcReport: "View File QC report",
		qcGateTitle: "QC gate",
		qcGateAwaiting: "Awaiting measurement",
		qcGateMeasurementFailed: "Measurement failed",
		qcGateNoVerdict: "No verdict",
		qcGateBlocking: "Blocks manifest generation on fail",
		qcGateMarkOnly: "Mark-only on fail (delivery proceeds)",
		qcGateAwaitingBody:
			"Encoding is complete. Manifest generation is held until the VMAF measurement produces a verdict.",
		qcGateMetric: "Metric",
		qcGateScope: "Scope",
		qcGateThreshold: "Threshold",
		qcGateTarget: "Target",
		qcGateActual: "Actual",
		qcGateResult: "Result",
		qcGateUnmeasured: "unmeasured",
		qcGateAllRenditions: "all renditions",
		qcGateViewReport: "View VMAF report",
		qcGateExportJson: "Report (JSON)",
		qcGateExportCsv: "Report (CSV)",
		qcGateExportHtml: "Printable report (HTML)",
		// Override-and-deliver .
		qcGateOverrideButton: "Deliver anyway",
		qcGateOverrideConfirm: "Request delivery despite Failure",
		qcGateOverrideConfirmNoVerdict: "Request delivery without a verdict",
		qcGateOverriding: "Requesting delivery…",
		qcGateOverridden: "Delivery requested despite Failure at {at}.",
		qcGateOverriddenNoVerdict: "Delivery requested without a verdict at {at}.",
		qcGateOverrideFailed: "Override failed: {error}",
		viewReport: "View report →",
		stepTimeline: "Step timeline",
		stepLogUnavailable: "Step log unavailable for this job.",
		noResources: "No resources recorded for this job yet.",
		copyAsCurl: "Copy as cURL",
		resourceId: "resource id",
		requeuing: "Re-queuing…",
		retryResume: "Retry (resume)",
		creating: "Creating…",
		rerunAsNew: "Re-run as new job (retry)",
		rerunWithFrameRecovery: "Re-run with frame recovery",
		changeEncodingPriority: "Change encoding priority",
		requestInfrastructureMove: "Request move",
		infrastructureMoveRequested: "Infrastructure move requested.",
		infrastructureMoveFailed: "Could not request the infrastructure move.",
		encodingPriority: "Encoding priority",
		encodingPrioritySaved: "Encoding priority set to {priority}.",
		encodingPriorityFailed: "Could not change the encoding priority.",
		decodingErrorPolicy: "Decode error policy",
		decodeStop: "Stop encoding",
		decodeDuplicateFrames: "Duplicate frames",
		copyAndEdit: "Copy settings and edit",
		retryFailed: "Retry failed",
		alreadyTerminal: "Job already finished or canceled.",
		auxConfigLabel: "{key} — full configuration",
		auxOutputs: "Thumbnails, sprites & keyframes",
		filterConfigLabel: "Filter {key} — configuration",
		keyframeInline: "at {time}s",
		keyframesHeading: "Keyframes",
		paramsCount: "{count} parameters",
		spriteInline: "stream {stream} · every {distance} {unit}",
		spritesHeading: "Sprites (trick play)",
		thumbnailIntervalInline: "stream {stream} · every {interval}s",
		providerPsnr: "Bitmovin PSNR",
		providerPsnrChooseRendition: "Choose a video rendition",
		thumbnailWidthInline:
			"stream {stream} · {width}px wide · {count} position(s) ({unit})",
		thumbnailInline:
			"stream {stream} · {height}p · {count} position(s) ({unit})",
		thumbnailsHeading: "Thumbnails",
	},
	encodingActions: {
		title: "Encoding actions (advanced)",
		lastStatus: "Last Bitmovin status",
		priority: "Scheduling priority",
		priorityShort: "Priority",
		priorityUpdated: "Priority updated.",
		applying: "Applying…",
		applyPriority: "Apply priority",
		moveToInfrastructure: "Move to infrastructure",
		infrastructure: "Infrastructure",
		pickInfrastructure: "Pick an infrastructure",
		infrastructureIdPlaceholder: "infrastructure id (UUID)",
		infrastructureIdHelp: "Enter the target infrastructure id (UUID)",
		moving: "Moving…",
		encodingMoved: "Encoding moved.",
	},
	storage: {
		title: "Storage Browser",
		locationPresets: "Location presets",
		selectCredential: "Select credential…",
		notBrowsableSuffix: " (cannot be browsed from this screen)",
		credential: "Credential",
		bucket: "Bucket",
		bucketAccessDenied:
			"This credential was refused for this bucket or container. It may be scoped to other buckets, or lack list permission on this one — the bucket LIST is account-wide, so a bucket can appear here and still be closed to this key. Pick another, or use a credential with access to this one.",
		credentialRejected:
			"The credential itself was rejected, not this bucket. Check the access key and secret (the form is write-only, so a mistyped secret cannot be read back), and check this machine's clock — a skew over 15 minutes is refused. Re-entering the credential is the usual fix.",
		bucketListDenied: "This credential cannot list buckets.",
		browseUnsupported:
			"This credential cannot browse storage from this screen. Enter the bucket and object path manually, or choose a browsable storage credential.",
		noAccess: "(no access with this credential)",
		findCredentialFor: "Find a credential that can open",
		searchingCredentials: "Trying your other credentials…",
		credentialCanOpen: "This credential can open it:",
		noCredentialCanOpen:
			"None of your other credentials can open this bucket either. It needs a key scoped to it.",
		noCredentialCanOpenTruncated:
			"None of the first few credentials tried can open this bucket; the search stopped at the cap rather than trying every one.",
		bucketName: "Bucket name",
		bucketNamePlaceholder: "bucket name",
		listingBuckets: "Listing buckets…",
		bucketListingUnavailable: "Bucket listing unavailable",
		noBucketsListed:
			"No buckets are listable with this credential — the account may have none, or this key's permissions hide them.",
		open: "Open",
		useCurrentPrefix: "Use current prefix as output",
		prefixBreadcrumb: "Prefix breadcrumb",
		credentialsLoadFailed: "Failed to load storage credentials.",
		loadMoreFailed: "Loading more failed —",
		tryAgain: "try again",
		listFailed: "Failed to list objects",
		presetSaveFailed: "Saving the preset failed",
		pickBucket: "Pick or enter a bucket to browse.",
		pickCredential: "Select a storage credential to start browsing.",
		size: "Size",
		modified: "Modified",
		useAsOutput: "Use as output",
		useAsInput: "Use as input",
		inspect: "Inspect",
		emptyPrefix: "Nothing here — empty prefix or filtered out.",
		filterByName: "Filter by name",
		filterByExtension: "Filter by extension",
		extPlaceholder: "ext (mp4)",
		loadingObjects: "Loading objects",
		searchPrefix: "Search this prefix…",
		filterInPrefix: "Filter in prefix…",
		loadMorePaged: "Load more (100/page)",
		selection: "Selection",
		input: "Input",
		output: "Output",
		saveAsPreset: "Save as location preset",
		presetLabelPlaceholder: "preset label",
		presetRole: "Preset role",
	},
	inspect: {
		undelivered:
			"The inspection was not delivered. Inspect again to start a new request.",
		versionUnavailable:
			"This file has no readable, stable version. Check access and object versioning.",
		queueUnconfirmed:
			"Waiting for queue confirmation. Checking the original request…",
		requesting: "Requesting inspection…",
		probing: "Probing — reading a capped slice of the object…",
		container: "Container",
		bitrate: "Bitrate",
		streams: "Streams",
		rawJson: "Raw JSON (full ffprobe output)",
		requestFailed: "Requesting the inspection failed",
		inspecting: "Inspecting…",
		reinspect: "Re-inspect",
		historyTitle: "Inspection history ({count})",
		failed: "Inspection failed",
		codec: "Codec",
		profile: "Profile",
		resolution: "Resolution",
		channels: "Channels",
		sampleRate: "Sample rate",
		language: "Language",
	},
	fileQc: {
		pairReview: {
			open: "Compare input and output",
			hide: "Close results comparison",
			title: "Input and output QC results",
			report: "Open input QC",
			missing:
				"Could not load the input report. Check the reference and your access.",
			retry: "Retry input report",
			format: "Video format",
			frames: "Observed frames",
			duration: "File duration",
			timeBase: "Time base (seconds)",
			loudness: "Integrated loudness",
			multiple: "Multiple tracks",
			details: "Detected intervals",
			excluded: "Outside profile",
			unknown: "Not recorded",
			none: "None detected",
			count: "{count} intervals",
			profile:
				"Coverage of black frames, freezes and silence depends on each profile. An unchecked output cannot confirm that an issue was resolved.",
			timeline:
				"The frame intervals could not be matched. Equal frame counts alone do not establish timing alignment.",
			edges:
				"Black at a file boundary. Check the lead-in or tail against the delivery requirements.",
			middle:
				"Review the surrounding frames for a transition, an intentional fade or a picture dropout.",
			still:
				"A freeze is contained in this black interval on the same video track.",
			inside:
				"This freeze is contained in a black interval. Review the two findings together.",
			quiet:
				"Part of this interval overlaps detected silence. Check the audio too.",
			scope: "Overlaps reflect the findings loaded so far.",
			local: "Compare local video files",
			localHelp:
				"Choose both files. Playback starts locally only after both SHA-256 hashes match the QC records. Files are never uploaded.",
			noCloud:
				"Storage comparison is unavailable. Check that both files can play and cover the selected interval.",
			checking: "Checking {progress}%",
			verified: "File matches the scan",
			mismatch: "Not the file that was scanned. Select another file.",
			failed: "Could not read the file. Select it again.",
			clear: "Clear selected files",
			unsupported:
				"The browser could not play both files. Check the containers and codecs.",
			elapsed:
				"Compare elapsed time from each first frame within the common playback range.",
			start: "Return to start",
			nextBlack: "Go to start of black interval",
			item: "Check",
		},
		workflow: {
			savedReview: "Saved · {name} · {status}",
			openVideo: "Check a video in Storage",
			openWav: "Check WAV on this device",
			readingOff: "Readability not checked",
			exportScope: "All {count} findings · {reviewed} reviewed",
			open: "{count} still open",
			openLoaded: "{count} open in loaded findings",
			group: "{count} overlapping findings",
			checkVersion: "Check object version",
			noVersion:
				"No stable version. Use a versioned source to carry a decision forward.",
			versionFailed:
				"Could not verify the version. Check the file and storage access.",
			versionHint:
				"Use versioned files to compare approved intervals. A private preview can be prepared after verifying the source.",
			unversioned:
				"No object version ID. Recheck a versioned copy before using this report to clear the next stage or match approved intervals.",
			strictHint:
				"Choose the full input and output scan or the strict full profile to compare approved intervals.",
			intentionalHint:
				"The selected version has no eligible approved intervals.",
			unavailable:
				"Could not restore the report or storage location. Select the file again.",
			changed:
				"Could not confirm the inspected file and settings. Reopen the folder and check the current version.",
			runFull: "Run full QC on this file",
			folder: "Open the same folder",
			refreshFolder: "Refresh listing",
			video: "Video {stream}",
			audio: "Audio {stream}",
			area: "Active area · Video {stream} · {count} observations{breakdown} · {samples} crop samples",
			areaUnknown: " · {unknown} unknown",
			qualityMissing:
				"The profile requires a perceptual measurement. Compare the original and output in VMAF Lab. This report remains unchanged.",
			notPassed: "Verification did not pass",
			unconfirmed: "Verification incomplete or unmatched",
			generated: "Output file created",
			rechecked: "Verification QC · {verdict} · {count} findings",
		},
		compare: {
			toggle: "Compare with input",
			input: "Input",
			output: "Output",
			delta: "Output − input",
			atSameTime: "Same sample time",
			offset: "Different sample times",
			missing: "Both readings required",
			largest: "Jump to largest change {delta} at {time}",
			choose: "Select an input stream",
			track: "Input audio stream",
			partial: "Partial input measurements",
			failed: "Input measurements unavailable",
			retry: "Retry",
			scope: "Times relative to each file’s start",
		},
		evidence: {
			title: "Visual evidence",
			show: "Show visual evidence",
			hide: "Hide visual evidence",
			matches: "Loaded matches with images · {count}",
			duration: "Duration excluding overlaps",
			previous: "Previous images",
			next: "Next images",
			failed: "Image unavailable",
			seconds: "{value} s",
			compare: "Compare {name} at {time} with input",
		},
		audioSync: {
			title: "Audio sync",
			track: "Audio {stream}",
			video: "Video {stream}",
			start: "Start",
			end: "End",
			lead: "Audio earlier",
			lag: "Audio later",
			match: "Same time",
			basis:
				"Stream timestamps, rounded to milliseconds. Lip sync is unmeasured.",
			missing: "A unique video stream and audio timestamps are required.",
			overlap: "Subtitles during detected silence",
			count: "{count} cues",
			missingSilence:
				"Silence measurements are incomplete or unavailable for this stream.",
			noTrack: "Load subtitles to check them against detected silence.",
			none: "No cue overlaps a recorded silence interval.",
			hint: "The time marks the first overlap. Duration sums all overlaps for the cue. Silence does not identify speech.",
			jump: "Jump to cue #{cue} at {time}",
			previous: "Previous overlap",
			next: "Next overlap",
		},
		scopes: {
			title: "Video scopes",
			side: "Scope source",
			pause: "Pause playback to inspect both previews.",
			mismatch:
				"The presented times could not be matched. Try a different position.",
			unavailable: "Could not sample both previews. Try a different position.",
			wave: "Luma waveform",
			range: "Luma range",
			histogram: "RGB histogram",
			averages: "Mean RGB",
			heat: "A/B difference",
			mean: "Mean |ΔRGB|",
			peak: "Peak |ΔRGB|",
			scale: "Largest channel difference at each pixel",
			hint: "Approximate 8-bit browser RGB samples. Frame alignment, HDR levels and signal compliance are unverified.",
		},
		reading: {
			title: "Readability",
			summary: "Local subtitle timing and readability",
			hint: "Adjust these example limits for your delivery.",
			basis:
				"Counts graphemes in the displayed text, including punctuation and literal tags. Spaces and line breaks are excluded.",
			minMs: "Minimum duration (ms)",
			maxCps: "Max characters/s",
			maxLine: "Max characters/line",
			maxLines: "Max lines",
			short: "Too short",
			fast: "Fast reading",
			wide: "Long line",
			tall: "Too many lines",
			rate: "char/s",
			chars: "characters",
			lines: "lines",
			overview: "{count} cues outside reading limits",
			hits: "{count} flagged",
			unavailable:
				"Reading checks unavailable. Turn off Readability to export timing only.",
			waiting: "Measuring subtitle text…",
			none: "No flags in the checks performed",
			include:
				"All saved findings and local timing and readability flags · No subtitle text or notes",
			scope:
				"The selected limits are local review settings and do not affect the stored verdict.",
		},
		captions: {
			title: "External subtitles",
			choose: "Load subtitles",
			replace: "Replace subtitles",
			clear: "Remove subtitles",
			hint: "Local only · UTF-8 SRT or WebVTT · up to 2 MiB",
			line: "Line {line}",
			error: {
				size: "Choose a nonempty file up to 2 MiB.",
				encoding: "Save the subtitles in UTF-8 and try again.",
				syntax:
					"Check the subtitle format and time order. Use numbered SRT or basic WebVTT.",
				limit: "The file exceeds a cue, text or line limit.",
				read: "Could not read the file. Try selecting it again.",
			},
			playback: "Playback",
			position: "Timeline",
			quiet: "No subtitle at this time",
			lane: "Subtitle timing and flagged cues",
			count: "{count} cues",
			full: "Full text",
			refresh:
				"Refresh the report to recover saved reviews before downloading.",
			only: "Flagged cues ({count})",
			unknown:
				"Duration unknown. End times could not be checked against the media.",
			follow: "Follow playhead",
			previous: "Previous subtitle page",
			next: "Next subtitle page",
			empty: "No timing flags in the checks performed",
			overlap: "Overlap",
			overrun: "Past end",
			outside: "Outside timeline",
			incomplete: "Load all findings to save the summary.",
			pending: "Wait for saved findings to refresh or retry a failed save.",
			retry:
				"Replace or remove the unreadable subtitle file to save the summary.",
			include:
				"All saved findings and local timing flags · No subtitle text or review notes",
			saved: "All saved findings · Review notes excluded",
		},
		handoff: {
			title: "File QC review summary",
			download: "Download review summary (HTML)",
			verdict: "Stored verdict",
			completed: "Completed (UTC)",
			duration: "Duration",
			job: "QC job ID",
			saved: "Saved findings",
			rule: "Check",
			other: "Other check",
			severity: "Severity",
			unknown: "Unavailable",
			local: "Local subtitle timing",
			scope:
				"This check ran on the reviewer’s device and does not affect the stored QC verdict.",
			format: "Format",
			cues: "Total cues",
			flagged: "Flagged cues",
			cue: "Cue",
			issue: "Timing issue",
		},
		pcm: {
			levels: "Channel peaks",
			loudest: "Highest peak",
			silentCount: "Silent channels {count} / {total}",
			firstPeak: "First peak at sample {index}",
			zero: "All samples are zero",
			meterRange: "Levels from −60 to 0 dBFS",
			channelPeak: "CH {number}, {value}",
			show: "Show PCM waveforms",
			hide: "Hide waveforms",
			title: "PCM waveforms",
			window: "Displayed interval",
			peak: "Sample peak",
			frames: "{count} sample frames",
			read: "{bytes} read for this interval",
			previous: "Previous interval",
			next: "Next interval",
			prevChannels: "Previous channels",
			nextChannels: "Next channels",
			channels: "Channels {first}–{last} of {count}",
			failed: "Could not read the selected audio interval",
			limit:
				"Only selected intervals are read on this device, up to 1 second and 2 MiB per read.",
			quiet: "Digital silence",
			sampleSpan: "First sample {start} · last sample {end}",
		},
		videoCompare: {
			repeat: "Loop comparison window",
			open: "Compare video",
			title: "Video comparison",
			close: "Close comparison",
			wipe: "Wipe",
			split: "Side by side",
			divider: "Wipe position",
			input: "Input video",
			output: "Output video",
			inputShort: "Input",
			outputShort: "Output",
			seek: "Comparison position",
			jump: "Finding start",
			previous: "Previous frame",
			next: "Next frame",
			frame: "Target #{frame}",
			delta: "Latest presented frame times (input minus output)",
			approx:
				"Compared by elapsed time. Frame steps use measured cadence and are approximate.",
			noGrid:
				"Compared by elapsed time. Frame stepping requires a shared measured cadence.",
			unavailable:
				"Couldn’t load both verified videos. Try the output preview.",
			retry: "Reload",
		},
		studio: {
			playProgram: "Play full file",
			reviewHint:
				"Record a reason when waiving a warning or marking a false positive. Errors require correction and a new scan.",
			rule: {
				VIDEO_PERCEPTUAL_QUALITY_UNAVAILABLE:
					"Missing perceptual quality results",
				VIDEO_FREEZE: "Frozen picture",
				VIDEO_BLACK: "Black frames",
				VIDEO_TELECINE_CANDIDATE: "Possible telecine",
				VIDEO_COLOR_TAG_MISMATCH: "Color tag mismatch",
				VIDEO_FIELD_ORDER_TAG_MISMATCH: "Field order mismatch",
				VIDEO_VARIABLE_FRAME_RATE: "Variable frame rate",
				MEDIA_DECODE_ERROR: "Decode error",
				MEDIA_SIGNAL_SCAN_INCOMPLETE: "Incomplete scan",
				AUDIO_SILENCE: "Audio silence",
				AUDIO_CLIPPING: "Audio clipping",
				AUDIO_CHANNEL_SILENT: "Silent channel",
				AUDIO_PHASE_INVERTED: "Inverted phase",
				AUDIO_FAKE_STEREO: "Possible dual mono",
				AUDIO_LOUDNESS_TARGET: "Loudness out of range",
				AUDIO_TRUE_PEAK: "True peak above limit",
				OUTPUT_AUDIO_MISSING: "Audio missing from output",
				AUDIO_LOUDNESS_UNMEASURED: "Loudness unavailable",
				OUTPUT_DURATION_FRAME_DELTA: "Duration or frame count mismatch",
				OUTPUT_TIMELINE_COMPARISON_UNAVAILABLE:
					"Timeline comparison unavailable",
			},
			trackMissing: "No signal measurements for this stream",
			title: "Review timeline",
			findings: "Finding navigator",
			previous: "Previous finding",
			next: "Next finding",
			selected: "Selected finding",
			focus: "Zoom to interval",
			playhead: "Timeline position",
			global: "File level",
			more: "Only loaded findings are shown",
			audio: "Audio stream",
			integrated: "Integrated",
			truePeak: "True peak",
			momentary: "Momentary",
			shortTerm: "Short-term",
			phase: "Stereo phase",
			partial: "Partial measurements",
			failed: "Audio measurements unavailable",
			noSamples: "No samples in this range",
			notTimed: "No measured timeline",
			noImage: "No preview image",
			openOnly: "Open only",
			marker: "{name} at {time}",
			unmeasured: "Not measured",
			zoomOut: "Full timeline",
			trackNumber: "Stream {stream}",
			summary: "Media information",
			fullScreen: "Expand review",
			exit: "Exit expanded view",
			sampleTime: "Sample at {time}",
			stepBack: "Back one frame interval",
			stepForward: "Forward one frame interval",
			stepHint: "Approximate step based on the declared frame rate",
		},
		adm: {
			title: "ADM BWF inspection",
			subtitle: "Compare PCM channels, CHNA assignments and AXML references.",
			privacy: "Local only · No upload",
			browse: "Select a WAV file",
			drop: "Drop an ADM BWF file here",
			formats: "RIFF / RF64 / BW64",
			cancel: "Clear file",
			inspecting: "Reading metadata…",
			matched: "Track references match",
			mismatch: "Inconsistent track references",
			unavailable: "Cannot verify the references",
			scope:
				"The result covers metadata only. Audio quality and full ADM conformance are outside this check.",
			trackMap: "Channel assignments",
			channel: "Channel",
			channels: "Channels",
			track: "Track reference",
			pack: "Pack reference",
			result: "Result",
			readBytes: "Bytes read",
			total: "File size",
			more: "Show more tracks",
			single: "Choose one file at a time.",
			yes: "Linked",
			no: "Unverified",
			sampleFormat: "PCM format",
			differences: "Unverified only",
			download: "Save track references as JSON",
			issue: {
				container: "Unsupported WAVE structure or ds64 header.",
				truncated: "Incomplete file or inconsistent chunk lengths.",
				limit: "Metadata exceeds the inspection limit.",
				duplicate: "Ambiguous duplicate chunks.",
				format: "Unsupported or inconsistent PCM format.",
				data: "Audio data is absent or misaligned.",
				chna: "Missing or invalid CHNA channel assignments.",
				axml: "Missing or unreadable ADM XML.",
				channels: "CHNA assignments do not cover the PCM channels.",
				uids: "Track UIDs are ambiguous or differ across chunks.",
				references: "Track, pack or PCM references disagree.",
				read: "Could not read the selected file.",
			},
		},
		title: "File QC",
		detail: "File QC report",
		browse: "Choose a file in Storage",
		start: "Run File QC",
		inspectionScope: "Inspection scope",
		fullQc: "Profile-based QC",
		structureOnly: "Structure only",
		startStructure: "Inspect structure",
		structureHint: "Reads selected ranges to inspect the container and tracks.",
		notAssessed: "QC verdict not assessed",
		structureBytesRead: "Bytes read",
		structureRangeRequests: "Range requests",
		empty: "No File QC jobs",
		loadFailed: "File QC could not be loaded.",
		startFailed: "File QC could not be queued.",
		cancelFailed: "Cancellation could not be requested.",
		reviewFailed:
			"The review could not be saved. Refresh the report and try again.",
		approvalChanged:
			"The input QC review changed. Check the input findings and run output QC again.",
		processingFailed: "File QC could not finish.",
		cancelPending: "Cancellation requested",
		cancelJob: "Cancel File QC",
		refresh: "Refresh",
		more: "Load more",
		profile: "QC profile",
		directionLabel: "Check direction",
		reference: "Reference intake report",
		compareIntentional: "Compare approved intake intervals",
		compareIntentionalHint:
			"QC compares the selected versions and checks whether the approved intervals match. New defects still require attention.",
		compareIntentionalUnavailable:
			"The selected intake report no longer qualifies.",
		chooseOutputCopy: "Choose an output copy in Storage",
		preset: "Delivery specification",
		defaultProfile: "Use the preset’s QC profile or the standard QC profile",
		verdictLabel: "Verdict",
		unresolved: "Unresolved",
		provenance: "Provenance",
		measurements: "Measurements",
		signals: "Signal summary",
		specResults: "Delivery constraints",
		findings: "Findings",
		noFindings: "No findings recorded",
		ignored: "Ignored by region",
		from: "From",
		to: "To",
		stream: "Stream",
		measured: "Measured",
		expected: "Expected",
		reviewStatus: "Review status",
		reviewReason: "Review reason",
		confirmIntentional: "Confirm as intentional",
		intentional: "Intentional",
		matchedIntake: "View matched intake report",
		originalSeverity: "Original severity was {severity}",
		filterSeverity: "Filter by severity",
		allSeverities: "All severities",
		noMatchingFindings: "No matching findings in the loaded results",
		json: "Download JSON report",
		pdf: "Download PDF report",
		notice: "Download notice draft",
		actions: "Recommended actions",
		sourceVersion: "Object version digest",
		inspectionVersionId: "Object version ID",
		inspectionEtag: "ETag",
		thumbnail: "Evidence thumbnail",
		playFinding: "Preview finding interval",
		playbackTitle: "File QC interval preview · {label}",
		playbackUnavailable: "The verified interval preview is unavailable.",
		profileDigest: "Profile digest",
		toolVersions: "Tool versions",
		status: {
			PENDING: "Queued",
			STAGING: "Staging",
			PROBING: "Probing",
			ANALYZING: "Analyzing",
			EVALUATING: "Evaluating",
			FINISHED: "Finished",
			ERROR: "Error",
			CANCELED: "Canceled",
		},
		queueSummary: {
			count: "Errors and warnings: {count}",
			intentional: "Confirmed intentional",
		},
		verdict: {
			PASS: "Pass",
			PASS_WITH_WARNINGS: "Pass with warnings",
			NEEDS_REMEDIATION: "Needs remediation",
			FAIL: "Failure",
		},
		direction: { INTAKE: "Intake", OUTPUT: "Output" },
		severity: { INFO: "Info", WARN: "Warning", ERROR: "Error", FATAL: "Fatal" },
		review: {
			OPEN: "Open",
			CONFIRMED: "Confirmed",
			WAIVED: "Waived",
			FALSE_POSITIVE: "False positive",
		},
		remediation: {
			title: "Automatic remediation",
			start: "Run remediation",
			select: "Choose a recipe",
			recipeLabel: "Remediation recipe",
			refresh: "Refresh remediation history",
			outputHint: "Saves a separate file and runs verification QC.",
			audioIndex: "Audio stream index",
			audioIndexes: "Audio streams in this report ({indices})",
			automaticTrack: "Automatic (single audio stream)",
			chooseTrack: "Choose an audio stream",
			targetLufs: "Target (LUFS)",
			truePeakDbtp: "True peak (dBTP)",
			targetLra: "Loudness range (LU)",
			order: "Field order",
			tff: "Top field first",
			bff: "Bottom field first",
			width: "Canvas width (px)",
			height: "Canvas height (px)",
			timecode: "Start timecode",
			tracks: "Audio stream indices (comma-separated)",
			codec: "Intermediate codec",
			verification: "Open verification QC",
			cancel: "Cancel remediation",
			empty: "No remediation jobs",
			invalid: "Check the selected recipe settings.",
			conflict:
				"This report or storage could not accept the remediation request.",
			startFailed: "Remediation could not be queued.",
			loadFailed: "Remediation history could not be loaded.",
			cancelFailed: "Remediation cancellation could not be requested.",
			failed: "Remediation failed.",
			status: {
				PENDING: "Queued",
				RUNNING: "Processing",
				VERIFYING: "Verifying with QC",
				FINISHED: "Verification passed",
				ERROR: "Error",
				CANCELED: "Canceled",
			},
			recipe: {
				LOUDNESS_2PASS_NORMALIZE: "Two-pass loudness normalization",
				INVERSE_TELECINE: "Inverse telecine",
				HARD_TELECINE: "Hard telecine",
				PILLARBOX_SCALE_PAD: "Pillarbox scale and pad",
				REMUX_TIMECODE: "Remux with timecode",
				REMUX_AUDIO_PASSTHROUGH: "Remux selected audio streams",
				NORMALIZE_INTERMEDIATE_CODEC: "Normalize intermediate codec",
			},
		},
		profiles: {
			title: "QC profiles",
			standard: "Standard profiles",
			organization: "Organization profiles",
			empty: "No organization profiles",
			readOnly: "Read-only",
			create: "New QC profile",
			editNamed: "Edit {name}",
			copyNamed: "Copy {name} to an organization profile",
			revision: "Revision {revision}",
			slug: "Profile identifier",
			slugHint: "Use lowercase English letters, numbers, and single hyphens",
			description: "Description",
			base: "Standard base",
			ignore: "Ignore regions",
			headSec: "Ignore from start (seconds)",
			tailSec: "Ignore from end (seconds)",
			ranges: "Explicit ignore ranges (JSON)",
			rules: "Rule overrides (JSON)",
			savedRules: "Rules and ignore regions",
			invalidRules: "Check the rule overrides and the ignore ranges.",
			saveFailed: "The QC profile could not be saved.",
			duplicate: "A QC profile already uses this identifier.",
			conflict: "Another revision was saved. Your edits are still here.",
			rebase: "Keep my edits on revision {revision}",
		},
		profileHelp:
			"Standard scans the full input and selected output signals. Choose Full input and output scan for black frames, freezes and silence on both sides. Output focused and Strict also require output perceptual metrics.",
		standards: {
			FULL_SIGNAL_REVIEW: "Full input and output scan",
			STANDARD_FULL_GUARD: "Standard full guard",
			OUTPUT_FOCUSED: "Output focused",
			STRICT_DUAL_FULL: "Strict dual full",
		},
		constraint: {
			pass: "Pass",
			fail: "Failure",
			unmeasuredFail: "Required measurement missing",
			skippedOptional: "Optional measurement unavailable",
		},
	},
	qc: {
		requiredForDelivery:
			"The encoding job needs this report for delivery or retry.",
		metricView: "Quality metric",
		referencePreparationSummary:
			"Coded-raster comparison · display scaling ignored",
		referencePreparationDescription:
			"Manual choice for the results below: display scaling was ignored and coded pixels were preserved. This does not validate the displayed presentation.",
		measureAdvanced: "Measurement options",
		measureSource: "Measurement source",
		measureSourceAuto: "Automatic (use the job settings)",
		measureSourceMirror: "QC mirror",
		measureSourceMp4: "Existing MP4 outputs",
		measureSourceHls: "Existing HDR HLS output",
		hdrReferenceColor: "HDR reference color",
		hdrReferenceMetadata: "Use media color tags",
		hdrReferenceP3: "P3-D65 / PQ RGB, full range",
		hdrProtocolHint: "HDR base layer · HLS · local CPU",
		hdrPqContext: "HDR VMAF · PQ / ICtCp 16-bit",
		hdrHlgContext: "HLG → PQ · 1000 nits",
		hdrBaseLayerScope: "HDR base layer measured",
		mixedHdrContexts:
			"HDR/SDR or HLG normalization differs. These scores have different measurement conditions.",
		separateHdrContexts:
			"HDR/SDR or HLG measurement conditions differ. Scores and charts are shown separately.",
		measurementSdr: "SDR",
		measurementHdrPq: "HDR PQ",
		measurementHdrHlg: "HDR HLG → PQ (1000 nit)",
		measurementHdrUnverified: "HDR · unverified measurement",
		measureSourceHint: "The selected job must have the chosen output type.",
		measurePsnr: "PSNR",
		measurePsnrInherit: "Use the job setting",
		measurePsnrOn: "Measure PSNR",
		measurePsnrOff: "Do not measure PSNR",
		measureMethod: "Measurement method",
		measureMethodDefault: "Standard",
		measureMethodFrameIndex: "Frame index · BT.709 · 10-bit",
		measureMethodHint:
			"Frame-index comparison requires cloud execution and existing MP4 outputs. Results use a different scoring generation.",
		measureSelectJob: "Select a finished job to measure.",
		measureJobsEmpty: "No finished jobs are available.",
		measureJobsLoadFailed: "Failed to load finished jobs.",
		measureSelectionMissing:
			"The selected job is no longer available. Choose another job.",
		measureProfileMissing:
			"The selected cloud profile is no longer available. Choose another execution target.",
		measureCreated: "Measurement created. View report",
		resultlessReports: "{count} reports contributed no renditions: {ids}",

		previewOpen: "Open comparison preview",
		previewReportsClock:
			"Synchronized report previews require retained VOD videos with the same measured FPS. Score comparison remains available.",
		previewClose: "Close comparison preview",
		previewA: "Rendition A",
		previewB: "Rendition B",
		previewNone: "None",
		previewFrame: "Selected frame",
		previewPrevious: "Previous frame",
		previewNext: "Next frame",
		previewPlay: "Play both",
		previewPause: "Pause both",
		previewTiming: "Measured frame {frame} · {fps} fps · {seconds}s",
		previewCaveat:
			"Fixed QC videos, without adaptive switching. Browser seeking approximates the measured frame time; FPS conversion and browser decoding may show a neighbouring frame. This is not frame-exact mpv playback.",
		previewUnavailable:
			"Comparison requires retained, version-identifiable VOD QC videos and the measured FPS. Older reports may not contain this information.",
		previewLiveUnavailable:
			"The measured Live capture was not retained. The current live stream cannot represent these frames.",
		previewFailed:
			"Playback failed. The QC video may be missing, replaced, or unsupported by this browser. Both previews have been paused.",
		previewLoading: "Loading comparison videos…",
		previewNoScore: "Not in the displayed score sample",
		measureExisting: "Measure an existing job…",
		measureJob: "Finished job",
		measureModel: "Model",
		measureRun: "Measure",
		cancelMeasurement: "Request cancellation",
		cancelMeasurementTitle: "Request cancellation of this measurement?",
		cancelLocalConfirm:
			"Request cancellation of “{name}”? Measured results are retained. Stopping may take a moment.",
		cancelCloudConfirm:
			"Request cancellation of “{name}”? The report is retained. Resource cleanup continues after cancellation; charges may continue until cleanup completes.",
		cancelFailed: "Could not request cancellation.",
		cancelRequested: "Cancellation requested. Stopping is not yet confirmed.",
		computeTasks: "Cloud task status",
		computeScoringFrames: "Frames {done}/{total} ({percent}%)",
		computeStandard: "Standard VM",
		computeAttempt: "Attempt {attempt}",
		computeUpdated: "Updated {time}",
		computeStale: "Awaiting an update",
		computePhaseMANIFEST: "Preparing",
		computePhaseREFERENCE_DOWNLOAD: "Downloading reference",
		computePhaseDISTORTED_DOWNLOAD: "Downloading rendition",
		computePhaseMODEL_DOWNLOAD: "Downloading model",
		computePhaseREFERENCE_PROBE: "Checking reference",
		computePhaseDISTORTED_PROBE: "Checking rendition",
		computePhaseALIGNMENT: "Checking frame alignment",
		computePhaseSCORING: "Scoring",
		computePhaseRESULT_UPLOAD: "Saving results",
		computePhaseRECEIPT_UPLOAD: "Finalizing",
		computePhaseSTAGING: "Staging inputs",
		computePhaseQUEUED: "Waiting for compute",
		computePhaseRETRYING: "Retrying",
		computeReserved: "Reserved USD {amount}",
		computeCleaned: "Cleaned up",
		computeCleanupPending: "Cleanup pending",
		computeAttention: "Operator attention required",
		executionTarget: "Run on",
		executionLocal: "Local",
		executionLocalCpu: "Local CPU",
		executionLocalAuto: "Local (GPU if available)",
		executionLocalLegacy: "Local (previous settings)",
		executionLocalAutoHint:
			"Uses an eligible GPU when available; otherwise uses CPU with the same VMAF model.",
		executionLocalGateCpuHint: "Measurements with a quality gate run on CPU.",
		executionSelection: "Requested processing",
		executionSelectionReason: "Processing selection",
		gpuNotAvailable: "No eligible GPU is available.",
		gpuRuntimeUnavailable: "The GPU runtime is unavailable.",
		gpuModelUnsupported: "This VMAF model uses CPU processing.",
		gpuGateCpuOnly: "The current GPU validation gate requires CPU processing.",
		gpuPairPixelFormat:
			"GPU scoring does not compare the pixel formats of these two files, so CPU scored this pair.",
		gpuPairColorRange:
			"One of the two files is full range and the other is not, so CPU scored this pair.",
		gpuPairColorMatrix:
			"The two files do not name the same colour matrix, so CPU scored this pair.",
		gpuPairFrameTimes:
			"GPU scoring does not take the frame rates or frame times of these two files, so CPU scored this pair.",
		gpuPairInput:
			"GPU scoring does not take one of the two files, so CPU scored this pair.",
		scoreProcessor: "VMAF processing",
		experimentalGpuScoring: "GPU (VMAFx, experimental)",
		ownedGpuScoring: "GPU (owned {backend}, experimental)",
		decodeProcessors: "Decode — reference: {reference}; encoded: {distorted}",
		cpuDecodeFallback: "CPU decoding used:",
		executionBudget: "Budget (USD)",
		executionBudgetInvalid:
			"Enter a budget greater than 0 and no more than USD 100,000.",
		executionBudgetHint:
			"Cloud execution incurs charges. This budget covers the measurement across all outputs and controls whether tasks can start; it is not a guaranteed final bill.",
		executionLocalOnly:
			"No cloud profiles configured. Measurements run locally.",
		executionProfilesUnavailable:
			"Cloud profiles could not be loaded. Local execution is available.",
		executionCloudReport: "Cloud · {profile} · budget USD {budget}",
		staleScoringGeneration: "scoring gen {version} — understated",
		subsampledBadge: "every {stride}th frame — min is a sample",
		mixedScoringGenerations:
			"These reports were scored by different pipeline generations ({generations}), so their numbers are not comparable — generation 1 predates the 2026-08-11 timestamp fix and understates quality (one encode measured 23.08 then and 84.21 after). Re-run the older reports before reading this chart as a quality difference.",
		mixedModels:
			"These reports were scored with different VMAF models ({models}), so the chart overlays two viewing conditions rather than two encodes. A model is not a detail: measured on one identical pair, vmaf_v1.0.16_3d0h scored 83.01 and vmaf_v1.0.16_3d0h_2160 scored 92.44 — 9.4 points from the model alone. Compare reports that share a model, or read each curve on its own.",
		mixedSubsampling:
			"These reports were scored with different frame-sampling strides (n_subsample {strides}), so their minima are not comparable: a subsampled report's lowest score is the worst frame of a SAMPLE, while a full-precision report's is the worst frame there is. The pooled means stay close, which is what makes this easy to miss. Re-score at full precision before reading the minimum or the harmonic mean as a quality difference.",
		mixedReferenceCanvases:
			"Reference display sizes differ. Measure with the same reference display size before comparing scores.",
		title: "VMAF Lab",
		compareSelected: "Compare selected",
		loadFailed: "Failed to load VMAF reports.",
		report: "Report",
		mode: "Mode",
		model: "Model",
		meanPerRendition: "Mean VMAF / rendition",
		deleteTitle: "Delete this VMAF report?",
		deleteConfirmMany:
			"Removes each report and all its frame-level results. This cannot be undone.",
		deleteConfirmOne:
			"Removes the report and all its frame-level results. This cannot be undone.",
		selectAllLoaded: "Select all loaded reports",
		waitToSelect: "Wait for the report to finish before selecting it",
		needTwoFinished: "Select at least two finished reports to compare",
		needOneTerminal: "Select at least one finished or errored report",
		erroredNotComparable: "Errored reports can be deleted but not compared",
		deleteFailed: "Delete failed",
		bulkDeleteFailed: "Bulk delete failed",
		loadMore: "Load more",
		backToLab: "Back to the VMAF Lab",
		sourceEncodingJob: "Open source VOD job",
		runDetails: "Run details",
		measurementConditions: "Comparison conditions",
		pendingScore: "Pending",
		mayHaveBeenDeleted: " They may have been deleted. ",
		reportResourceLabel: "report {label}",
		noRenditionsToCompare:
			"The loaded reports have no rendition results to compare.",
		perFrame: "Per-frame VMAF",
		qualityLadder: "Quality ladder",
		compareReports: "Compare reports",
		all: "All",
		noneSelected: "None",
		loadingReports: "Loading reports",
		reportLoadFailed: "Failed to load the VMAF report.",
		reportTitle: "VMAF report",
		pseudoLiveAlignment: "Pseudo-live alignment",
		alignmentDiagnostics: "Alignment diagnostics",
		noRenditionResults: "This report finished with no rendition results.",
		loadingReport: "Loading VMAF report",
		windowedVmaf: "Windowed VMAF",
		pooledSummary: "Pooled summary",
		confidence: "Confidence",
		offsetFrames: "Offset (frames)",
		reasonZerosDominate:
			"{zeros} of {frames} frames scored below 1.0 ({percent}%) — that is not a quality measurement, it is misalignment, pathological input, or a ladder far outside the model's range",
		reasonZerosOrdinary:
			"{zeros} of {frames} frames below 1.0 ({percent}%) — within the ordinary range for hard cuts",
		reasonNoZeroFrames: "no frame scored below 1.0",
		reasonP25BelowOne:
			"the 25th percentile is below 1.0, so at least a quarter of the frames scored nothing — not a quality measurement",
		reasonHarmonicCollapsed:
			"the harmonic mean collapsed to 0 while the arithmetic mean did not, which means at least one frame scored zero and the aggregate is not comparable",
		reasonSound: "the distribution looks sound",
		reasonTooFewRungs: "fewer than two rungs carry a bitrate",
		reasonAllStepsMove: "every meaningful bitrate step moves the score",
		reasonFlatSteps: "bitrate steps that did not move the score: {steps}",
		comparisonUnknown: "Comparison terms unknown",
		hintHarmonicMean:
			"Harmonic mean (n ÷ Σ(1/score)). Penalises low-scoring frames harder than the plain mean — the standard VMAF aggregate for perceived quality.",
		hintLow1Percent:
			"VMAF 1% low: the mean of the worst 1% of frames. Sustained worst-case quality — what a viewer notices during the roughest stretch.",
		hintMean:
			"Arithmetic mean of every frame's VMAF score; higher is better. Usually 0–100, but not capped there — a model tuned for a larger display can exceed 100 on the same bytes, and the axis grows to fit rather than clipping. The headline 'average quality' number.",
		hintMinMax:
			"Lowest and highest single-frame VMAF scores across the whole clip.",
		hintPercentiles:
			"Percentiles of the sorted per-frame scores. p5 = only 5% of frames score below this; the low tail (p1/p5/p10) drives perceived quality more than the mean.",
		hintPsnr:
			"Peak signal-to-noise ratio in dB (Y plane) — a simpler fidelity metric than VMAF; higher is better, but it correlates less with perceived quality. Identical frames are capped at 100 dB.",
		hintWorstFrame:
			"The single lowest-scoring frame (its frame number + VMAF). The deepest dip in the clip — marked on the time-series chart.",
		hintAlignmentConfidence:
			"Alignment is best-effort to ±1 frame: B-frame reordering and encoder pipeline latency mean the matched output frame can be emitted one frame early/late. A one-frame-off alignment still yields a near-correct VMAF (adjacent frames are highly similar), but is not provably exact. Treat the offset as accurate to ±1 and gate on this confidence.",
		hintLoopMap:
			"The captured window mapped back onto the looping source. Each entry is one source-loop wrap: the output frame where it begins, the source frame it resumes from (0 except the first partial loop), and the loop index. A ≥3-loop capture yields ≥3 entries.",
		hintFrameOffset:
			"Recovered frame offset: source_index(i) = (i + offset) mod F. The phase of the looping source at the start of the captured window, refined to frame accuracy by cross-correlating per-frame signatures.",
		geometryUpscaled: "{rendition}p → {reference}p ({upscale}× upscale)",
		geometryNative: "{rendition}p → {reference}p (native)",
		summaryModelPart: " Model {model}.",
		summaryCrossResolution:
			"Cross-resolution VMAF: the {rendition}p rendition was upscaled {upscale}× and scored against the {reference}p source.{model} Low scores are expected for aggressive ladders and are not, on their own, an encoder defect.",
		summaryNative:
			"VMAF comparison: {rendition}p scored against a {reference}p source.{model} Low scores can reflect quality loss or comparison conditions. Check the reference, frame alignment and model before drawing conclusions.",
		summaryUnknownWithModel:
			"Scored with {model}. Source geometry unknown, so the comparison's terms cannot be stated.",
		summaryUnknownNoModel:
			"The comparison's terms are unknown: neither the rendition nor the source height was recorded.",
		degenerateBadge: "Not a quality measurement",
		ladderFlatBadge: "Ladder did not separate",
		coarseAnchor: "Coarse anchor",
		coarseFullSearch: "full search",
		loopOffsetMap: "Loop-offset map",
		loop: "Loop",
		outputFrameStart: "Output frame start",
		sourceFrameStart: "Source frame start",
		confidenceCaveat: "Alignment confidence caveat",
		liveReferenceWarning:
			"These scores are for reference only. Use a verified capture for comparison.",
		liveWithheldWarning:
			"The measurement could not be verified. No score is shown.",
		alignmentUnverified:
			"Alignment unverified — these scores are diagnostic, not a verified quality measurement. Calculation complete does not confirm frame alignment.",
		alignmentExcludedFrames: "Confidence-excluded frames",
		alignmentMaskedFrames: "Loop-masked frames",
		frameOffset: "Frame offset",
		rendition: "Rendition",
		meanHint: "Mean — more information",
		harmonicHint: "Harmonic mean — more information",
		worstFrameHint: "Worst frame — more information",
		mean: "Mean",
		meanVmafSeries: "mean VMAF",
		harmonic: "Harm.",
		min: "Min",
		max: "Max",
		worstFrame: "Worst frame",
		psnrMin: "PSNR min",
		psnrMax: "PSNR max",
		noFrameData: "No per-frame data for this report.",
		violinTitle: "VMAF distribution",
		violinHelp:
			"Uses every stored measured score. A subsampled run represents only its measured samples.\n\nThe outline is an approximate Gaussian density from 64 bins, with a bandwidth of two bins and the same peak width per series.\n\nCounts, mean, minimum and maximum use measured data. The white line marks the mean.",
		violinUnavailable: "Distribution unavailable",
		violinFrameCount: "{count} measured frames",
		violinSampleCount: "{count} measured samples (every {stride} frames)",
		hidePsnr: "Hide PSNR (dB)",
		showPsnr: "Show PSNR (dB)",
		noSeriesFrame:
			"No series selected — tick one or more above to plot the per-frame VMAF.",
		noSeriesData: "No per-frame data for the selected series.",
		noSeriesLadder:
			"No series selected — tick one or more above to plot the quality ladder.",
		scoreLegend:
			"Subjective-scale anchors: 20 ≈ bad · 40 ≈ poor · 60 ≈ fair · 80 ≈ good · 100 ≈ excellent",
		scoreLegendDisclaimer:
			"These are approximate anchors on a continuous scale, not interval boundaries or pass/fail criteria. Compare the same model and evaluation conditions, including display resolution and viewing distance. Some v1 models extend to 110.",
		sortBitrateAscending: "Sort by bitrate: low to high",
		sortBitrateDescending: "Sort by bitrate: high to low",
		startFrame: "Start frame",
		endFrame: "End frame",
		frameRangeCurrent: "Current frame range: {start}–{end}",
		frameRangeInvalid: "Start frame must not be greater than end frame.",
		frameRangeOutOfBounds: "Choose frames between {min} and {max}.",
	},
	notif: {
		unconfirmed: "Delivery unconfirmed",
		deleteConfirm: "Delete notification channel “{name}”?",

		// Page-level heading (E2E 2026-08-14: the one screen without an h1).
		pageHeading: "Notifications",
		pageHeadingSub: "Outbound channels and which product events they receive.",
		addChannel: "Add a channel",
		attempts: "attempts",
		channelName: "Channel name",
		channels: "Channels",
		createChannel: "Create channel",
		createFailed: "Could not create the channel.",
		credential: "Webhook credential",
		disable: "Disable",
		disabled: "Disabled",
		enable: "Enable",
		enabled: "Enabled",
		eventKinds: "Event kinds",
		genericWebhook: "Generic webhook",
		kind: "Kind",
		labelFilter: "Label filter (optional)",
		labelFilterHint:
			"Comma-separated; the rule matches a job carrying ANY of these labels. Empty = all events of the selected kinds.",
		needsWebhookCredential:
			"No NOTIFICATION_WEBHOOK credential yet — create one under Settings → Credentials first (the URL is vault material).",
		noChannelsYet: "No channels yet.",
		noDeliveriesYet: "No deliveries yet.",
		recentDeliveries: "Recent deliveries (read from the queue)",
		selectCredential: "Select a credential…",
	},
	/** The release-evidence screen (re-audit 2026-08-29, HIGH-7 / GO 11). */
	verification: {
		heading: "Verification runs",
		caption:
			"One row per harness run: the code and schema it ran against, the source bytes it read, every scenario's verdict, and the seal over the report it produced.",
		loading: "Loading verification runs…",
		loadFailed: "Could not load the verification runs.",
		noRuns: "No verification run has been recorded yet.",
		colRun: "Run",
		colKind: "Tier",
		colStatus: "State",
		colStarted: "Started",
		colCommit: "Commit",
		colCounts: "Verdicts",
		notSealed: "not sealed",
		drift: "schema drift",
		backToList: "All verification runs",
		fingerprint: "Fingerprint",
		commit: "Commit",
		checkoutMigration: "Checkout migration",
		dbMigration: "Database migration",
		driftLabel: "Schema drift",
		driftYes: "Yes — the checkout and the database are on different migrations",
		driftNo: "No",
		startedAt: "Started",
		finishedAt: "Finished",
		baseUrlOrigin: "Product origin",
		actor: "Actor",
		account: "Bitmovin account",
		resumedFrom: "Resumed from",
		resumeDecision: "Resume decision",
		source: "Source",
		sourceObject: "Source object",
		sourceIdentity: "Source identity",
		sourceIdentityUnknown: "not recorded",
		scenarios: "Scenarios",
		noOutcomes: "This run recorded no scenario outcome.",
		colScenario: "Scenario",
		colVerdict: "Verdict",
		colReason: "Reason",
		colEncoding: "Encoding",
		colChecks: "Checks",
		colPlanSha: "Plan digest",
		providerReadback: "Provider readback",
		noProviderReadback:
			"Nothing was read back from the provider — this run abandoned no encoding.",
		cleanup: "Cleanup",
		noCleanup: "No job had to be driven to a terminal state.",
		providerTerminal: "provider terminal",
		viewJob: "Open the encoding job",
		seal: "Report seal",
		reportPath: "Report path",
		reportSha: "Report SHA-256",
		sealValue: "Seal",
		sealAlgorithm: "Seal algorithm",
		sealKeyId: "Seal key ID",
		evidenceVersion: "Evidence format version",
		retentionUntil: "Evidence retained until",
		sealedAt: "Sealed at",
		refreshFailed: "Could not refresh — showing the last loaded state.",
		lastUpdated: "Last updated",
		liveEvidence: "Live delivery evidence",
		noLiveEvidence:
			"No live evidence tuple was recorded — no live scenario in this run reached its samples.",
		evidenceComplete: "complete",
		evidenceIncomplete: "incomplete",
		evidenceAiring: "Airing",
		evidenceProbes: "Probes",
		evidenceMedia: "Media witnessed",
		evidenceProgression: "Progression",
		evidenceMissing: "Missing",
	},
	hevcV2: {
		startModeConflict:
			"HEVCv2 uses SMART_PASS on the video stream. Clear the saved job mode in Encoding.",
		clearStartMode: "Clear job encoding mode",
		incompatibleCrf:
			"Clear CRF and buffer size factor in the Per-Title settings for HEVCv2.",
		incompatibleQp:
			"Clear the HEVCv2 target QP in the H.265 Per-Title settings.",
		clearPerTitle: "Remove incompatible settings",
		incompatibleHeaders:
			"HEVCv2 cannot use the H.265 AUD or B-pyramid settings. Clear them or switch back to H265.",
		clearHeaders: "Clear AUD and B-pyramid settings",
		mctf: "Motion compensated temporal filtering (MCTF)",
		mctfHelp:
			"Unset uses the provider default. OFF disables temporal filtering; AUTO and ON are explicit settings. This changes codec filtering, not Per-Title TargetQualityQP.",
		perceptualConfig: "Perceptual quality configuration",
		perceptualHelp:
			"Unset omits the entire configuration. With native HEVCv2 SMART_PASS, Unset uses CQP; selecting PERCEPTUAL_QUALITY_MODE switches rate control to PQP, even when perceptualEncodingMode is OFF. OFF requests perceptual encoding disabled; it does not restore CQP. These settings do not guarantee fewer low-quality frames.",
		perceptualEncodingMode: "Perceptual encoding mode",
		perceptualStrength: "Perceptual strength",
		perceptualPenaltyStrength: "Perceptual penalty strength",
		perceptualPenaltyKnee: "Perceptual penalty knee",
		perceptualTemporalStrength: "Perceptual temporal strength",
		pixelPerDegree: "Pixels per degree",
		unitRange: "Optional value from 0 to 1. Unset uses the provider default.",
		positiveRange: "Optional positive value. Unset uses the provider default.",

		advanced: "Advanced HEVCv2",
		off: "Off",
		bcfOverride: "BCF override",
		bcfVersion: "BCF version",
		encoderDefault: "Encoder default",
		profileHelp:
			"Encoder {version} can use its built-in HEVCv2 settings. Choose BCF override to specify a BCF version.",
		versionRequired:
			"Pin the encoder to {version} to use the HEVCv2 encoder default.",
		profileAlone: "Select HEVCv2 for every video or turn HEVCv2 off.",
		mixed:
			"HEVCv2 requires every video rung to use HEVCv2 with SMART_PASS. In Encoding, choose Encoder default or BCF override.",
		unavailable: "HEVCv2 is unavailable for the selected account.",
		jsonOnly:
			"Save this HEVCv2 plan as JSON. Template YAML export is unavailable.",
	},
	heartbeatWebhook: {
		slots:
			"The encoding already has five hooks. Other applications' hooks are preserved; Poll continues.",
		ambiguous:
			"The registration outcome is uncertain. Checking provider ownership before retry or cleanup; Poll continues.",
		providerFailed:
			"Provider registration failed. Check account permissions and connectivity; Poll continues.",
		budget: "Waiting for the next reconciliation budget; Poll continues.",
		modeLabel: "Registration mode",
		modeLegacy: "Legacy account-wide",
		title: "Heartbeat webhook cadence",
		intro:
			"Heartbeat is registered separately for each live encoding. Unsupported or unknown encoder versions use regular status checks. Changes apply to new runs; existing runs keep their interval.",
		intervalLabel: "Requested interval (seconds)",
		intervalHint:
			"1–{max}; 0 turns heartbeat off. Actual receipt intervals may differ.",
		effective: "Configured interval: {interval} s — {source}",
		effectiveOff: "Effective now: no hook registered — {source}",
		sourceGui: "set on this screen",
		sourceEnv: "from the deployment environment",
		sourceDefault: "the code default",
		envDefault: "Deployment default: {interval} s",
		envDefaultOff: "Deployment default: no hook",
		codeDefault:
			"The deployment environment sets nothing; the code default is {interval} s",
		save: "Save",
		reset: "Use the deployment default",
		saved:
			"Saved. The interval applies to new runs. Existing runs keep their interval.",
		resetDone: "Reverted to the deployment default.",
		loadFailed: "Failed to load the heartbeat cadence",
		invalid: "Whole numbers only: interval 0 or 1–{maxInterval}.",
	},
	usage: {
		loadedLabels: "{loaded} / {total} labels loaded",
		partialLabelSearch:
			"Search filters loaded labels. More labels are loading.",
		findExactLabel: "Find exact label",
		exactLabelMissing: "No label with this exact name.",
		labelCatalogHint:
			"Labels from Bitmovin; the list may be up to one minute old.",
		noLabels: "No labels available to select.",
		labelFilters: "Filter by label",
		searchLabels: "Find a label",
		noMatchingLabels: "No labels match your search.",
		clearLabel: "Clear label filter",
		label: "Encoding label",
		allLabels: "All encoding usage",
		labelSubtitle:
			"Encoding statistics for {label}, including usage outside this application.",
		labelHint:
			"Select one provider label. Label statistics combine VOD and Live, are read on demand for up to 90 days, and are not stored locally. Labels containing commas cannot be selected individually.",
		labelCombinedHint:
			"One encoding may carry several labels. This view shows only the selected label and does not sum overlapping labels. Live Units are unavailable in label statistics.",
		combined: "VOD + Live",
		labelsLoadFailed: "Could not load encoding labels",
		retryLabels: "Retry labels",
		labelIncomplete:
			"Label statistics have unavailable values for {count} day(s). Gaps and incomplete period totals are not shown as zero.",
		billableEgressTitle: "Billable transfer per day (GiB)",
		account: "Bitmovin account",
		noAccounts: "No Bitmovin account configured",
		fromDate: "From (UTC)",
		toDate: "To (UTC)",
		applyRange: "Show range",
		selectedRange: "Selected period: {from} — {to} (UTC)",
		autoQueued: "Waiting to update latest statistics",
		autoRunning: "Updating latest statistics",
		autoRetry: "Retry latest statistics",
		backfill: "Import statistics for this period",
		backfillHint:
			"Includes all encoding usage reported for this account, including jobs run outside this application. Existing statistics are refreshed.",
		backfillqueued: "Waiting to import",
		backfillrunning: "Importing",
		backfillcompleted: "Import complete",
		backfillfailed: "Import failed",
		backfillRows: "{count} daily records saved",
		backfillFailed: "Could not import statistics. Try again.",
		incomplete:
			"Statistics are missing for {count} day(s). Totals and trends include only the available data.",

		subtitle:
			"Account-wide encoding statistics from Bitmovin, including jobs run outside this application.",
		negativeMinutes:
			"The reported billable minutes include negative values. Review the breakdown; displayed values have not been adjusted.",
		minutesTitle: "Encoding minutes per day (billable)",
		breakdownTitle: "Codec × resolution",
		breakdownNote:
			"Encoding stream breakdown; feature and transmuxing minutes are separate.",
		classBreakdownNote:
			"SD, HD and UHD are provider resolution classes, not exact dimensions.",
		missingCodecRecords:
			"{count} records lack a codec breakdown; this table is incomplete.",
		otherApiValues: "Other API values",
		otherApiValuesNote:
			"Feature and transmuxing values are not added to encoding minutes. Negative values are preserved as reported; their meaning is not inferred.",
		featureMinutes: "Feature minutes",
		transmuxingMinutes: "Transmuxing minutes",
		liveUnits: "Live Units",
		notRetrieved: "Not retrieved",
		liveUnitsNote:
			"Live HD Units come from the separate Live options statistics API. Daily encoding minutes are a separate metric, not a Custom Live-only total, and are never converted into Units. Provider statistics may be revised after this read.",
		liveUnitsTitle: "Live HD units per day",
		liveMetric: "Live chart metric",
		liveMinutesMetric: "Live: encoding minutes (billable)",
		liveUnitsMissing:
			"Live HD Units are missing for {count} day(s) across the selected accounts. Gaps and the period total are not shown as zero.",
		rawTime: "timeEncoded (raw API value)",
		rawTimeNote:
			"The unit and aggregation meaning are unverified for timeEncoded. It is not displayed as output hours or used for billing calculations.",
		period7: "7 days",
		period30: "30 days",
		period90: "90 days",
		allAccounts: "All accounts",
		vod: "VOD",
		live: "Live",
		totalMinutes: "Encoding minutes (billable)",
		totalEncoded: "Output time (API-reported)",
		refreshedAt: "Statistics as of {time}",
		neverRefreshed:
			"Statistics have not been read yet for every account and kind — Bitmovin's daily statistics are read within a minute of startup and every 6 hours after that.",
		pendingDays:
			"{count} day(s) in this range are newer than the last read (Bitmovin settles daily totals late; the next read covers them).",
		loadFailed: "Failed to load usage",
		empty: "No usage in this period",
		emptyBreakdown:
			"No codec × resolution breakdown was returned for this period",
		bucket: "Bucket",
		codec: "Codec",
		resolution: "Resolution",
		minutes: "Billable minutes (API-reported)",
		encodedTime: "Output time (API-reported)",
		retentionNote:
			"Historical statistics are stored locally. Available history depends on the data returned by Bitmovin.",
	},
	pageTitles: {
		fileQc: "File QC",
		errorDefinitions: "Error definitions",
		verification: "Verification runs",
		verificationRun: "Verification run",
		playerSettings: "Player settings",
		apiCoverage: "API coverage",
		features: "Features",
		reset: "Reset data",
		apiTokens: "API tokens",
		dashboard: "Dashboard",
		watchFolders: "Watch folders",
		notFound: "Page not found",
		notifications: "Notifications",
		signIn: "Sign in",
		setup: "First-boot setup",
		changePassword: "Change password",
		users: "Users",
		vodJobs: "VOD Jobs",
		vodJob: "VOD Job",
		newVodJob: "New VOD Job",
		liveChannels: "Live Channels",
		liveChannel: "Live Channel",
		newLiveChannel: "New Live Channel",
		pseudoLiveFeeds: "Pseudo-Live Feeds",
		feederSession: "Feeder Session",
		vmafLab: "VMAF Lab",
		vmafReport: "VMAF Report",
		compareVmafReports: "Compare VMAF Reports",
		storage: "Storage",
		presets: "Templates & presets",
		templates: "Templates",
		settings: "Settings",
		bitmovinAccounts: "Bitmovin accounts",
		// . The heading was renamed and this was not, so the tab
		// said "Storage credentials" over a page titled "Credentials" —
		// invisible to jsdom, which renders components and not metadata.
		storageCredentials: "Credentials",
		infrastructure: "Infrastructure",
		live: "Live",
		webhooks: "Webhooks",
	},
	lifecycle: {
		/* Lifecycle durations shown here must be measured and include their sample counts. */
		aria: "Encoder lifecycle",
		readyToStart: "Ready to start",
		s1: "Start requested",
		s1Hint:
			"Encoder not running. A manual start or the schedule's START row boots it.",
		s1ErrorHint:
			"Channel is in ERROR — the encoder may still be up on Bitmovin (Stop releases it). A start from here resumes provisioning.",
		// Use amber while provider status is unconfirmed. Once the provider confirms an encoding has ended,
		// the lifecycle hint must not imply that the encoder may still be running.
		providerUnknownHint:
			"Last Bitmovin reading {status} ({at}){unavailableSince}",
		providerUnavailableSince: " (no update since {since})",
		providerUnobservedHint: "No Bitmovin status recorded",
		providerUnknownNever: "never",
		providerTerminalHint:
			"Bitmovin reported this run's encoding {status} at {at}.",
		inputUnobserved: "Waiting for input data",
		inputUnavailable: "No input data",
		inputUnobservedHint:
			"Input connection status is not available for this run.",
		s2: "Instance booting",
		s2Hint:
			"Bitmovin is provisioning the encoder instance. Startup time varies by region and configuration. View past measurements under Live in Settings. Input cannot be received yet.",
		s3: "Waiting for input",
		s3Hint:
			"The encoder is up and listening. Nothing is broadcast yet — slates and output need a CONNECTED input. Connect your feed (or a feeder); slate content can already be registered.",
		s4: "Input connected",
		s4Hint:
			"The encoder is receiving and encoding input. Check the generated output or open a preview to verify playback.",
		s7: "Stopped",
		s7Hint:
			"While stopping, wait for completion. An ended encoding cannot be restarted. After stopping, Start new run creates a new encoder. Register insertable content again for that run.",
	},
	liveDelivery: {
		filter: "Delivery",
		filterHelp:
			"Search all channels. v1 candidates have Generic S3, channel.m3u8 and numbered video TS files. Check the source in channel details. The v2 option lists Live Media Ingest outputs.",
		manifests: "HLS / DASH",
		v1: "MediaPackage v1 candidates",
		ingest: "Live Media Ingest (incl. v2)",
		msl5: "Akamai MSL5",
		moq: "MoQ",
		prefix: "v1 source",
		prefixHelp:
			"Set source.prefix in the relay configuration to this S3 prefix. Update it for each broadcast.",
	},
	live: {
		retiredVideo:
			"This video configuration can no longer start a broadcast. Use Copy settings and edit to review the preset and H.264 slice count (1–135).",
		retiredAudio:
			"AC3 and EAC3 can no longer start a broadcast. Choose Copy settings and edit, then Edit JSON to update the audio settings.",
		retiredAudioChecks: "Related audio diagnostics ({n})",
		retiredTrack: "Live cannot start with this audio codec.",
		retiredMuxing: "The selected output format cannot carry this audio track.",
		retiredContainer:
			"For Dolby Digital or Dolby Digital Plus, choose fMP4. To keep {kind}, you can use AAC instead.",
		retiredManifest:
			"This output is not referenced by a playable manifest. Check the manifest format and the video and audio muxing selections.",
		retiredAudioEdit:
			"Change the audio codec from AC3 to DD (Dolby Digital) or EAC3 to DDPLUS (Dolby Digital Plus). Remove cutoffFrequency from those tracks if present, review channelLayout, then select Load plan.",
		retiredOutput:
			"SFTP output can no longer start a broadcast. Use Copy settings and edit to change the output.",
		setup: {
			...liveEvaluationSetup,
			missing: "Required fields",
			preset: "Delivery preset",
			standard: "Standard Live",
			"mediapackage-v1": "For MediaPackage v1 (HLS / TS)",
			"mediapackage-v1Help":
				"Choose the relay’s Generic S3 credential. It reads channel.m3u8, video.m3u8 and TS segments with H.264 and AAC from one private folder. Configure the relay and the v1 channel separately.",
			"cmaf-abr": "For MediaPackage v2 (CMAF, 25 fps)",
			"cmaf-abrHelp":
				"Select a Live Media Ingest credential for the relay. The encoder publishes two video tracks and one audio track at the ingest root. MediaPackage generates HLS and DASH.",
			msl5: "Akamai MSL5 · CMAF",
			msl5Help:
				"Choose an Akamai MSL credential for a provisioned MSL5 stream. Select the matching stream format in Output and use encoder 2.283.0 or newer.",
			moq: "MoQ · fMP4 200 ms",
			moqHelp:
				"Choose a MoQ credential. The relay and player must support the selected draft. This preset uses Custom Live, 720p30 and 200 ms segments. Segment duration is independent of end-to-end latency.",
			draft: "Choose the MoQT draft supported by the relay and player.",
			keep: "Keep your current edits in this tab",
			open: "Open the selected preset in a new tab",
			account: "Manage Bitmovin accounts in a new tab",
			region:
				"Choose a deployment region close to the source. AUTO lets Bitmovin choose. Selecting an account applies its region and encoder defaults.",
			encoder:
				"STABLE and BETA follow release channels. Pin a version to request a specific encoder build.",
			selectProvider: "Select a {provider} credential",
			bucket: "Use the bucket read by the v1 relay.",
			prefix: "Output prefix",
			prefixHelp:
				"Use a fresh prefix per broadcast. Set the same prefix on the relay. Later runs use a subfolder under runs/.",
			generate: "Generate",
			invalidBucket:
				"Use 3 to 63 lowercase letters, digits, dots or hyphens. Start and end with a letter or digit.",
			invalidPrefix:
				"Use a new prefix of up to 775 characters. Start each folder name with a letter or digit and use only A–Z, a–z, 0–9, dot, hyphen or underscore.",
			relayWindow:
				"Set a positive HLS timeshift covering at most 256 TS segments. Use the video segment length from Packaging.",
			relayTags:
				"The v1 relay accepts only muxed video and audio. Set closed captions to NONE and remove DVB subtitles, additional media groups, custom tags and SCTE-35 markers.",
			invalidRelay:
				"The v1 relay needs one H.264 + AAC TS stream, video-%number%.ts, video.m3u8 and channel.m3u8 in the same private folder. Check the ladder, packaging and HLS settings.",
		},
		cancelStartFailed:
			"Start cancellation could not be requested. Please retry.",
		cancelStartAccepted: "Start cancellation requested.",
		cancelStartPending: "Cancelling start",
		cancelStart: "Cancel start",
		title: "Live Channels",
		newChannel: "New Live Channel",
		inventory: {
			title: "Live encoder inventory",
			hint: "Manual snapshot, not proof of ownership. Needs review includes untracked encoders and encoders on stopped channels; these may belong to other tools. Nothing is stopped automatically.",
			account: "Bitmovin account",
			select: "Select an account",
			check: "Check now",
			checking: "Checking…",
			unknown: "Not checked; count unknown",
			failed:
				"Check failed; count unknown. Retry, or ask an administrator to inspect larger inventories.",
			summary:
				"Needs review: {count} · Non-terminal: {running} · Untracked: {unexplained} · Terminal-channel mismatch: {contradicted} · Provisioning: {inFlight}",
			checked: "Checked at:",
		},
		actions: "Actions",
		loadFailed: "Failed to load live channels.",
		encodingId: "Encoding id",
		emptyHint: "No live channels yet — create one with “New Live Channel”.",
		stopBeforeDeleting: "Stop the channel before deleting",
		deleteConfirm:
			"Removes the channel, its feeder sessions, heartbeats and live VMAF reports. The Bitmovin encoding (if any) is left untouched. This cannot be undone.",
		deleteNamed: "Delete “{name}”?",
		deleteTitle: "Delete this channel?",
		deleteFailed: "Delete failed",
		loadMore: "Load more",
		// Live-list columns, filters and sorting let operators compare channels without opening each detail page.
		list: {
			health: "Health",
			nextEvent: "Next event",
			runtime: "Runtime",
			filter: "Show",
			filterAll: "All",
			filterActive: "Active",
			filterError: "Needs attention",
			filterErrorHint:
				"Needs attention is wider than the ERROR status: it also covers every anomaly the Health column shows — an open alert, a heartbeat that stopped answering, a failed feeder, or an output that stopped advancing.",
			filterSoon: "Scheduled soon",
			sort: "Sort",
			sortAnomaly: "Anomalies first",
			sortCreated: "Newest first",
			searchPlaceholder: "Filter by name",
			scopeNote:
				"Filtering and sorting apply to the {count} channels loaded so far — load more to include the rest.",
			matchNone: "No channel matches this filter.",
			countdownDue: "due now",
			countdownIn: "in {duration}",
			elapsed: "{duration} elapsed",
			remaining: "{duration} to cap",
			noCap: "no runtime cap",
			capExceeded: "past its runtime cap",
			outputAdvancing: "Advancing",
			lastOutput: "Last output",
			outputAdvanced: "Advancement observed",
			outputStalled: "Stalled",
			outputEnded: "Ended (ENDLIST)",
			outputUnobserved: "Not observed",
			feederLabel: "Feeder",
			feederErrors: "{count} failed",
		},
		channelLoadFailed: "Failed to load the live channel.",
		loadingChannel: "Loading live channel",
		// Primary labels describe input and monitoring tasks; heartbeat names the collection mechanism.
		ingestCoordinates: "Input endpoint",
		planUnavailableHints: "Plan unavailable — cannot derive connection hints.",
		heartbeat: "Input & encoder state",
		history: "History",
		ladder: "Ladder",
		lastRun: "Last broadcast",
		push: {
			pollOnly: "Regular status checks only (encoder unsupported)",
			perEncoding: "Per encoding + customData",
			pendingVersion:
				"Waiting for a supported resolved version (Poll continues)",
		},
		metrics: {
			bit: "Input bitrate",
			seg: "Segment processing time",
			hls: "Time since HLS update",
			rebuf: "Rebuffering rate",
			fps: "Frame rate",
			key: "Keyframe interval",
			corrupt: "Corrupt packet delta",
			views: "Concurrent viewers",
			plotSeconds: "s",
			plotPackets: "packets",
			plotViewers: "viewers",
			plotAverage: "Avg",
			plotMaximum: "Max",
			plotStream: "Video #{id}",
			plotSingle: "Video",
			plotPeriod: "Prior {n} s",
			plotEmpty: "No observations",
			plotMissing: "Missing",
			plotUnsupported: "N/A",
			plotUnlinked: "Not linked",
			plotError: "Failed to load",
			plotPartial: "Partial data",
			plotStale: "Stale",
			plotPending: "Pending",
			plotTruncated: "Earlier data omitted before {time}",
			plotBaseline: "First sample",
			plotReset: "Counter reset",
			plotOverlap: "Overlapping interval",
			plotObserved: "Observed {time}",
			plotSlider: "Time on {name}",
			plotHint:
				"Use the arrow keys to select a time, Home and End for the bounds, and Escape to resume following.",
			title: "Detailed charts",
			pop: "Open in window",
			tab: "Open in a new tab",
			blocked: "The window could not open.",
			width: "Timeline and chart widths",
			resize: "Drag to resize",
			sizes: "Left {left} px, right {right} px",
			reset: "Reset widths",
			equal: "Equal widths",
			handleHint:
				"Use the arrow keys to resize. Hold Shift for larger steps. Press Enter to reset.",
			latest: "Latest",
			end: "End",
			before: "Previous observation",
			after: "Next observation",
			range: "Time range",
			minutes: "{n} min",
			pick: "Select metrics",
			choose: "Choose one or more metrics.",
			defaultSelection: "Restore defaults",
			apply: "Apply",
			cancel: "Cancel",
			stream: "Video stream",
			chooseStream: "Select a video",
			loading: "Loading charts…",
			failed: "Could not load charts.",
			stale: "Update failed · Last fetched {time}",
			revoked: "Access could not be verified. Reload the page.",
			waiting: "No observations to display.",
			showing: "Shown",
			pinned: "Pinned to run #{n}",
			ended: "Ended",
			legend: "About these metrics",
			inputHelp:
				"Input values describe the selected video. Corrupt packets are the increase between observations.",
			segmentHelp:
				"Processing time is the mean per segment. HLS shows elapsed time since the last update at each observation.",
			viewerHelp:
				"Viewer metrics show mean rebuffering and peak concurrent viewers per completed minute.",
			timeHelp:
				"Select a time to pause live tracking. Gaps indicate missing observations.",
			clock: "Select a time",
			history: "Broadcast history",
			quality: "Playback quality",
			monitor: "Broadcast monitoring",
			observed: "Broadcast measurements",
			close: "Close",
		},
		/** Stream health (2026-08-23): the three-layer at-a-glance answer. */
		health: {
			diagnosis: {
				ENDED: "Historical record of an ended broadcast.",
				UNKNOWN:
					"Current input health is unconfirmed. Check notification reception and the input source.",
				INPUT_WAITING:
					"Waiting for input. Check the sender's destination and start sending.",
				INPUT_LOST:
					"Input loss or an input error detected. Check the sender and network.",
				OUTPUT_STALLED: "Output updates have stalled. Check output details.",
				OUTPUT_AWAITING:
					"Waiting for the first media segment at the output destination.",
				OUTPUT_UNKNOWN:
					"Input connection confirmed; output updates are unconfirmed.",
				PUSH_UNAVAILABLE:
					"No recent Push update; displaying Poll. This does not mean the broadcast stopped.",
				HEALTHY:
					"Input connection and output updates confirmed, not a guarantee of viewer playback.",
			},
			source: "Evidence: {source}",
			qualityTitle: "Input quality: {count} observations",
			qualityHint:
				"Input heuristics only. Average frame rate and maximum GOP cover the last minute; these do not validate output settings.",
			packetStalled:
				"Input {streamIndex} ({mediaType}): no packet for {ageSeconds}s. Check the sender.",
			rateLow:
				"Video input {streamIndex}: average {actualFps} fps / declared {declaredFps} fps. Check sender load and frame drops.",
			gopLong:
				"Video input {streamIndex}: maximum GOP {maximumMs} ms. Check the sender's keyframe interval.",
			packetGrowth:
				"Dropped or corrupt packets increased by {count} since the previous sample. Check the sender and network.",
			panelTitle: "Delivery status",
			noReceipt: "No notification",
			inputChangedAt: "Last input change notification",
			manifestReadyAt: "Manifest ready notification",
			sources:
				"Recent Push takes priority, with Poll fallback. Output monitoring is independent. Historical state lines follow Push where it was received and Poll elsewhere. Alert counts use Poll data. Input change and manifest ready times show when notifications arrived. Use the player to check playback.",
			ingestDetails: "Input details",
			lastSeen: "Last seen {when}",
			laneAlerts: "Open alerts: {count}",
			laneAlertsUnknown: "Open alerts: Unknown",
			ended: "Ended",
			starting: "Starting",
			encoderIp: "Encoder IP",
			region: "Region",
			latestWarning: "Latest warning",
			noWarning: "No warnings",
			outputNotObserved: "Not observed yet",
			edgeDelayMax: "Maximum edge delay",
			seconds: "{s}s",
			toManifests: "Playback links",
			droppedCounts: "Total {total} (+{delta} since last sample)",
			ingest: "Input",
			encoder: "Encoder",
			output: "Output",
			ok: "Healthy",
			down: "Not detected",
			unobservable: "No HLS data",
			stale:
				"No Poll status sample within 90 seconds. This is separate from Push reception or a broadcast stopping.",
			timelineTitle: "Broadcast timeline",
			stateHistory: "Observed states",
			stateHistoryDescription:
				"Observed input, encoder and output states follow. Unchanged intermediate samples are omitted. Unobserved times are not inferred.",
			stateHistoryEmpty: "No state observations are available.",
			eventStartRequested: "Start requested",
			eventQueued: "Queued",
			eventRunning: "Encoder running",
			eventInputConnected: "Input connected",
			eventInputDisconnected: "Input disconnected",
			eventInputReconnected: "Input reconnected",
			timelineSources: "Connection events: Push / state lines: Poll",
			timelineSourcesPush:
				"Connection events: Push / state lines: Push where received, Poll elsewhere",
			pushLanesTruncated:
				"Only the most recent Push receipts drew the state lines; earlier stretches are drawn from Poll.",
			pushCoverage:
				"Push events include up to 100 events from the latest 300 receipts, not a complete history or proof of video reflection.",
			pushTruncated:
				"Showing recent notifications and events. Find earlier records in the receipt log.",
			pushLogLink: "Go to Push receipt log",
			eventOutputActive: "Output active",
			eventContentInserted: "Content insertion scheduled",
			eventContentStopped: "Content stop requested",
			eventStopped: "Encoder stopped",
			actionsTruncated:
				"Not every content action is shown — only the first 100 are.",
			eventScte35: "SCTE-35 cue",
			eventEsam: "ESAM signal",
			eventStopRequested: "Stop requested",
			eventRestartRequested: "Restart requested",
			eventTimeshiftReset: "Timeshift reset",
			startup: "Encoder startup time: {duration}",
			startingElapsed: "Encoder starting — {duration} elapsed",
			loading: "Loading stream health…",
			loadFailed: "Could not load stream health.",
			noData: "No Poll status samples for this broadcast yet.",
			truncated:
				"Timeline shows the last 24 hours of samples; earlier samples were cut off.",
		},
		ladderVideo: "Video renditions",
		ladderAudio: "Audio renditions",
		ladderOther: "Other renditions",
		ladderKey: "Key",
		ladderCodec: "Codec",
		ladderHeight: "Height",
		ladderBitrate: "Bitrate",
		ladderDetail: "Parameters",
		ladderParams: "{count} parameters",
		ladderParamsLabel: "Rendition {key} — full parameters",
		planUnavailableLadder:
			"The stored plan does not parse, so the ladder cannot be shown.",
		dvr: "DVR / timeshift",
		planUnavailableDvr: "Plan unavailable — DVR windows unknown.",
		// A file input is an upstream feature, separate from an AWS Input resource.
		feeders: "File input (pseudo-live)",
		contentInsertion: "Content insertion",
		dnsMappings: "DNS mappings",
		liveToVod: "Live-to-VOD",
		vmafCapture: "VMAF capture",
		stepTimeline: "Step timeline",
		stepLogUnavailable: "Step log unavailable for this channel.",
		// This section lists slate reservations rather than confirming what is on air. Keep its section key stable.
		slateNow: "Slate reservations",
		advanced: "Duplicate & template",
		dangerZone: "Delete this channel",
		dangerZoneLead:
			"Deleting removes the channel and its feeder sessions, heartbeats and live VMAF reports. The Bitmovin encoding is left alone.",
		cueNeedsRunning:
			"SCTE-35 cues can only be inserted into a RUNNING channel.",
		manifestUrlsDisclose: "Show every manifest URL",
		manifestUrlsDiscloseClose: "Hide manifest URLs",
		// Name the operator task; the provider encoder is a secondary detail.
		start: "Start channel",
		startNewRun: "Start a new run",
		retryAisaFinalization: "Retry finalization",
		retryAisaFinalizationDescription:
			"Retry the final processing for the ended run.",
		encoderStopped: "Stopped",
		encoderActive: "Encoder running",
		encoderStatusUnverified: "Encoder state unverified",
		recordedStatus: "Recorded {status}",
		runOutputGenerated: "Output generated",
		runErrorRecorded: "Error recorded",
		runOutputUnverified: "Output unverified",
		runPlaybackUnverified: "Playback unverified",
		ladderConfigured: "Configured ladder",
		ladderConfiguredSummary: "{count} configured",
		ladderConfiguredUnavailable: "No ladder in the channel plan",
		ladderObserved: "Observed ladder",
		ladderObservedEmpty: "No encoded streams recorded",
		ladderObservedUnavailable: "Output statistics unavailable",
		//  — the Akamai MSL output editor in the live wizard's
		// output step. Bitmovin authenticates the MSL output resource with the
		// account API key rather than a storage credential, and MSL takes four
		// required fields of its own, so the step offers a destination choice
		// rather than deriving the kind from whichever credential was picked.
		// (Our plan DOES carry an AKAMAI_MSL credential — the provisioned
		// stream id and event name are vault material since 2026-08-19.)
		outputDestination: "Destination",
		destinationStorage: "Object storage",
		destinationAkamaiMsl: "Akamai MSL",
		outputDestinationHelp:
			"Object storage writes segments to a bucket you hold credentials for. Akamai MSL delivers straight to a stream Akamai has provisioned for you.",
		mslStreamId: "Stream ID",
		mslStreamIdHelp: "The numeric stream id Akamai issued for this event.",
		mslEventName: "Event name",
		mslEventNameHelp: "The Akamai event name, exactly as provisioned.",
		mslStreamFormat: "Stream format",
		mslStreamFormatHelp:
			"This constrains the encoding, not just the label: DASH needs fMP4 segments and a DASH manifest, HLS needs TS segments and an HLS manifest, CMAF needs fMP4 and both manifests. The plan preview reports any mismatch before you submit.",
		mslVersion: "MSL protocol version",
		mslVersionHelp:
			"MSL5 requires encoder 2.283.0 or newer and uses a different segment-naming grammar, which this app derives for you. MSL4 stays the default until its EOL 2026-12-31. The Digest publishing credentials on the AKAMAI_MSL credential apply to MSL5 only — Bitmovin rejects them on an MSL4 output.",
		startResume: "Start channel (resume)",
		stop: "Stop channel",
		restart: "Restart channel",
		// Failure-toast labels use noun forms while action buttons use verb phrases.
		actionLabelStart: "Channel start",
		actionLabelStop: "Channel stop",
		actionLabelRestart: "Channel restart",
		actionLabelResetTimeshift: "Timeshift reset",
		actionLabelScte35: "SCTE-35 cue insertion",
		actionRejected: "{label} rejected: {message}",
		actionFailed: "{label} failed: {message}",
		actionFailedGeneric:
			"{label} failed. Refresh the page and try again; contact an administrator if it continues.",
		actionReasonUnknown:
			"The request could not be completed. Refresh the page and try again; if it still fails, contact an administrator.",
		errorDetails: "Error details",
		recordedFailure:
			"The live operation encountered a problem. Check the activity history and current channel state, then retry if appropriate.",
		actionAccepted: "{label} accepted.",
		duplicate: "Copy settings and edit",
		stopChannelTitle: "Stop the channel?",
		stopChannelBody:
			"Stops the channel's live encoding. Attached file-input sessions are stopped with it. Viewers lose the stream.",
		stopChannel: "Stop channel",
		restartChannelTitle: "Restart the channel?",
		restartChannelBody:
			"Restarts the running encoding — the stream is interrupted while the encoder comes back up.",
		restartChannel: "Restart channel",
		insertCue: "Insert SCTE-35 cue",
		cueDuration: "Cue duration (s)",
		cueEnqueued: "SCTE-35 cue enqueued.",
		sending: "Sending…",
		insertCueShort: "Insert cue",
		cueTargetsChanged:
			"The live run or encoder changed. Choose the targets again.",
		cueTargetAll: "Target all manifests",
		cueTargetMissing:
			"A selected manifest is unavailable. Review the targets before sending.",
		cueManifestMissing:
			"A selected manifest is unavailable. Review the targets before sending. An empty selection sends to all manifests.",
		cueClearMissing: "Clear unavailable selections",
		manifestsAllHint: "Manifests (none selected = all manifests)",
		channelWord: "channel",
	},
	heartbeat: {
		stream: "Stream",
		aspectRatio: "Aspect ratio",
		audioChannels: "Audio channels",
		audioChannelFormat: "Channel layout",
		initialMetadata:
			"Aspect ratio and audio channel metadata are captured at first connection.",
		type: "Type",
		codec: "Codec",
		resolution: "Resolution",
		rate: "Rate",
		bitrate: "Bitrate",
		keyframeAvg: "Keyframe avg (ms)",
		keyframeMax: "Keyframe max (ms)",
		keyframeLastMinute: "Keyframe last min. avg / max (ms)",
		noStreamDetails: "No per-stream details in the latest sample.",
		events: "Events",
		droppedVideo: "Dropped video",
		droppedAudio: "Dropped audio",
		corruptVideo: "Corrupt video",
		corruptAudio: "Corrupt audio",
		noHistory: "Waiting for heartbeat history",
		loadingHistory: "Loading heartbeat history",
	},
	pushLog: {
		title: "Push heartbeat receipts",
		hint: "Each verified receipt appears newest first, including retries. These records show past measurements. Details include the permitted telemetry fields. The latest page of the active run refreshes every two seconds while open in the foreground. Refresh pauses while inspecting details or viewing older or ended runs.",
		sampledAt: "Provider sample time",
		receivedAt: "App receipt time",
		auto: "Auto-refreshing",
		paused: "Auto-refresh paused",
		inspecting: "Inspecting · refresh paused",
		details: "Details",
		empty: "No Push receipts",
		history: "History",
		older: "Older receipts",
		latest: "Latest receipts",
		retry: "Retry",
		current: "Current run (follow restarts)",
		followLatest: "Follow latest run",
		latestEnded: "Run #{n} · Ended",
		poll: "Poll history",
	},
	heartbeatLog: {
		slowUploads: "Slow uploads ({count})",
		uploadStarted: "Started",
		showLocal: "UTC · Show local time",
		showUtc: "Local · Show UTC",
		openRun: "Open broadcast #{n} in Grafana",
		connectionOnly: "Continuous video playback was not measured.",
		longRange: "Zoom to 3 hours or less for playback analytics.",
		openGrafana: "Open in Grafana",
		title: "Heartbeat log",
		summary: "Push receipts and separate Poll history by run",
		run: "Run",
		operatorOnly: "The heartbeat log is available to operators.",
		noRuns: "This channel has not run yet, so there is no heartbeat log.",
		loading: "Loading the heartbeat log…",
		empty: "No heartbeat samples are kept for this run.",
		eventsTitle: "Encoder events (as of the newest sample)",
		noEvents: "The encoder has reported no events for this run.",
		export: "Export JSON (admin)",
		summaryLine:
			"Heartbeat · {samples} samples · observed input {connectedSeconds} s · fresh manifest {outputSeconds} s · {warnings} warning/error events",
		rowsPruned: "samples pruned before the summary",
		time: "Time",
		ingest: "Input",
		incomingMbps: "In Mbps",
		fps: "fps",
		keyframe: "Keyframe avg / max (ms)",
		packets: "Dropped V/A · corrupt V/A",
		manifestAge: "Manifest age (s)",
		segmentMean: "Segment mean (ms)",
		events: "Events",
		raw: "Raw",
		rawToggle: "JSON",
		rowsLoaded: "{count} rows loaded",
		loadMore: "Load more",
		columnsHint:
			"Poll samples are collected about every 30 seconds and can be exported as JSON. Bitrate, fps and keyFrameIntervalAvg / Max come from the first video stream. Manifest age is measured from the latest HLS update. Each row lists newly observed events. JSON details show all recorded fields.",
	},
	dvr: {
		fullResetTitle: "Reset the timeshift history?",
		fullResetAll: "This affects all manifests.",
		fullResetSelection: "This affects the selected manifests ({count}).",
		fullResetEffect:
			"Each manifest will keep only the latest segment. DASH may keep additional segments depending on its live edge offset. Viewers will lose access to earlier playback.",
		fullResetAction: "Reset history",
		runUnavailable:
			"Unable to match this broadcast to an encoder. Refresh the page.",
		resetTitle: "Reset timeshift (RUNNING only)",
		resetEnqueued:
			"Reset enqueued — it is applied to the running encoding shortly.",
		residualPeriod: "Residual period (s)",
		offsetSeconds: "Offset (s)",
		resetting: "Resetting…",
		reset: "Reset timeshift",
		cutoff: "Remove segments through (UTC)",
		cutoffHelp:
			"Remove segments starting at or before this UTC time. A future time cuts to the live edge.",
		resetSequence:
			"Restart HLS media sequence at 0. Use only before playback starts. Active players may stall.",
		version:
			"UTC cuts and HLS sequence resets require encoder 2.295.0 or later.",
		invalid:
			"Use a UTC timestamp such as 2026-12-15T12:34:56Z or a non-negative number of seconds.",
		shiftArchiveStart: "Move the MP4 archive start",
	},
	feeder: {
		pickChannel: "Channel",
		title: "File input (pseudo-live)",
		loadFailed: "Failed to load feeder sessions.",
		session: "Session",
		channel: "Channel",
		protocol: "Protocol",
		source: "Source",
		started: "Started",
		stop: "Stop",
		noSessions: "No feeder sessions for this channel yet.",
		browseStorage: "Browse storage…",
		rtmpPush: "RTMP push",
		srtCaller: "SRT Caller",
		noPassphrase: "No passphrase",
		sourceObject: "Input file (MP4)",
		pickViaBrowse: "Pick via Browse storage…",
		rtmpUrl: "RTMP URL",
		rtmpUrlPlaceholder: "rtmp://<encoder-ip>/live",
		streamKey: "Stream key",
		srtHost: "SRT host",
		srtPort: "SRT port",
		passphraseCredential: "Passphrase credential",
		hideForm: "Hide form",
		revealFill: "Reveal key & fill",
		revealing: "Revealing…",
		showKey: "Show key",
		hideKey: "Hide key",
		inputDestinationPreparing: "The input destination is being prepared.",
		keyContextUnavailable:
			"The stream-key context is not available. Check the channel's Bitmovin account, or wait for input provisioning to complete.",
		revealNone:
			"No stream key is assigned to this encoding yet — it appears once the channel is RUNNING.",
		revealFailed: "Could not reveal the stream key.",
		revealMultiple:
			"Multiple keys are assigned to this encoding (primary + backup points) — pick and reveal the right one in Settings \u2192 Live \u2192 Stream keys.",
		staticKeyHint:
			"Static ingest takes the ASSIGNED key's revealed value — the plan's own key is refused.",
		newSession: "Start file input",
		// : ffmpeg pushed healthily for 9.5 minutes into a session the
		// encoder never bound. The worker now recycles such pushes on its own.
		// : PUSHING with no heartbeat to confirm it is unconfirmed, not
		// healthy — the badge used to read the absence of information as PUSHING.
		pushingUnconfirmed:
			"A feeder reports PUSHING, but the channel has no recent heartbeat to confirm the encoder is receiving it. Treat the push as unconfirmed until a heartbeat arrives.",
		pushingNotBound:
			"A feeder is pushing but the encoder has not bound any input. It retries with a fresh connection automatically; if this persists, check the ingest coordinates and the source file, or stop and recreate the feeder.",
		inputConfirmed:
			"Input confirmed — the live encoder reports that it is receiving this file input.",
		prefilledFromEncoderIp:
			"Prefilled from the channel's encoder IP — editable",
		encoderIpUnknownRunning:
			"Encoder IP unknown until the channel is RUNNING — fill manually or wait",
		prefilledFromEncoderIpShort: "Prefilled from the channel's encoder IP",
		encoderIpUnknown: "Encoder IP unknown until RUNNING",
		prefilledFromSrtPort: "Prefilled from the channel's SRT listener port",
		srtPortRange: "Bitmovin SRT listener ports are 2088–2091",
		creating: "Creating…",
		startSession: "Start file input",
		// : the immediate switch is two-phase, like the scheduled one.
		switchFromActive: "Switch from the active feeder (stage first, then swap)",
		switchFromActiveHint:
			"The new source is downloaded, probed and checked against the running feed before anything stops. The active feeder is stopped only once the new one is ready, and the new push starts after the old one is confirmed gone — dead air is preferred over two pushes at one ingest.",
		switchSession: "Stage and switch",
		phaseStaging: "staging",
		phaseReady: "ready — holding for the switch",
		stopBeforeDeleting: "Stop the session before deleting",
		deleteTitle: "Delete this feeder session?",
		deleteConfirm:
			"Removes the session and its log tail and loop boundaries. A running push is not touched. This cannot be undone.",
		stopTitle: "Stop feeder session?",
		stopBody:
			"Stops the push (stop request → 5s grace → forced termination). Sessions are one-shot — to feed again, create a new session.",
		stopSession: "Stop session",
		detailLoadFailed: "Failed to load the feeder session.",
		loadingSession: "Loading feeder session",
		sessionWord: "file-input session",
		sessionDetailTitle: "File input session",
		detailLead:
			"Review the saved MP4 being repeated into this live channel, its input destination and its current state.",
		inputDestination: "Input destination",
		technicalInformation: "Technical information",
		resourceId: "Resource ID",
		channelResourceId: "Live channel ID",
		diagnostics: "Diagnostics",
		diagnosticsLead:
			"Operational details available to administrators and support.",
		diagnosticsLoading: "Loading diagnostics…",
		diagnosticsLoadFailed: "Could not load diagnostics.",
		ownerHost: "Execution host",
		processId: "Process identifier",
		processGoneAt: "Exit confirmed at",
		recordedFailure: "Recorded failure",
		notAvailable: "Not available",
		internalFailure:
			"The file input could not continue. Ask an administrator to review Diagnostics.",
		timing: "Timing",
		loop: "Loop",
		wallClock: "Wall clock",
		streamTime: "Stream time (s)",
		noLogLines: "No log lines yet.",
	},
	// #259: localize typed attributes/planned normalization; preserve values and legacy prose.
	mediaDifference: {
		videoStream: "video stream",
		videoCodec: "video codec",
		resolution: "resolution",
		frameRate: "frame rate",
		h264Profile: "H.264 profile",
		h264Level: "H.264 level",
		pixelFormat: "pixel format",
		audioStreams: "audio streams",
		audioCodec: "audio codec",
		audioSampleRate: "audio sample rate",
		audioChannels: "audio channels",
		videoPosition: "video stream position",
		container: "container",
		kind: "media kind",
		unknown: "Unknown attribute",
		present: "present",
		absent: "absent",
		willReencode: " (will be re-encoded to match)",
	},
	feederError: {
		ingestUnsatisfied:
			"Source cannot satisfy the channel's ingest: {detail}. The encoder would accept the connection and publish nothing.",
		sourceMismatch:
			"Source does not match what this channel is ingesting ({origin}) — the encoder would warn on the attribute change and drop the input, leaving the playlist advancing on a frozen picture:\n{differences}",
		slatePosition:
			"Slate clip does not match the live stream: Bitmovin requires the video stream at stream position 0, and this file carries {found} there. The content would register as READY and then fail at insert time.",
		slateMismatch:
			"Slate clip does not match the live stream, so the insert would fail at air time even though the content registers as READY:\n{differences}",
		// C36: stills are admitted since ; renders only for rows refused before that.
		slateImage:
			"The still-image slate could not be registered. Use a JPG or PNG and set a display duration when inserting.",
		// What a `sourceMismatch` was compared against — interpolated into its
		// sentence as `{origin}`.
		origin: {
			runSource: "the source this run started on",
			heartbeat: "the encoder's last heartbeat",
		},
	},
	contentInsertion: {
		feedbackAccepted: "Reservation request accepted",
		feedbackIdentity: "Content {contentId} · Reservation {reservationId}",
		feedbackProvider: "Reservation response status: {status}",
		feedbackUnconfirmed: "Content appearance is unconfirmed.",
		feedbackOutputAdvancing:
			"{source}: output updates observed; inserted content is not verified.",
		feedbackOutputNotAdvancing:
			"{source}: output updates unconfirmed; this does not establish insertion failure.",
		feedbackOutputUnknown: "Current output updates are unconfirmed.",
		feedbackPreview: "Check in preview",
		needsRunning: "Content insertion needs a RUNNING channel.",
		stopped: "Stop request accepted.",
		registered: "Registered content",
		schedule: "Schedule",
		noneRegistered: "No content registered on this encoding yet.",
		register: "Register content",
		scheduled: "Scheduled",
		deschedule: "Cancel reservation",
		descheduleNamed:
			"Cancel reservation for {name}, scheduled for {runAt} (reservation ID {scheduledId})",
		nothingScheduled: "No reservations.",
		slateLead:
			"The content-insertion reservations for this channel. “Reserved” does not mean the content is currently inserted.",
		requirementsHint: "Content insertion requirements — more information",
		loadingInsertable: "Loading insertable content",
		runAt: "Run at (blank = run immediately)",
		runAtInvalid: "Enter a valid run time.",
		durationSeconds: "Duration (s)",
		nameOptional: "Name (optional)",
		namePlaceholder: "brb-slate",
		inputPath: "Input path",
		inputPathPlaceholder: "/slates/brb.mp4",
		inputId: "Input id",
		loadingScheduled: "Loading reservations",
		stopSending: "Sending stop request…",
		requestFailed: "Request failed",
		scheduling: "Scheduling…",
		registering: "Registering…",
		// Slate reservations use operator-facing status words; raw provider codes stay in technical details.
		runAsap: "Run immediately",
		reservationDuration: "{seconds} s",
		statusCreated: "Registering",
		statusScheduled: "Reserved",
		statusToBeDescheduled: "Cancelling",
		statusDescheduled: "Cancelled",
		statusError: "Reservation error",
		statusUnknown: "Reservation status unknown",
		technicalDisclose: "Show technical details",
		technicalDiscloseClose: "Hide technical details",
		technicalLead:
			"The reservation rows as Bitmovin returned them. The status is Bitmovin's reservation status; it carries no playback state.",
		// The emergency stop — its own Operations section, apart from the list.
		stopTitle: "Emergency stop: inserted content",
		stopLead:
			"An emergency operation: stops the inserted content that is playing and returns the channel to the live input. Future reservations are not cancelled — cancel those under Slate reservations.",
		stopAction:
			"Stop the playing inserted content and return to the live input",
		stopConfirmTitle: "Stop the inserted content that is playing?",
		stopConfirmBody:
			"This sends a request to stop the inserted content and return the channel to the live input. Future reservations stay as they are. If nothing is playing, the request fails.",
		stopConfirm: "Stop and return to the live input",
		stopNeedsRunning:
			"This operation is available only while the channel is running.",
		// C36 (WP-A1/A2): pick the file, check it against the live stream,
		// then register. READY means registered, not playable.
		readyMeansRegistered:
			"READY means Bitmovin has registered the file, not that it matches the stream. The compatibility check before registering is what decides that.",
		registerLead:
			"Pick the clip in storage, check it against the live stream, then register. Bitmovin downloads it from the storage; nothing is uploaded through this app.",
		sourceFile: "Source file",
		sourceFileHelp:
			"A movie file whose video is at stream position 0 and matches the live stream's codec, resolution and frame rate, with the same number of audio streams at the same sample rate and channel count. JPG/PNG stills are accepted too: a still plays silent, letterboxed on black, and needs a display duration when inserted. Bitmovin does not check this until the insertion runs; the check here does.",
		checkAgain: "Check again",
		undelivered:
			"The inspection was not delivered. Check again to start a new inspection.",
		recheckRequired: "Check the selected file again before registering it.",
		checkCompatibility: "Check compatibility",
		checking: "Checking…",
		registerNeedsCheck: "Run the compatibility check first.",
		preflightPending:
			"Inspecting the file — a bounded read plus ffprobe. This usually takes a few seconds.",
		verdictOk: "Compatible with the live stream.",
		verdictIncompatible:
			"Not compatible with the live stream — registering is disabled. The insertion would fail at air time.",
		verdictUnverified:
			"Could not be verified. You may register, but the insertion is not guaranteed to play.",
		standDownNoIngestReference:
			"The channel has no ingest reference yet — no heartbeat and no recorded source to compare against.",
		standDownNoProbe: "The inspection recorded no stream data for this file.",
		standDownNoCredential:
			"No vaulted storage credential can read this object, so it was not probed.",
		standDownInputUnresolved:
			"The Bitmovin input could not be resolved to a storage bucket, so the file was not probed.",
		standDownInspectionFailed:
			"The file's inspection failed; open it in the storage browser's Inspect for the reason.",
		standDownNoComparableAttribute:
			"The channel's ingest reference carries no attribute this file can be compared on, so nothing was verified.",
		comparedOn: "Compared on: {compared}.",
		notComparable:
			"Not comparable from this channel's reference: {attributes}.",
		leadingSlashStripped:
			"The leading slash was removed: the file is registered as {path}.",
		imageNotice:
			"This is a still image: it plays silent, letterboxed on black. Set a display duration when inserting.",
		differencesTitle: "Differences from the live stream",
		differenceBlocking: "blocks",
		differenceReported: "reported only",
		advancedOpen: "Advanced: register by Bitmovin input id",
		advancedClose: "Hide advanced",
		advancedLead:
			"For content on an input this app does not vault. The same compatibility check runs; when nothing can probe the file it stands down and says so.",
		// : a picked file is converted to match the live input before
		// registration; the verdict says what will happen, not "refused".
		prepImage:
			"This is a still image; it registers as it is. It plays silent, letterboxed on black, and needs a display duration when inserting.",
		prepAsIs: "An MPEG-TS matching the live input; it registers as it is.",
		prepNormalize:
			"It will be converted to an MPEG-TS matching the live input before registration (adjusted: {reasons}).",
		prepWait:
			"The live input is not connected yet. Once registered, the file is converted and registered automatically when the input connects.",
		prepRefused: "Cannot be registered. Check the file.",
		prepRefusedUnprobed:
			"Cannot be registered: the file could not be probed, so nothing is known about it.",
		prepRefusedNoContainer:
			"Cannot be registered: the file is not readable as a movie or a still image.",
		prepRefusedNoVideo:
			"Cannot be registered: the file has no video stream (a slate must be a movie or a still image).",
		prepRefusedInspection:
			"Cannot be registered: the file's inspection failed. Open it in the storage browser's Inspect for the reason.",
		differenceConverted: "fixed by conversion",
		prepDestinationOutput:
			"The converted file is written to the channel's output storage, {location}/ (no write access to the source location is needed).",
		prepDestinationSource:
			"This channel has no S3-family output storage, so the converted file is written next to the source, {location}/ — the source location must be writable.",
		normalizationAccepted:
			'Conversion started. Progress shows under "Converting and registering"; the file appears in registered content when done.',
		normalizationAcceptedWaiting:
			'Accepted. The file is converted and registered automatically once the live input connects; progress shows under "Converting and registering".',
		normalizationsTitle: "Converting and registering",
		normalizationsLead:
			"Files being converted to match the live input and registered. Finished files move to registered content; a failure shows its reason.",
		normStatusWaiting: "Waiting for input",
		normStatusQueued: "Queued",
		normStatusNormalizing: "Converting",
		normStatusRegistering: "Registering",
		normStatusReady: "Registered",
		normStatusError: "Failed",
		normFailed:
			"Conversion or registration failed. Check the file and register it again.",
	},
	esam: {
		matchTimeInvalid: "Enter a valid match time.",
		needsRunning:
			"ESAM media points can only be inserted into a RUNNING channel.",
		title: "Insert ESAM media point",
		signals: "Signals (at least one)",
		addSignal: "Add signal",
		hint: "ESAM media points — more information",
		matchTime: "Match time (local time, optional)",
		offset: "Offset",
		insertFailed:
			"Insertion failed. Check the input and channel state, then try again.",
		inserting: "Inserting…",
		insert: "Insert media point",
	},
	liveToVod: {
		recordingNotConfirmed:
			"The encoding has ended. Recording completion is unconfirmed.",
		stopFirst: "Stop the channel first — live-to-VOD publishes a ",
		complete: "complete",
		manifests: "Manifests",
		needManifest: "Select at least one manifest family.",
		noSupportedFamily:
			"No VOD manifest can be generated for this recording format.",
		lastRun: "Last run:",
		destination: "Destination:",
		finishedAtSuffix: " · finished {at}",
		refreshSuffix: " · refresh to see progress",
		manifestPath: "Manifest path",
		manifestPathPlaceholder: "output/my-channel",
		startFailed: "Could not start live-to-VOD",
		retiredOutput:
			"SFTP output is no longer supported. New manifests cannot be written to this recording’s destination.",
		startUnsupportedFamily:
			"The selected manifest cannot be generated from this recording format. Change the selection and try again.",
		startInvalidPath:
			"Choose the recording folder itself or one of its parent folders for the manifest path.",
		startAlreadyRunning: "Live-to-VOD generation is already in progress.",
		startNotStopped:
			"Stop the channel first so the complete recording can be published.",
		generating: "Generating…",
		publish: "Publish as VOD",
		families: "Manifest families",
		partialHint:
			"One manifest family finished and another failed. Publishing again generates only the failed family — the finished manifests are kept.",
		statusRunning: "Generating",
		statusFinished: "Complete",
		statusPartial: "Partially complete",
		statusError: "Failed",
		familyStatusPending: "Waiting",
		familyStatusCreated: "Ready to generate",
		familyStatusRunning: "Generating",
		familyStatusFinished: "Generated",
		familyStatusError: "Failed",
		familyStatusUnsupported: "Not supported",
		unsupportedFamily:
			"This recording format does not support {family} manifest generation.",
		errorEnqueue:
			"The generation request was not accepted. Wait a moment and try again.",
		errorQueueUnknown:
			"The request status could not be confirmed. Refresh the page before trying again.",
		errorProvider:
			"The manifest generation status could not be confirmed. Please try again.",
		errorCleanup:
			"The previously generated manifest could not be confirmed as removed. Contact an administrator before retrying.",
		errorInvalidRecord:
			"The previous generation result is incomplete. Contact an administrator.",
		technicalDetails: "Technical details (administrators)",
	},
	dns: {
		needsRunning: "DNS mappings are shown while the channel is RUNNING.",
		loading: "Loading DNS mappings",
		hostname: "DNS hostname",
	},
	captureVmaf: {
		invalidWindow: "Enter a whole number from 10 to 600 seconds.",
		needsRunning: "VMAF capture is available while the channel is RUNNING.",
		window: "Capture window (s)",
		failed:
			"Capture failed. Check the channel and output state, then try again.",
		starting: "Starting…",
		capture: "Capture VMAF",
	},
	subtitles: {
		dashboard:
			"Operational overview — encodings, live channels, failures, queue depth and recent VMAF reports. Every card links into its detail view.",
		vodJobs: "Create encodings and follow their progress and results.",
		liveChannels:
			"Start live channels, watch their inputs and outputs, schedule actions and stop them.",
		feeders:
			"Repeatedly sends a stored MP4 and uses it as input to a live channel. It is not an AWS Elemental MediaLive Input resource.",
		vmafLab:
			"Quality reports scored with VMAF and PSNR. Mean, 1% low, percentiles and a per-frame time series per rendition.",
	},
	empty: {
		noVmafReports:
			"No VMAF reports yet — enable VMAF on a VOD job and its report appears here once it finishes.",
		noFeederSessions:
			"No file-input sessions yet. Choose Start file input to send a stored MP4 to a live channel.",
	},
	prose: {
		storageIntro:
			"Explore buckets with the credentials from Settings → Credentials: verify access, copy URIs, and save ",
		storageCredentialsHint: "Add or check them in Settings → Credentials.",
		inspectBounded:
			"The preview is bounded on purpose: it reads a capped head and, at most, one capped retry slice — never the whole object. A container whose index sits at the END of the file (a non-faststart MP4) is therefore out of reach here. Re-mux it with",
		noHeartbeatSample: "Waiting for the first heartbeat",
		heartbeatDeltas:
			"Deltas use consecutive samples. Lifetime totals start at the beginning of the encoding. The first sample has a zero delta.",
		noConnectEvents:
			"No connect/disconnect events in the latest heartbeat — a healthy stream reports none after the initial connect.",
		captureVmafIntro:
			"Capture the recent output window and score it against the looping feeder source with libvmaf. The pseudo-live alignment engine recovers the loop offset, reports a confidence, and flags drift — the report opens when the run starts.",
		captureVmafNoFeeder:
			"No attached pseudo-live feeder — VMAF capture needs the looping source MP4 as the reference. Start a feeder session first.",
		deliveryMirrorPathsFollowPrimary:
			"A mirror writes the SAME files to the SAME paths as the primary output — only the bucket differs. There is no separate prefix to set: the plan records a mirror as an output reference, and every file is copied to it at the path the primary already uses. Change the primary output's folder and the mirrors follow it.",
		esamNoAccount:
			"This channel has no Bitmovin account attached — ESAM insertion is unavailable.",
		esamIntro:
			"Inserts a pre-built SCTE-35 payload (SCTE-250 / ESAM) into the running stream. The encoding must have been started with",
		contentNoAccount:
			"This channel has no Bitmovin account attached — content insertion is unavailable.",
		contentIntro:
			"Registered media Bitmovin can cut into the live stream. Movie files must match the live stream's codec, resolution and framerate, and carry the same number of audio streams with the same sample format, channel count and sample rate.",
		contentLoadFailed: "Failed to load registered content",
		scheduleLoadFailed: "Failed to load the schedule",
		dvrNoManifestIds:
			"No provisioned manifest ids in the step log yet — the reset applies to all manifests.",
		cueNoManifestIds:
			"No provisioned manifest ids in the step log — the cue goes to all manifests.",
		dnsLoadFailed: "Failed to load DNS mappings",
		dnsNoMapping:
			"No DNS mapping for this encoding — point your contribution encoder at the ingest coordinates above, or create a mapping in Settings → Live.",
		noLoopBoundaries:
			"No loop boundaries recorded yet — the first one lands when the source wraps.",
		vmafRunning:
			"VMAF running… frame scores appear here once the libvmaf pipeline finishes.",
		noLadderMetadata:
			"No bitrate/height metadata on these renditions — ladder view unavailable.",
		noLadderMetadataSelected:
			"No bitrate/height metadata on the selected renditions — ladder view unavailable.",
		noReportsLoaded: "None of the requested reports could be loaded",
		noSavedPresets:
			"No saved presets yet — build a plan in the wizard and use “Save as preset” to store it here.",
		presetGalleryIntro:
			"Ready-made samples of common delivery setups — check the credentials, input paths and destinations before using one. Loading one prefills the wizard form when the form can represent it, or opens imported-plan mode with a placeholder checklist for the advanced scenarios.",
		noEncodingYet:
			"This job has no Bitmovin encoding yet — the runtime actions become available once the encoding is created.",
		lastStatusExplainer:
			"The last state observed for this encoding. TRANSFER_ERROR means the encoding finished but its outputs did not upload — the transfer alone cannot be retried, so the recovery is a re-run.",
		noAccountAttached:
			"This job has no Bitmovin account attached — re-attach one to list infrastructures.",
	},
	settings: {
		basic: "Basic settings",
		basicCaption:
			"Language, theme, Bitmovin accounts, playback, features and notifications.",
		aReservedKeyCanBeRe:
			"A reserved key can be re-used across live encodings, so your",
		aStaticIpIsAttachedWhen:
			"A static IP is attached when a LIVE encoding is created (Encoding.staticIpId) — manage the address lifecycle here, pick it in",
		accessKey: "Access key",
		acquireEncoding: "Acquire encoding",
		acquiredEncoding: "Acquired encoding",
		acquiring: "Acquiring…",
		addAccount: "Add account",
		addBitmovinAccount: "Add Bitmovin account",
		addCredential: "Add credential",
		addDnsMapping: "Add DNS mapping",
		addId: "Add id",
		addMapping: "Add mapping",
		addOneFirst: "Add one first",
		addPoolIdManually: "Add pool id manually",
		addRegionSettings: "Add region settings",
		addS3AkamaiOciGcsAzure:
			"Add S3 / Akamai / OCI / GCS / Azure credentials to browse buckets and create Bitmovin inputs & outputs.",
		addSchedule: "Add schedule",
		addYourBitmovinApiKeyTo:
			"Add your Bitmovin API key to start creating encodings.",
		addYourFirstAccount: "Add your first account",
		addYourFirstCredential: "Add your first credential",
		adding: "Adding…",
		advancedLegacyStaticAccessKeysDeprecated:
			"Advanced (legacy) — static access keys, deprecated by Bitmovin",
		apiKey: "API key",
		apiKeyWriteOnlyOrgId:
			"API key (write-only), org id, encoder version pin, default regions, test connection.",
		apiKeysAreEncryptedAtRest:
			"API keys are encrypted at rest and used server-side only.",
		apiToken: "API token",
		apiTokensCaption:
			"Bearer machine credentials for scripts and CI — minted here, shown once",
		awsAccountNumber: "AWS account number",
		bitmovinAccount: "Bitmovin account",
		bitmovinAccounts: "Bitmovin accounts",
		bitmovinAllocatesTheAddressAsynchronouslyIt:
			"Bitmovin allocates the address asynchronously — it appears with status CREATING first.",
		bitmovinApiAuditLog: "Bitmovin API audit log",
		bitmovinNotificationReceiverAutoRegistrationOn:
			"The endpoint that receives Bitmovin notifications. Check delivery status, signature verification and recent events here.",
		bitmovinNotificationReceiverSignatureVerificatio:
			"Bitmovin notification receiver, signature verification status, recent deliveries, API audit log.",
		clearErrorEncodings: "Clear error encodings",
		cloudConnect: "Cloud Connect",
		cloudConnectAccountsCannotBeEdited:
			"Cloud Connect accounts cannot be edited — the Bitmovin API has no update call. To change one, delete it and re-create it.",
		cloudConnectAwsGceAzureAkamai:
			"Cloud Connect (AWS / GCE / Azure / Akamai / OCI) with region settings, static IPs for live ingest, prewarmed encoder pools with start/stop schedules.",
		cloudConnectBringYourOwnCloud:
			"Cloud Connect (bring-your-own cloud), static IPs for live ingest and prewarmed encoder pools — proxied server-side; cloud secrets pass through to Bitmovin and are never stored here.",
		cloudRegion: "Cloud region",
		compartmentOcid: "Compartment OCID",
		copyTheseIntoYourContributionEncoder:
			"Copy these into your contribution encoder. Adopting this encoding as a managed channel in this app is not built yet.",
		couldNotListPools: "Could not list pools",
		createAPoolOfPreStarted:
			"Create a pool of pre-started live encodings for instant go-live.",
		createAPoolOfStandingEncoders:
			"Create a pool of standing encoders to cut encoding start latency.",
		createAccount: "Create account",
		createCredential: "Create credential",
		createPool: "Create pool",
		createPrewarmedEncoderPool: "Create prewarmed encoder pool",
		createStandbyPool: "Create standby pool",
		creating: "Creating…",
		credentialsMode: "Credentials mode",
		credentialsPassThroughToBitmovinThis:
			"Credentials pass through to Bitmovin — this app never stores them.",
		defaultCloudRegion: "Default cloud region",
		diskSize: "Disk size",
		dnsHostname: "DNS hostname",
		dnsMappings: "DNS mappings",
		dnsMappingsMoreInformation: "DNS mappings — more information",
		dynamicPoolGrowsOnDemandCapped:
			"Dynamic pool — grows on demand, capped at 10 instances",
		editBitmovinAccount: "Edit Bitmovin account",
		editCredential: "Edit credential",
		emailPrivateKeyProject: "Email + private key + project",
		encoderVersion: "Encoder version",
		encodingId: "Encoding id",
		encodingTemplate: "Encoding template",
		encodingsEventLogAndAcquire: "Encodings, event log and acquire.",
		encodingsKeptPreStartedSoA:
			"Encodings kept pre-started so a channel can go live in seconds.",
		encryptedAtRestAes256Gcm:
			"Everything the encoder authenticates with — storage, DRM, live ingest and integrations. Encrypted at rest (AES-256-GCM). Secrets are write-only: they can be replaced but never read back. Verify access and browse buckets in Library → Storage.",
		failedToLoadAccounts: "Failed to load accounts",
		failedToLoadBitmovinAccounts: "Failed to load Bitmovin accounts",
		failedToLoadCredentials: "Failed to load credentials",
		failedToLoadDeliveries: "Failed to load deliveries.",
		failedToLoadDnsMappings: "Failed to load DNS mappings",
		failedToLoadEncodings: "Failed to load encodings",
		failedToLoadPools: "Failed to load pools",
		failedToLoadRegionSettings: "Failed to load region settings",
		failedToLoadSchedules: "Failed to load schedules",
		failedToLoadStandbyPools: "Failed to load standby pools",
		failedToLoadStaticIps: "Failed to load static IPs",
		failedToLoadStreamKeys: "Failed to load stream keys",
		failedToLoadTheAuditLog: "Failed to load the audit log.",
		failedToLoadTheEventLog: "Failed to load the event log",
		failedToLoadThePayload: "Failed to load the payload.",
		freesEveryKeyHeldByOne:
			"Frees EVERY key held by one encoding — release is scoped by encoding, not by key.",
		giveALiveEncoderAStable:
			"Give a live encoder a stable hostname so a contribution encoder does",
		gpuInstances: "GPU instances",
		iamRoleName: "IAM role name",
		invalidDate: "Invalid date",
		leaveTheValueBlankAndBitmovin:
			"Leave the value blank and Bitmovin generates a secure random key — the recommended path.",
		loadMore: "Load more",
		loading: "Loading…",
		loadingAccounts: "Loading accounts",
		loadingBitmovinAccounts: "Loading Bitmovin accounts",
		loadingCloudConnectAccounts: "Loading Cloud Connect accounts",
		loadingCredentials: "Loading credentials",
		loadingDnsMappings: "Loading DNS mappings",
		loadingPoolDetails: "Loading pool details",
		loadingPoolEventLog: "Loading pool event log",
		loadingPools: "Loading pools",
		loadingPrewarmedPools: "Loading prewarmed pools",
		loadingRegionSettings: "Loading region settings",
		loadingSchedules: "Loading schedules",
		loadingStandbyEncodings: "Loading standby encodings",
		loadingStandbyPools: "Loading standby pools",
		loadingStaticIps: "Loading static IPs",
		loadingStreamKeys: "Loading stream keys",
		main: "main",
		manifestUrl: "manifest URL",
		mapASubdomainOntoARunning: "Map a subdomain onto a running live encoding.",
		noApiCallsRecordedYetTry:
			"No API calls recorded yet — try “Test connection” on a Bitmovin account.",
		noBitmovinAccountsYet: "No Bitmovin accounts yet",
		noCredentialsYet: "No credentials yet",
		noDeliveriesYetWebhookEventsAppear:
			"No deliveries yet — webhook events appear here as Bitmovin sends them.",
		noDnsMappingsYet: "No DNS mappings yet",
		noEventsLogged: "No events logged.",
		noPoolsInThisAccountCreate:
			"No pools in this account — create one under Settings → Infrastructure, or paste an id below.",
		noPrewarmedPoolsYet: "No prewarmed pools yet",
		noRegionSettingsYet: "No region settings yet.",
		noSchedulesYet: "No schedules yet.",
		noStandbyEncodingsInThisPool: "No standby encodings in this pool.",
		noStandbyPoolsYet: "No standby pools yet",
		noStaticIpsYet: "No static IPs yet",
		noStreamKeysYet: "No stream keys yet",
		notificationsCaption:
			"Slack / generic webhooks per event kind, with label filters",
		ocid1CompartmentOc1: "ocid1.compartment.oc1..",
		ocid1TenancyOc1: "ocid1.tenancy.oc1..",
		poolsBillWhileStartedScheduleStops:
			"Pools bill while STARTED — schedule stops for idle hours.",
		preWarmedPoolIds: "Pre-warmed pool IDs",
		prewarmedPools: "Prewarmed pools",
		privateKey: "Private key",
		projectId: "Project id",
		recentDeliveries: "Recent deliveries",
		regionSettings: "Region settings",
		regionSettingsHaveNoUpdateApi:
			"Region settings have no update API — to change one, delete it and re-create it.",
		replaceSecretMaterial: "Replace secret material",
		requestAFixedIngestAddressFor:
			"Request a fixed ingest address for live encodings.",
		requestFailed: "Request failed",
		requestIp: "Request IP",
		requestStaticIp: "Request static IP",
		requesting: "Requesting…",
		reserveAKeyToGiveA:
			"Reserve a key to give a contribution encoder a stable ingest credential.",
		reserveKey: "Reserve key",
		ingestPointWord: "Ingest point",
		reserveStreamKey: "Reserve stream key",
		reservedStreamKeysCreateDeleteUnassign:
			"Reserved stream keys (create / delete / unassign), DNS ingest hostnames, and standby pools with acquire — account-level live resources.",
		reservedStreamKeysDnsIngestHostnames:
			"Reserved stream keys, DNS ingest hostnames and standby pools — account-level live resources that outlive any single channel.",
		reserving: "Reserving…",
		resourceGroupId: "Resource group id",
		revealKey: "Reveal key",
		rotateApiKey: "Rotate API key",
		s3CompatEndpoint: "S3-compat endpoint:",
		mslEdgeCandidateLegend: "MSL4 delivery URL candidate",
		mslEdgeCandidateExplain:
			"Type the Akamai hostname you were given and pick the stream format; the candidate is built from the stream ID and event name above and never guessed. MSL5: paste the Akamai Control Center value into the field above instead.",
		mslEdgeCandidateHost: "Akamai hostname",
		mslEdgeCandidateFormat: "Stream format",
		mslEdgeCandidateFill: "Fill candidate",
		mslEdgeCandidatePreview: "Candidate:",
		s3S3RoleGenericS3Akamai:
			"S3 / S3 role / Generic S3 (Akamai, OCI presets) / GCS HMAC / GCS service account / Azure — encrypted at rest.",
		saveChanges: "Save changes",
		saveTheAccountFirstToPick:
			"Save the account first to pick from its pools — or paste pool ids below.",
		saving: "Saving…",
		secretFieldsAreEncryptedWithThe:
			"Secret fields are encrypted with the server MASTER_KEY before they reach the database.",
		secretKey: "Secret key",
		secretMaterialWriteOnlyAes256:
			"Secret material — write-only, AES-256-GCM encrypted at rest",
		serviceAccountEmail: "Service account email",
		serviceAccountJson: "Service account JSON",
		standbyPools: "Standby pools",
		standbyPoolsMoreInformation: "Standby pools — more information",
		standingEncoderInstancesThatSkipStartup:
			"Standing encoder instances that skip startup queueing. Reference a pool from Settings → Bitmovin accounts (default pre-warmed pool ids) or per encoding.",
		standingEncodersBillWhileThePool:
			"Standing encoders bill while the pool exists — size it to your real go-live concurrency.",
		starting: "Starting…",
		staticIpUsageMoreInformation: "Static IP usage — more information",
		staticIps: "Static IPs",
		stopping: "Stopping…",
		// : renamed from "Storage credentials". The screen has
		// always held DRM, live-ingest and integration secrets too, and a title
		// that contradicts its contents teaches operators to distrust the labels.
		storageCredentials: "Credentials",
		groupStorage: "Storage",
		groupDrm: "DRM",
		groupLiveIngest: "Live ingest",
		groupIntegration: "Integrations",
		streamKey: "stream key",
		streamKeys: "Stream keys",
		streamKeysMoreInformation: "Stream keys — more information",
		streamUrl: "stream URL",
		subscriptionId: "Subscription id",
		targetPoolSize: "Target pool size",
		templateUnavailableNotDecodableText:
			"Template unavailable (not decodable text).",
		tenancyOcid: "Tenancy OCID",
		tenantId: "Tenant id",
		testConnection: "Test connection",
		testing: "Testing…",
		theApiKeyIsEncryptedWith:
			"The API key is encrypted with the server MASTER_KEY before it reaches the database.",
		theMappingBelongsToOneLive:
			"The mapping belongs to one live encoding — Bitmovin has no account-level create.",
		timedStartStopActionsUtcBitmovin:
			"Timed START/STOP actions (UTC; Bitmovin ignores the seconds).",
		triggerTime: "Trigger time",
		unassignByEncoding: "Unassign by encoding",
		unassignStreamKeys: "Unassign stream keys",
		unassigning: "Unassigning…",
		webhookEventsAreReceivedAndVerified:
			"Verified webhooks report progress by stage and live input changes. Polling also checks status with Bitmovin.",
		webhookPayload: "Webhook payload",
		workspaceConfiguration: "Workspace configuration.",
	},
	errorDefinitions: {
		caption: "Codes, descriptions and retry guidance",
		help: "General Bitmovin error definitions, not job history. Retry guidance is informational; check the cause before restarting a job.",
		lookup: "Look up error codes",
		lookupCode: "Look up error code {code}",
		account: "Bitmovin account",
		chooseAccount: "Choose an account",
		accountUnavailable: "The linked account is unavailable. Choose an account.",
		addAccount: "Add a Bitmovin account",
		loadingAccounts: "Loading accounts…",
		accountsFailed: "Could not load accounts.",
		search: "Search error definitions",
		searchPlaceholder: "Code, category or description",
		loading: "Loading error definitions…",
		loadFailed: "Could not load error definitions.",
		reload: "Reload",
		empty: "No error definitions returned.",
		noMatches: "No matching error definitions.",
		count: "{count} of {total} definitions",
		pagination: "Error definitions pages",
		retrySuggested: "Retry suggested",
		noRetry: "Do not retry unchanged",
		otherRegion: "Try another region",
		unknownRetry: "No recommendation",
	},
	packagingOptions: {
		conditionalTracks: "Conditional tracks",
		whenTrackOmitted: "When a track fails its condition",
		dropOutputDefault: "Omit the entire output (default)",
		dropTrack: "Omit only that track",
		dropOutput: "Omit the entire output",
		xdcamConditionalPicture:
			"XDCAM requires a picture. Omit the entire output when the picture fails its condition.",
		xdcamQcUnsupported:
			"Quality control requires an H.264, HEVC, VP9 or AV1 output.",
		invalidInitTemplate:
			"Use a filename with a {rand_chars:8} token, without directories.",
		fmp4Compatibility: "fMP4 compatibility",
		xdcamRate: "XDCAM frame rate",
		initTemplateHint:
			"Use {rand_chars:8} to change the init filename on each restart.",
		ptsAlignMode: "Video timestamp alignment",
		alignToZero: "Align the first presentation timestamp to zero",
		writeDuration: "Write duration for each sample",
		writeDurationHint: "Use when needed for compatibility with older players.",
	},
	transportStream: {
		broadcastTrackDetails: "Broadcast track details",
		stopOnError: "Stop muxing on error",
		noEmptyAdaptation: "Prevent empty video adaptation fields",
		noEmptyAdaptationHint: "Applies when video PES packets are aligned.",
		initialDiscontinuity: "Set initial discontinuity indicator",
		rai: "Random access indicator",
		raiNone: "None",
		raiAll: "All PES packets",
		raiAccessPoints: "Access points",
		raiSource: "Follow input",
		avcAud: "Insert AVC access unit delimiters",
		decodeDelay: "Maximum decoder delay (90 kHz ticks)",
		decodeDelayHint:
			"Use 0 to leave the delay unrestricted or set 1,000–900,000 ticks.",
		atscBuffer: "Use ATSC buffer model",
		dvbSubtitle: "DVB subtitle",
		addDvbSubtitle: "Add DVB subtitle",
		dvbSourceHint: "Add an embedded DVB subtitle track in Sources.",
		subtitlePacketIdentifier: "Subtitle packet identifier",
		subtitleRate: "Maximum subtitle bit rate (bps)",
		subtitleRateHint: "Use 0 for automatic or set 100–60,000,000 bps.",
		title: "MPEG-TS service settings",
		broadcastFile: "Broadcast TS (.ts)",
		xdcamFile: "XDCAM HD 422 (.mxf)",
		initialPcr: "Initial PCR (90 kHz ticks)",
		initialPts: "Initial PTS (90 kHz ticks)",
		alignPes: "Align {stream} to PES boundaries",
		pcrOnPes: "Insert PCR on all PES packets",
		programNumber: "Program number",
		pmtPid: "PMT packet ID",
		pcrPid: "PCR packet ID",
		pcrInterval: "PCR interval (ms)",
		streamPid: "Packet ID for {stream}",
		minimumSegmentLength: "Minimum segment length (seconds)",
		timestampOffset: "Timestamp offset (seconds)",
		muxrate: "Mux rate (bps)",
		variableMuxRate: "Variable mux rate",
		patRate: "PAT repetitions per second",
		pmtRate: "PMT repetitions per second",
	},
	timedId3: {
		section: "Timed ID3 tags",
		importedPacket: "Imported ID3 packet",
		rawTag: "Raw ID3 packet",
		textTag: "Text tag",
		frameTag: "Frame ID tag",
		positionBy: "Position by",
		time: "Time",
		frame: "Frame",
		seconds: "Time (seconds)",
		frameNumber: "Frame number",
		frameId: "Frame ID",
		text: "Text",
		base64Data: "Frame bytes (Base64)",
		rawBase64Data: "ID3 tag bytes (Base64)",
		rawDraftHint:
			"Paste a complete ID3 tag. Re-enter the bytes when reopening a draft.",
		remove: "Remove tag",
		addText: "Add text tag",
		addFrame: "Add frame ID tag",
		addRaw: "Add raw ID3 tag",
	},
	vodSupplements: {
		opSubmitted: "Submitted",
		opFinished: "Completed",
		opTerminal: "Submitted and ended in Finished, Error or QC failed",
		opPriority: "Completed at submitted priority {value}",
		opUnspecified: "Unspecified",
		opAll: "Includes jobs labelled test",
		opOnly: "Only jobs labelled test",
		opExclude: "Excludes jobs labelled test",
		opIntake: "File QC intake",
		opOutput: "File QC output",
		opGate: "VMAF gate",
		opAllChecks: "All checks",
		opObserved: "With verdict",
		opMissing: "Without verdict",
		opStandAlone: "Standalone checks have no VOD label.",
		opClear: "Clear dashboard filters",
		opNoChecks: "No checks match this selection.",
		opFailed:
			"Check that this organization's dashboard and permissions are configured.",
		captionOutputs: "Caption conversion and output",
		addCaptionOutput: "Add caption output",
		scte35Triggers: "SCTE-35 triggers",
		addScte35Trigger: "Add SCTE-35 trigger",
		scte35TriggerHelp:
			"Registers these messages before starting the VOD encoding.",
		bif: "BIF thumbnails",
		addBif: "Add BIF thumbnails",
		scte35Trigger: "SCTE-35 trigger",
		scte35Payload: "SCTE-35 message (Base64)",
		scte35PayloadInvalid: "Enter a valid Base64 SCTE-35 message.",
		scc: "Convert SCC to WebVTT",
		ceaScc: "Embed SCC as CEA-608/708",
		burnInAssa: "Burn in ASS/SSA subtitles",
		ceaSrt: "Embed SRT as CEA-608/708",
		captionDetails: "Caption settings",
		cueId: "Cue identifiers",
		zeroHour: "Write zero hours in timestamps",
		omitRegions: "Omit cue regions",
		styling: "Caption styling",
		smpteTimecode: "SCC timecode format",
		ccChannel: "CEA channel",
		characterEncoding: "Character encoding",
		sidecar: "WebVTT sidecar (compatibility)",
		sidecarHelp:
			"WebVTT sidecar can split subtitles into segments. The compatibility option copies the file as a whole through the generic Sidecar API.",
		webvtt: "WebVTT sidecar",
		folder: "Output folder",
		folderHelp:
			"Use a path from the storage root. Leave blank to use the selected output folder.",
		inherit: "Follow output settings",
		access: "Output access",
		publicRead: "Public read",
		private: "Private",
		distance: "Interval (seconds)",
		noInput: "Add a {extension} file in Sources.",
		video: "Video rendition",
		mainEncoding: "Primary encoding",
		width: "Width (px)",
		segmentLength: "Segment length (seconds)",
		errorMode: "If copying fails",
		failOnError: "Fail encoding",
		continueOnError: "Continue encoding",
		position: "Caption positioning",
		fullPosition: "Full positioning",
		simplePosition: "Simplified positioning",
		noPosition: "Remove positioning",
		removeColor: "Remove color",
		removeFlash: "Remove blinking",
		keep: "Keep",
		remove: "Remove",
	},
	trackMetadata: {
		title: "Track language and label",
		details: "Label language",
		label: "Display label",
		labelLanguage: "Language of the label",
		switchingSetId: "CMAF Switching Set ID",
		dashLabelId: "Label ID",
		languageHint: "Use a language code such as en, ja, or en-US.",
	},
	nielsen: {
		enabled: "Enabled",
		disabled: "Disabled",
		title: "Nielsen PCM to ID3",
		enable: "Convert Nielsen audio watermarks to ID3 tags",
		help: "The encoder detects Nielsen watermarks in decoded audio and writes ID3 tags into audio segments.",
		liveHelp:
			"The encoder writes Nielsen ID3 tags into audio segments. If a Live Media Ingest output has ID3 passthrough enabled, the tags go only to its timed metadata track.",
		needsAudio: "Nielsen tagging requires audio encoding.",
		distributorId: "Nielsen distributor ID",
		distributorHelp:
			"Enter the 1–48 character ID assigned by Nielsen. Tags include this ID and the source ID from the watermark.",
		missingId: "Enter your Nielsen distributor ID.",
	},
	encodingCustomData: {
		title: "Custom data",
		titleCount: "Custom data ({count})",
		booleanYes: "Yes",
		booleanNo: "No",
		key: "Key",
		type: "Value type",
		value: "Value",
		add: "Add field",
		remove: "Remove field",
		keyRequired: "Enter a key.",
		reservedKey: "This key is reserved.",
		duplicateKey: "Keys must be unique.",
		invalidValue: "Enter a valid value.",
		types: {
			string: "String",
			number: "Number",
			boolean: "Boolean",
			null: "Null",
			json: "JSON",
		},
	},
	apiCoverage: {
		operationLedger: {
			title: "Workflow evidence",
			notice:
				"The details show what each test covers. Transport tests use simulated Bitmovin responses.",
			appConfirmed: "App workflow confirmed",
			unreviewed: "Review pending",
			contractConfirmed: "Mock transport passed",
			contractUnverified: "Transport test pending",
			providerRecorded: "Operations with provider runs",
			reachability: "App reachability",
			allReachability: "All app review states",
			scope: "Workflow scope",
			allScopes: "All workflow scopes",
			download: "Download matching CSV",
			downloadFailed: "Could not download the CSV.",
			scopes: {
				vod: "VOD",
				live: "Live",
				settings: "Settings",
				shared: "Shared",
			},
		},
		providerEvidence: {
			filter: "Provider runs",
			all: "All operations",
			recorded: "Recorded runs",
			details: "Provider run history ({n})",
			notice: "Provider runs show results from their recorded dates.",
			revision: "Tested app revision",
			encoderRequested: "Requested encoder",
			encoderObserved: "Observed encoder",
			runId: "Run ID",
		},
		postParameters: {
			title: "Audited POST parameter support",
			scope: "GUI {gui} · Automatic {automatic}",
			definitions:
				"Official POST definitions {documented} / {total} · SDK {version} · {date}",
			partial: "The rate covers the available official definitions.",
			byFamily: "Breakdown by API family",
			definitionsColumn: "Official definitions",
			audited: "GUI / automatic / in scope",
			exclusions:
				"Scope excludes names, descriptions, Smooth Streaming, Marlin, Primetime, PIFF compatibility, CMAF DASH Content Protection, VOD start trimming, and Progressive TS AES IV. It also excludes SFTP inputs, the HLS subtitle drmId field, Progressive WebM DRM, and Stream.outputs. Custom data counts for encoding creation only.",
			sdkMismatch: "POST parameter audit pending for this version.",
		},
		currentNotice:
			"SDK Encoding API operations matched to current source calls; not execution or paid validation. Dynamic calls may remain unconfirmed, so unconfirmed does not mean unimplemented.",
		sourceConfirmed: "Source-confirmed",
		unconfirmed: "Unconfirmed",
		confirmedOperations: "Operations with source calls",
		confirmedCreates: "SDK create methods with source calls",
		currentProvenance:
			"Generated: {date} · Source commit: {repo} · Source fingerprint: {source} · SDK: {sdk} · SDK fingerprint: {sdkFingerprint} · Scope: Encoding API",
		sdkMatches: "SDK versions match. This does not establish runtime success.",
		sourceEvidence: "Source evidence",
		sdkMethod: "SDK method",
		noMatches: "No endpoints match these filters.",
		loading: "Loading the coverage census…",
		loadFailed: "Loading the coverage census failed",
		staleWarning:
			"The installed SDK ({installed}) differs from the surveyed SDK ({surveyed}). This snapshot has not been refreshed for the SDK update.",
		sdkVersion: "Installed SDK",
		surveyedAgainst: "surveyed SDK: {version}",
		operationsImplemented: "Operations implemented",
		createOperations: "Create operations",
		provenance:
			"Survey date: {date} · Survey commit: {repo}. Confirm current availability in the relevant feature screen.",
		byFamily: "Operations by family",
		family: "Family",
		total: "Total",
		implemented: "Implemented",
		substituted: "Substituted",
		notImplemented: "Not implemented",
		share: "Share",
		endpoints: "All endpoints",
		searchLabel: "Search endpoints",
		searchPlaceholder: "path, SDK method or evidence…",
		allFamilies: "All families",
		allStates: "All states",
		matchCount: "{n} matching",
		endpoint: "Endpoint",
		operation: "Operation",
		state: "State",
		channel: "Channel",
		note: "Note",
		prev: "Prev",
		next: "Next",
	},
	settingsCatalog: {
		personal: "My display preferences",
		connections: "Connections and encoding",
		playback: "Playback and quality",
		automation: "Automation and integrations",
		access: "Organization and access",
		diagnostics: "Advanced and diagnostics",
		accountsCaption: "API keys, regions and encoder versions",
		credentialsCaption: "Storage, DRM and external service keys",
		infrastructure: "Encoding infrastructure",
		infrastructureCaption: "Cloud Connect, static IPs and encoder pools",
		live: "Live resources",
		liveCaption: "Stream keys, ingest and standby pools",
		playerCaption: "Preview playback and viewing analytics",
		quality: "Quality control (QC)",
		qualityCaption: "QC enablement and execution profiles",
		enablement: "Enable QC",
		watchCaption: "Automatically import new files",
		notifications: "Notification destinations",
		notificationsCaption: "Send notifications to Slack and webhooks",
		events: "Bitmovin event receiver",
		eventsCaption: "Receive events, verify signatures and review history",
		organizations: "Organization management",
		organizationsCaption: "Organizations and memberships",
		branding: "Organization name and icon",
		brandingCaption: "Name and icon displayed across the organization",
		usersCaption: "User accounts and roles",
		tokensCaption: "Access from scripts and CI",
		auditCaption: "Login and operation history",
	},
	settingsBuild: {
		title: "Web build serving this page",
		scope:
			"This Web only. These values do not identify the worker, another Web service, or the Bitmovin encoder version.",
		version: "App version",
		commit: "Commit",
	},
	settingsX: {
		users: "Users",
		usersCaption: "Per-user accounts and roles (ADMIN)",
		resetQueuesUnreachable:
			"The data reset completed, but some pending processing could not be cleared. Contact your system administrator or support team before starting new work.",
		features: "Features",
		player: "Player & Analytics",
		apiCoverage: "API coverage",
		apiCoverageCaption:
			"Review the latest source census of API operations and evidence, with the historical parameter survey kept separate.",
		groupAccess: "Authentication and access",
		groupDiagnostics: "Operations",
		groupDiagnosticsCaption:
			"Review supported encoding features and delivery-verification history.",
		verificationCaption: "Results of delivery-verification runs",
		playerCaption:
			"Choose the player used for VOD and Live previews. Bitmovin Analytics is available only with Bitmovin Player.",
		playerLoadFailed: "Could not load the player settings.",
		playerProvider: "Preview player",
		playerProviderHint:
			"hls.js / Shaka Player needs no licence. Bitmovin Player requires a licence key.",
		playerProviderNative: "hls.js / Shaka Player (default)",
		playerProviderBitmovin: "Bitmovin Player (licence key required)",
		playerOpenSourceHint:
			"Open-source previews do not send data to Bitmovin Analytics.",
		playerLicenseKey: "Player licence key",
		publicClientKeyHint:
			"Public client key: sent to the browser by design, domain-locked at Bitmovin.",
		analyticsLicenseKey: "Analytics licence key",
		analyticsKeyHint:
			"Used only with Bitmovin Player. Use a separate key from production so QA impressions never mix into audience data.",
		playerSaveFailed: "Saving the player settings failed.",
		playerSaved:
			"Saved. The preview uses the new settings on the next page load.",
		featuresCaption:
			"Turn optional parts of the platform on or off for this deployment.",
		featureQcVmaf: "VMAF lab and QC",
		featureQcVmafHint:
			"Off by default. When off, the VMAF lab, the wizard's QC gate editor and the per-job QC surfaces are hidden, no new measurements are created, and a plan carrying a qc block is refused. Jobs already parked or failed under an existing gate stay releasable — their QC panel, override and evidence export keep working.",
		featureOperationAnalytics: "Live operation analytics",
		featureOperationAnalyticsHint:
			"Records the starts and outcomes of MoQ preview attempts for your organization. The weekly report stays available when collection is paused.",
		featuresLoadFailed: "Could not load the feature settings.",
		featuresSavedReloadHint:
			"Saved. Reload the page for the navigation and the wizard to pick it up.",
		featuresReload: "Reload now",
		reset: "Reset data",
		resetCaption:
			"Choose the data and settings to delete. Related work is canceled and cleaned up automatically. This cannot be undone.",
		resetDeletes: "Selected for deletion: {count} records",
		resetSelectAll: "Select all",
		resetSelectNone: "Select none",
		resetAuditReceiptNote:
			"Existing operation history is deleted; a new record of this reset is kept.",
		resetOrganizationOnly:
			"This resets only the current organization. User accounts, memberships, other organizations, and platform settings are kept.",
		resetSelectionKept:
			"Unchecked categories are kept, along with stored media and environment files (.env). Information needed to stop delivery is retained temporarily until cleanup finishes.",
		resetLiveOwnershipPending:
			"Confirm Live encoder and Analysis shutdown or stop the listed publishers before clearing this data.",
		resetEditingDataProtected:
			"{count} editing media and history records are protected. Content Library and its related credentials cannot be reset while these records exist. Clear Content Library from the selection to reset other data.",
		resetDependenciesAdded: "Related categories also selected: {categories}.",
		resetDependenciesRemoved:
			"Dependent categories also unchecked: {categories}.",
		resetDeletedCounts: "Deleted records",
		resetSetupRequired:
			"User accounts were deleted. Open setup to create a new administrator. Reload the page if setup does not open.",
		resetOpenSetup: "Open setup",
		resetDeleteContentLibrary: "Content library",
		resetDeleteChannelAlertRules: "Channel-specific alert rules",
		resetDeleteAlertRules: "Global alert rules",
		resetDeleteWebhookRegistrations: "Webhook registrations",
		resetDeleteVerificationHistory: "Delivery verification history",
		resetDeleteWatchFolders: "Watch folders",
		resetDeleteNotificationRules: "Notification rules",
		resetDeleteNotificationChannels: "Notification destinations",
		resetDeleteStoragePresets: "Storage locations",
		resetDeletePresets: "Presets and QC profiles",
		resetDeleteUsageStatistics: "Usage statistics",
		resetDeleteBitmovinAccounts: "Bitmovin accounts",
		resetDeleteCredentials: "Credentials",
		resetDeleteApiTokens: "API tokens",
		resetDeleteApplicationSettings: "Application settings",
		resetDeleteSetupCodes: "Setup codes",
		resetDeleteUsers: "Users",
		resetDeleteVodJobs: "VOD jobs and manifest records",
		resetDeleteLiveChannels: "Live channels and run history",
		resetDeleteLiveSchedules: "Live schedules and operation history",
		resetDeletePseudoLiveFeeds: "Pseudo-Live Feed history",
		resetDeleteVmafMeasurements: "VMAF measurements and results",
		resetFileQcWorkActive:
			"File QC or remediation work is active. Wait for it to finish before resetting its history.",
		resetDeleteFileQcReports: "File QC reports and remediation history",
		resetDeleteStorageChecks: "Storage check history",
		resetDeleteWatchFolderHistory: "Watch-folder detection history",
		resetDeleteAlertHistory: "Alert history",
		resetDeleteWebhookHistory: "Webhook delivery history",
		resetDeleteAuditHistory: "Operation history",
		resetKeeps:
			"Credentials, Bitmovin accounts, storage locations, presets, watch folders, notifications, API tokens, user accounts and application settings are kept.",
		resetPreserves:
			"System records required for safe operation are kept and are not included in the deletion count.",
		resetBitmovinNote:
			"Bitmovin is never touched: nothing is stopped or deleted in the cloud, and stored objects stay where they are.",
		resetBlockedLocal:
			"A VMAF measurement or pseudo-live feed is still active. Finish or stop it from its page, then try the data reset again.",
		resetBlocked:
			"Encoding or live processing is still active. Stop the listed work, wait for it to finish stopping, and try the data reset again.",
		resetDisarmNote:
			"{count} watch rules will be switched off. Their detection history is deleted with the rest, so leaving them on would re-detect every object under their prefixes and submit a paid encoding for each. Turn them back on when the next project is ready.",
		resetBlockedTruncated:
			"Showing {shown} of {total}. Open VOD Jobs, Live Channels, Pseudo-Live Feeds or VMAF Lab to finish or stop the remaining work.",
		resetAuditUnknown:
			"The reset history could not be confirmed and may still have been saved. Keep the encoding IDs below until an administrator confirms the result.",
		resetDisarmedList:
			"Watch rules switched off: {rules}. Turn the ones you still want back on when the next project is ready.",
		resetAuditMissing:
			"The reset history could not be saved. Keep the encoding IDs below and contact your system administrator or support team.",
		resetEncodersRecorded:
			"{count} Bitmovin encoding ids were recorded in the audit trail, so a stray encoder can still be traced back here.",
		resetEncodersRecordedTruncated:
			"Recorded {shown} of {total} Bitmovin encoding IDs in the audit trail. The remaining {omitted} IDs were not saved. Contact your system administrator or support team.",
		resetProviderPointersHeading:
			"Save these Bitmovin encoding IDs before leaving this page:",
		resetProviderPointersTruncated:
			"Showing {shown} of {total} encoding IDs. The remaining IDs were not saved in the audit trail. Contact your system administrator or support team.",
		resetProviderResourcesTruncated:
			"Showing {shown} of {total} cloud encoding resources. Review the remaining resources from VOD Jobs and Live Channels.",
		resetTemporaryStreamKeysUnconfirmed:
			"The data reset completed, but cleanup of temporary live stream keys could not be confirmed. Review temporary stream keys in Bitmovin before starting a new live channel.",
		resetResultReportUnconfirmed:
			"The reset request may have completed, but its result report could not be confirmed. Check the current data and Bitmovin resources before taking further action. Contact your system administrator or support team before running the reset again.",
		resetScopedNote:
			"{count} channel-specific alert rules will also be deleted because their channels are being deleted. Rules that apply to all channels are kept.",
		resetActivePseudoLive: "Pseudo-Live Feed ({status})",
		resetActiveVmaf: "VMAF measurement ({status})",
		resetActivePseudoLiveNamed:
			"{channel} · {source} · started {date} ({status})",
		resetActiveVmafNamed: "{name} · started {date} ({status})",
		resetActiveVodVmaf: "VOD quality measurement · started {date} ({status})",
		resetActiveLiveVmaf: "Live capture · started {date} ({status})",
		resetResourceVodJob: "VOD job",
		resetResourceLiveChannel: "Live channel",
		resetStatusDraft: "Draft",
		resetStatusQueued: "Queued",
		resetStatusEncoding: "Encoding",
		resetStatusAwaitingQuality: "Awaiting quality review",
		resetStatusCompleted: "Completed",
		resetStatusError: "Error",
		resetStatusCanceled: "Canceled",
		resetStatusQualityFailed: "Quality criteria not met",
		resetStatusCreated: "Created",
		resetStatusPreparing: "Preparing",
		resetStatusLive: "Live",
		resetStatusStopping: "Stopping",
		resetStatusStopped: "Stopped",
		resetStatusDownloading: "Downloading source",
		resetStatusSending: "Sending",
		resetStatusMeasuring: "Measuring",
		resetReconcileAction: "Check with Bitmovin",
		resetReconcilePending: "Checking with Bitmovin…",
		resetReconcileHint:
			"Checks stopped or never-started encodings. Missing encodings clear only after account and absence checks; running, queued or unverified entries remain. Nothing is stopped or deleted.",
		resetReconcileDone:
			"Checked with Bitmovin: {confirmed} stopped, never started or confirmed absent; {running} running or queued; {unverified} unverified.",
		resetBlockedEncoders:
			"Some cloud encoding resources may still be active. Check the listed encoding IDs in Bitmovin, stop any active resources, and try the data reset again.",
		resetAisaJobLink: "Open job awaiting capture",
		resetBlockedVerification:
			"Data cannot be reset because cleanup of delivery resources from an earlier operation could not be confirmed. Contact your system administrator or support team.",
		resetConfirmLabel: "Type {word} to confirm. This cannot be undone.",
		resetAction: "Reset data",
		resetDone: "Reset complete.",
		resetLoadFailed: "Could not load what a reset would delete.",
		apiTokens: "API tokens",
		live: "Live",
		liveChannelsInThisApp: "Live channels in this app",
		encodingIdOrPasteOne: "encoding id (or paste one)",
		deleteStandbyPoolNamed:
			'Delete pool "{name}"? Every standby encoding it holds goes with it.',
		addProviderAccount: "Add {provider} account",
		addProviderCloudConnect: "Add {provider} Cloud Connect account",
		awsInfrastructureSuffix: " · AWS infrastructure {id}",
		connectYourOwnProviderAccount:
			"Connect your own {provider} account to run encodings on your infrastructure.",
		connectedLatency: "connected · {ms}ms",
		couldNotListChannels: "Could not list this app's live channels",
		deleteProviderAccountNamed:
			'Delete {provider} account "{name}"? There is no update API — re-creating is the only way back.',
		deleteStreamKeyAssignedTail:
			" It is currently ASSIGNED — Bitmovin will refuse until it is unassigned.",
		dnsIntro:
			"Give a live encoder a stable hostname so a contribution encoder does not have to be re-pointed when the IP changes on restart.",
		encodingIdCopyLabel: "encoding id",
		encodingIdLine: "encoding {id}",
		encodingWord: "encoding",
		failed: "failed",
		infrastructureManagedPerAccount:
			"Infrastructure is managed per Bitmovin account. ",
		keyCountOne: "{count} key",
		keyCountOther: "{count} keys",
		liveResourcesManagedPerAccount:
			"Live resources are managed per Bitmovin account. ",
		managedCloudSuffix: " · managed cloud",
		noLiveChannelWithEncoding:
			"No live channel in this app has a Bitmovin encoding yet — paste an encoding id below.",
		noProviderAccounts: "No {provider} Cloud Connect accounts",
		notifications: "Notifications",
		orgLabel: "org {id}",
		pasteIdsManuallyBelow: "— paste ids manually below.",
		perRegionNetworkConfig:
			"Per-region network configuration for this {provider} account.",
		prewarmedPoolSummary:
			"{version} · {region} · {disk} GB disk · target {target}",
		prioritySuffix: " · priority {value}",
		releaseStaticIpUsedTail: " It is currently USED by an encoding.",
		reservedKeyIntro:
			"A reserved key can be re-used across live encodings, so your contribution encoder keeps one configuration. Bitmovin also mints",
		reservedKeyIntroTail: "keys for single encodings — those appear here too.",
		roleArn: "Role ARN:",
		showingAccounts: "Showing {shown} accounts",
		showingMappings: "Showing {shown} mappings",
		showingPools: "Showing {shown} pools",
		showingPoolsNoPaging:
			"Showing {shown} pools — the Bitmovin pool list takes no paging parameters.",
		showingRecentChannels:
			"Showing the {count} most recent channels — paste the id if yours is not listed.",
		showingStaticIps: "Showing {shown} static IPs",
		showingStreamKeys: "Showing {shown} stream keys",
		shownOfTotal: "{shown} of {total}",
		standbyIntro:
			"Encodings kept pre-started so a channel can go live in seconds. Standing instances bill while the pool exists.",
		standbyPoolCounts:
			"{ready} ready · {preparing} preparing · {error} error · target {target}",
		staticIpIntro:
			"A static IP is attached when a LIVE encoding is created (Encoding.staticIpId) — manage the address lifecycle here, pick it in the live wizard.",
		templateSuffix: " · template {name}",
		webhooks: "Webhooks",
		infrastructure: "Infrastructure",
		deleteAccountNamed: 'Delete account "{name}"?',
		deleteCredentialNamed:
			'Delete credential "{name}"? Storage location presets using it are removed too.',
		deleteDnsMapping: "Delete DNS mapping {name}?",
		deleteAllDnsMappings: "Remove all for this encoding",
		deleteEncodingDnsMappings:
			"Remove all {count} DNS mappings for encoding {id}?",
		verifyDnsMappingsAfterRemoval:
			"Refresh the list to check the remaining DNS mappings.",
		incompleteDnsMappings:
			"The complete mapping list could not be loaded. Refresh the list before removing mappings.",
		deletePoolNamed: 'Delete pool "{name}"?',
		deleteStreamKeyNamed: 'Delete stream key "{name}"?',
		releaseStaticIp: "Release static IP {name}?",
		deleteRegionSettings: "Delete {provider} region settings for {region}?",
		regionSettingsFor: "Region settings — {name}",
		schedulesFor: "Schedules — {name}",
		standbyPoolFor: "Standby pool — {name}",
		removePoolId: "Remove pool {id}",
		receivedAt: "Received {when}",
		holdsKeys: "Holds {names}",
	},
	settingsForms: {
		action: "Action",
		allInfrastructureBelowLivesInThisAccount:
			"All infrastructure below lives in this account's Bitmovin organization",
		allLiveResourcesBelowLiveInThis:
			"All live resources below live in this account's Bitmovin organization",
		at: "At",
		awsInfrastructureIdOptional: "AWS infrastructure id (optional)",
		call: "Call",
		cloudConnectInfrastructureIdOptional:
			"Cloud Connect infrastructure id (optional)",
		cloudConnectRunsBitmovinEncodersInsideYour:
			"Cloud Connect runs Bitmovin encoders inside YOUR cloud account",
		created: "Created",
		defaultsAppliedToNewEncodingsPickFrom:
			"Defaults applied to new encodings; pick from this account's pools or paste ids from other orgs",
		delete: "Delete",
		descriptionOptional: "Description (optional)",
		details: "Details",
		duration: "Duration",
		dynamic10: "dynamic ≤10",
		eachIpServesOneEncodingAtA:
			"Each IP serves one encoding at a time: starting an encoding with an already-USED IP puts that encoding in ERROR. Release (delete) an IP only when nothing references it.",
		eachPoolStartsItsEncodingsFromAn:
			"Each pool starts its encodings from an Encoding Template. The pool refills toward targetPoolSize automatically, so deleting a single sick instance is safe. Acquiring hands you an encoding's ingest points and manifest URLs; adopting it as a managed channel in this app is not built yet — copy the coordinates out.",
		edit: "Edit",
		eitherTheWholeServiceAccountJsonOr:
			"Either the whole service-account JSON, or its email/key/project split",
		encoding: "Encoding",
		encodings: "Encodings",
		endpoint: "Endpoint",
		eventLogNewestFirst: "Event log (newest first)",
		externalIdOptional: "External id (optional)",
		fallbackRegionsCommaSeparated: "Fallback regions (in order)",
		infrastructure: "Infrastructure",
		instancesKeptReadyForStreaming1100:
			"Instances kept ready for streaming (1–100)",
		k12DigitAccountId: "12-digit account id",
		label: "Label",
		leaveBlankForBitmovinManagedCloud: "Leave blank for Bitmovin managed cloud",
		leaveTheValueBlankAndBitmovinGenerates:
			"Leave the value blank and Bitmovin generates a secure random key. A key you choose yourself must be globally unique and unguessable: anyone who knows it can push into your live encoding. An ASSIGNED key cannot be deleted — unassign it (or stop the encoding) first.",
		live: "Live",
		localTimeStoredAsUtcSecondsAre:
			"Local time, stored as UTC — seconds are ignored",
		lowercaseLettersDigitsAndDashesMax63:
			"Lowercase letters, digits and dashes; max 63 characters",
		manifest: "Manifest",
		modernPathBitmovinAssumesThisRoleNo:
			"Modern path — Bitmovin assumes this role, no static keys",
		mustBeASpecificRegionOrExternal:
			"Must be a specific region (or EXTERNAL with a Cloud Connect infrastructure id) — AUTO and continent/provider aggregates are rejected",
		mustBeGloballyUniqueAndUnguessableBlank:
			"Must be globally unique and unguessable — blank is safer",
		name: "Name",
		nameOptional: "Name (optional)",
		onlyForAwsCloudConnectInfrastructuresLeave:
			"Only for AWS Cloud Connect infrastructures — leave blank for Bitmovin managed cloud",
		pasteThePlainTemplateItIsBase64:
			"Paste the plain template — it is base64-encoded on submit",
		payload: "Payload",
		pickOneOfThisAppSLive:
			"Pick one of this app's live channels, or paste an id for an encoding it did not provision",
		poolIdOtherOrg: "pool id (other org)",
		processed: "Processed",
		processingPending: "pending",
		provider: "Provider",
		received: "Received",
		region: "Region",
		reservedKeysPersistTemporaryOnesAreTied:
			"RESERVED keys persist; TEMPORARY ones are tied to one encoding",
		retry: "Retry",
		schedules: "Schedules",
		schedulingPriority0100: "Scheduling priority (0–100)",
		secretConfigured: "secret configured",
		sentAsXTenantOrgIdOn: "Sent as X-Tenant-Org-Id on every API call",
		serviceAccountCredentialsJson: "Service account credentials (JSON)",
		signature: "Signature",
		signatureUnverified: "unverified",
		signatureVerified: "verified",
		stableBetaOrAPinnedVersion: "STABLE / BETA or a pinned version",
		standingInstancesKeptWarmWhileStarted:
			"Standing instances kept warm while STARTED",
		start: "Start",
		status: "Status",
		stop: "Stop",
		subdomain: "Subdomain",
		tenantOrgIdOptional: "Tenant org ID (optional)",
		theLiveEncodingCurrentlyHoldingTheKey:
			"The live encoding currently holding the key(s) — pick one, or paste an id",
		theSubdomainIsOneDnsLabelLowercase:
			"The subdomain is one DNS label: lowercase letters, digits and dashes, at most 63 characters. A mapping belongs to a specific encoding — Bitmovin has no account-level create or delete, so both take the encoding id. Each running channel also shows its own mappings on its detail page.",
		type: "Type",
		unassign: "Unassign",
		valueOptional: "Value (optional)",
		view: "View",
		webhooks: "Webhooks",
		writeOnlyEncryptedAtRestNeverShown:
			"Write-only — encrypted at rest, never shown again",
		writeOnlyPassesThroughToBitmovinNever:
			"Write-only — passes through to Bitmovin, never stored here",
	},
	fields: {
		lmiEnableNielsen: "Enable Nielsen conversion in Encoding settings.",
		spekeUrl: "SPEKE endpoint",
		spekeApiKey: "API key (optional)",
		spekeGatewayRegion: "API Gateway region (optional)",
		spekeExternalIdMode: "External ID mode (optional)",
		spekeVaultHelp:
			"The endpoint and authentication are stored encrypted. Provide both username and password for Basic authentication.",
		spekeRoleHelp:
			"Required with an AWS role ARN. Use the region hosting the SPEKE API Gateway.",
		lmiScte35Help:
			"Pass SCTE-35 messages to the receiving Origin. The Origin generates playback manifests.",
		lmiPublishingPoint: "Publishing point",
		moqRelayUrl: "MoQ relay URL",
		moqAuthToken: "Authorization token (optional)",
		moqAuthTokenType: "Token type (optional)",
		moqPlaybackUrl: "Playback URL (subscribe-only, optional)",
		lmiPublishingPointHelp:
			"Origin publishing URL, for example https://origin.example/live/channel.isml. Stored encrypted.",
		lmiScte35Passthrough: "SCTE-35 passthrough",
		lmiId3Passthrough: "Send Nielsen ID3 tags to the metadata track",
		lmiId3Help:
			"Only tags generated by Nielsen PCM-to-ID3 conversion are sent. Enabling this stops writing those tags to audio segments. ID3 tags in the input are ignored.",
		k165535: "1–65535",
		k16ByteCencFairplayContentKey:
			"16-byte CENC/FairPlay content key; kid stays in the plan",
		accessKey: "Access key",
		accessKeyId: "Access key ID",
		accountKey: "Account key",
		accountLegacyKeys: "account {number} (legacy keys)",
		aes128Exactly16CharactersAes:
			"AES-128 = exactly 16 characters, AES-256 = exactly 32; resolved at channel start — never stored in plans",
		apiTokenConfigured: "API token configured (write-only)",
		azureAuthMethod: "Authentication",
		azureEntraClientSecret: "Microsoft Entra ID · Client secret",
		azureEntraCertificate: "Microsoft Entra ID · Certificate",
		azureTenantId: "Directory (tenant) ID",
		azureClientId: "Application (client) ID",
		azureClientSecret: "Client secret",
		azureClientCertificate: "PEM certificate and private key",
		azureClientCertificateHelp:
			"Paste the certificate and unencrypted private key in one PEM.",
		s3StorageClass: "Output storage class",
		s3Md5MetaTag: "Output MD5 metadata key",
		s3Md5MetaTagHelp:
			"S3 metadata key for the MD5 checksum of each output file.",
		s3ExternalIdMode: "External ID mode",
		s3ExternalIdGlobal: "Managed by Bitmovin (Global)",
		s3ExternalIdCustom: "Custom",
		s3ExternalId: "External ID",
		s3ExternalIdHelp: "Use the value in the AWS IAM role trust policy.",
		sftpTransferDetails: "Transfer details",
		sftpTransferVersion: "Transfer version",
		sftpConcurrentConnections: "Maximum concurrent connections",
		s3ConnectionDetails: "Connection details",
		s3BucketAddressing: "Bucket addressing",
		s3PathStyle: "Path style",
		s3VirtualHostedStyle: "Virtual-hosted style",
		s3SigningRegion: "Signing region",
		appliesToBitmovinIOBrowsing:
			"Applies to Bitmovin I/O; browsing always signs V4",
		azureSummary: "{subscription} · {group} · tenant {tenant}",
		bitmovinAssumesThisRoleNoStatic:
			"Bitmovin supplies the GLOBAL External ID. Enter the bucket and path manually in the VOD wizard.",
		contentKey32HexChars: "Content key (32 hex chars)",
		playReadyKeySeed: "PlayReady key seed (Base64)",
		playReadyKeySeedHelp: "Provide a Base64-encoded seed of at least 30 bytes.",
		customerSecretKey: "Customer secret key",
		customerSecretKeyId: "Customer secret key ID",
		decryptionKeyOptional: "Decryption key (optional)",
		externalIdOptional: "External ID (optional)",
		firewallId: "Firewall id",
		hmacAccessKey: "HMAC access key",
		hmacSecret: "HMAC secret",
		host: "Host",
		mslStreamId: "Stream ID",
		mslEventName: "Event name",
		mslPublishingUsername: "MSL5 publishing username (Digest)",
		mslPublishingPairBothOrNeither:
			"HTTP Digest username for publishing MSL5 segments. Provide both halves or neither — Bitmovin rejects a half pair at provisioning.",
		mslPublishingPassword: "MSL5 publishing password (Digest)",
		mslPublishingOnlyMsl5:
			"MSL5 only: Bitmovin rejects these fields on an MSL4 output, so an MSL4 channel ignores them. Write-only — never readable after save.",
		mslEdgeBaseUrlOptional: "Delivery edge base URL (optional)",
		mslEdgeBaseUrlHint:
			"The Akamai delivery root a viewer loads the stream from — https, no query, no trailing slash. MSL4: https://<hostname>/hls/live/<stream ID>/<event name>; MSL5: the value shown in Akamai Control Center. The app appends /<manifest name>. The link is the viewer's edge, not proof that the encoder is publishing.",
		kantarServicePassword: "Kantar service password",
		kantarServiceUserEncryptedAlongsideThe:
			"Kantar service user; encrypted alongside the password — never readable after save",
		limitParallelEncodingsOptional: "Limit parallel encodings (optional)",
		login: "Login",
		namespace: "Namespace",
		network: "Network",
		networkName: "Network name",
		nexguardLicense: "NexGuard license",
		numericAkamaiIdsAreNumbersUnlike:
			"Numeric — Akamai ids are numbers, unlike every other provider",
		ociUserSettingsCustomerSecretKeys:
			"OCI → User settings → Customer secret keys",
		passphrase16Or32Chars: "Passphrase (16 or 32 chars)",
		password: "Password",
		passwordOptional: "Password (optional)",
		pasteTheFullKeyFileClient:
			"Paste the full key file (client_email, private_key)",
		poisBasicAuthUserEncryptedAlongside:
			"POIS basic-auth user; encrypted alongside the password — never readable after save",
		port: "Port",
		portOptional: "Port (optional)",
		publicBaseUrlsOptional: "Public base URLs (optional)",
		oneLinePerBucketBucketHttpsCdn:
			"One line per bucket: bucket = https://cdn.example.com/base. Declares where the bucket is served publicly, and takes precedence over any URL derived from the destination ACL. Required for Azure containers and OCI, whose public URL cannot be inferred.",
		provideAtLeastOneOfPassword:
			"Provide at least one of password / decryption key",
		region: "Region",
		regionEndpointEndingInLinodeobjectsCom:
			"Region endpoint ending in .linodeobjects.com — stored as Bitmovin GenericS3, V4 signing",
		resolvedByTheLiveWorkerAt:
			"Resolved at channel start — plans only carry a credential reference",
		roleArn: "Role ARN",
		secretAccessKey: "Secret access key",
		secretKey: "Secret key",
		securityGroupId: "Security group id",
		serviceAccountJson: "Service account JSON",
		serviceAccountKeyJson: "Service account key JSON",
		signatureVersion: "Signature version",
		sshPortOptional: "SSH port (optional)",
		storageAccountName: "Storage account name",
		subnetId: "Subnet id",
		subnetName: "Subnet name",
		subnetOcid: "Subnet OCID",
		useTls: "Use TLS",
		username: "Username",
		webhookUrl: "Webhook URL",
		webhookUrlHint:
			"https:// only — treat like a password (Slack incoming webhooks grant post access); when SECRET_EGRESS_ALLOWED_HOSTS is set, the host must be listed there",
	},
	webhookReg: {
		delivery: {
			title: "Delivery in the last 24 hours",
			scope:
				"Up to 500 recent signed events including Live heartbeats. Processed counts confirmed completions. Heartbeats with identical receipt and processing times are unconfirmed.",
			updated: "As of {when}",
			sample: "Latest 500",
			refresh: "Refresh delivery data",
			unavailable: "Delivery data unavailable",
			verified: "Signed receipts",
			pending: "Processing unconfirmed",
			processed: "Processed",
			latency: "Latency (ms)",
			latencyHint:
				"P50 is the median. P95 and P99 show the 95th and 99th percentiles. Missing or reversed times are excluded. Clock differences affect these estimates. This tab counts up to 500 new signed events shown in the foreground, including refresh time and excluding heartbeats.",
			samples: "Samples",
			toReceiver: "Triggered → received",
			toProcessor: "Received → processed",
			toDisplay: "Received → this tab (est.)",
			receiver: "Receiver activity",
			since: "Since {when}",
			counterHint:
				"Recorded attempts for this organization since the hour began. Requests rejected before the organization was known are excluded. Retries may count more than once. Some attempts may be missing.",
			counterMissing: "Receiver counts unavailable",
			accepted: "Accepted",
			duplicates: "Duplicates",
			signatureRejected: "Signature rejected",
			limited: "Rate limited",
			invalid: "Invalid requests",
			failed: "Receiver errors",
			processingFailures: "Processing errors",
			comparison: "Compare with Bitmovin",
			coverage: "Comparable {compared} / {total}",
			gapCount: "Differences {count}",
			pollCount: "API first {count}",
			emptyComparison: "No recent registrations",
			comparisonHint:
				"Up to 50 recent subscriptions. Bitmovin records FIRED before the notification is sent. Some events stop at that step. HTTP attempt counts are unavailable. The difference equals FIRED minus muted entries and signed triggers. Timing can also affect the counts, so a difference alone cannot establish a delivery failure. Total receipts include RESOLVED events. API first marks a VOD step that finished before a matching signed receipt was recorded.",
			fired: "History (FIRED)",
			directCount: "Direct subscriptions {count}",
			directHint:
				"The encoder sends these notifications directly. They are excluded from FIRED comparisons. Each manifest shows its signed receipt and processing times. Partial coverage means the output list or receipt history may be incomplete.",
			partialDirect: "Partial coverage",
			noManifests: "Manifest details unavailable",
			unmatched: "Output unconfirmed",
			formatUnknown: "Unknown format",
			signedReceipt: "Signed receipt",
			noReceipt: "No receipt recorded",
			unconfirmed: "Receipt unconfirmed",
			signedTriggers: "Signed triggers",
			snapshot: "History captured",
			muted: "Muted",
			difference: "Difference",
			apiFirst: "API first",
			partial: "Partial history",
			unknown: "Unavailable",
			triggered: "Triggered",
			display: "In this tab (ms)",
			historyHint:
				"Trigger times cover the latest 50 signed events including heartbeats. This list excludes heartbeats. Display delay estimates the time from receipt until the row first renders in this foreground tab. A dash means no measurement.",
		},
		search: "Search by name or ID",
		allKinds: "All kinds",
		noMatches: "No matching registrations.",
		finished: "Encoding Finished",
		error: "Encoding Error",
		transferError: "Transfer Error",
		encodingStatusChanged: "Encoding Status Changed",
		liveInputStreamChanged: "Live Input Stream Changed",
		liveManifestReady: "Live Manifest Ready",
		liveEncodingHeartbeat: "Live Encoding Heartbeat",
		manifestFinished: "Manifest Finished",
		manifestError: "Manifest Error",
		creating: "Registering",
		manifestId: "Manifest ID",
		delivered: "Received",
		lastPoll: "Last poll",
		account: "Bitmovin account",
		accountLead:
			"Hooks the account still holds at account level — this app's earlier registrations and anyone else's. Remove what you no longer want; nothing is registered here any more.",
		colKind: "Kind",
		colLastDelivery: "Last delivery",
		colSubject: "Job / live run",
		colUrl: "Receiver URL",
		confirmExternalUnregister: "NOT this app's — click again to remove",
		external: "external",
		listFailed: "Could not list registrations.",
		noDelivery: "none yet",
		noneRegistered: "No webhook registrations on this account.",
		noPerEncoding:
			"No per-encoding registrations yet — rows appear once a job or live run has an encoding.",
		noteIngressChanged: "public ingress moved — re-registered",
		noteIngressUnavailable: "no public ingress — waiting",
		noteKeyRotated: "signature key rotated — re-registered",
		noteScopeChanged: "Account scope changed. Webhook operations paused.",
		noteUnresolved:
			"Registration outcome unknown. Checking again automatically.",
		noteEncoderReplaced: "Webhook removed after the encoder changed",
		noteEncoderReplacedFailed:
			"Could not remove the previous encoder’s webhook",
		noteOrphan: "encoding deleted — hook removed",
		noteTerminal: "encoding finished — hook removed",
		perEncodingLead:
			"Webhooks are registered automatically for each supported job, live run and manifest. Filter the latest 500 registrations by name, ID or kind. The last delivery time shows when a notification of that kind arrived. Polls check status independently.",
		perEncodingTitle: "Per-encoding registrations",
		removeFailed: "Removal failed.",
		reregisterFailed: "Could not request re-registration.",
		reregisterNow: "Re-register now",
		reregisterRequested:
			"Requested — waiting registrations are retried within {seconds} s.",
		runSubject: "{name} · run #{seq}",
		selectAccount: "Select an account…",
		statusActive: "registered",
		statusDeleted: "removed",
		statusFailed: "failed",
		statusSkipped: "waiting",
		thisApp: "this app",
		title: "Account-level hooks (Bitmovin → this app)",
		unregister: "Unregister",
		urlCurrent: "current ingress",
		urlStale: "previous ingress",
	},
	ingress: {
		snapshotNote:
			"This information was read when the page loaded. Refresh to check the latest state. ",
		checked: "Checked {when}",
		legacyRow: "this app (legacy, unsigned)",
		mode: "Mode",
		modeNamedTunnel: "named tunnel (INGRESS_HOSTNAME)",
		modeNone: "none",
		modeQuickTunnel: "quick tunnel (cloudflared)",
		modeStatic: "static (PUBLIC_BASE_URL)",
		none: "No public ingress — Bitmovin cannot reach this install. {reason}",
		notReported:
			"The public ingress has not been reported yet — is the background service running?",
		receiver: "Signed receiver",
		receiverHint:
			"Registrations are made automatically per encoding, each with its own receiver URL and signature key (never shown). A hook registered by hand in the Bitmovin dashboard cannot carry the key and is refused.",
		secretEnv: "signature verification on (BITMOVIN_WEBHOOK_SECRET)",
		secretGenerated: "signature verification on (generated key)",
		secretUnavailable: "signature key unavailable (MASTER_KEY)",
		since: "since {when}",
		stale: "Last checked {when} — the background service may be down.",
		title: "Public ingress",
	},
	wizardVod: {
		listDenied: "You don’t have access to this list.",
		listError: "Could not load this list. Try again.",
		savedAccount: "Saved account unavailable. Select another account.",
		savedCredential: "Saved credential unavailable. Select another credential.",
		pathRequired: "Enter an input object path.",
		bucketRequired: "Enter the bucket name.",
		optional: "{title} (optional)",
		configured: "{title} ({count})",
		setting: "{title} · {value}",
		waiting: "Waiting for a connection.",
		publicRead:
			"Allows public read access. Choose private to keep files restricted. Adding a playback URL does not change access.",
		privateAcl: "Requests PRIVATE unless an output sets its own ACL.",
		aclOmitted:
			"The restored plan requests no ACL by default. Individual output settings still apply.",
		usePrivateAcl: "Use PRIVATE",
		hevcSettings: "HEVCv2 settings in Encoding",
		changeVersion: "Change encoder version",
	},
	wizardSwitch: {
		undo: "Undo",
		continue: "Start fresh",
		pending: "A previous submission has no confirmed result yet.",
		target: "Check the previous submission for {preset} before switching.",
		ordinary: "Standard",
		reserved: "Reserved key",
		legacy: "Earlier format",
		inspect: "Check creation result",
		open: "Open the created channel",
		removed: "The channel was deleted.",
		uncertain:
			"The result is still unknown. Check again before starting a new channel.",
		unavailable:
			"Could not switch presets. Check any saved draft and browser storage, then retry.",
	},
	wizard: {
		retiredSftp:
			"SFTP output is no longer supported. Choose a different destination.",
		retiredDolby:
			"Replace AC3 with Dolby Digital or EAC3 with Dolby Digital Plus and review the audio settings.",
		codecDarPair:
			"Display aspect ratio requires both numerator and denominator",
		minGopFrames: "Minimum GOP length (frames)",
		maxGopFrames: "Maximum GOP length (frames)",
		openGop: "Open GOP",
		sarNumerator: "Sample aspect ratio numerator",
		sarDenominator: "Sample aspect ratio denominator",
		displayAspectRatio: "Display aspect ratio",
		darNumerator: "Display aspect ratio numerator",
		darDenominator: "Display aspect ratio denominator",
		qp: "Constant quantization factor (QP)",
		strictCbr: "Strict CBR (target-bitrate mode)",
		codecBitrateRange:
			"Minimum codec bitrate must not exceed maximum codec bitrate (bps).",
		codecGopRange:
			"Minimum GOP length must not exceed maximum GOP length (frames).",
		codecSarPair: "Set both the sample aspect ratio numerator and denominator.",
		scaleFilterDimensionsHelp:
			"Optional filter output size. One dimension preserves the source aspect ratio; both blank keep the source dimensions.",
		scaleFilterAlgorithmHelp:
			"Algorithm for this filter. Blank uses the API default. Later codec resizing is configured separately.",
		scaleFilterSarHelp:
			"Pixel aspect ratio. Set both numerator and denominator, or leave both blank.",
		codecAspectConflict:
			"Choose sample aspect ratio or display aspect ratio, not both.",
		codecQpRange:
			"Maximum quantization factor must not be less than the minimum.",
		codecStrictCbrMode:
			"Strict CBR requires a target bitrate without CRF or constant QP.",
		crf: "Constant rate factor (0–51)",
		hlsVideoUri: "Video playlist URI",
		hlsVideoUriHelp:
			"Optional flat .m3u8 filename. Leave blank for the derived name. For variants per audio group, include {token}. Per-Title keeps bitrate-derived names.",
		hlsVideoUriLiveHelp:
			"Optional flat .m3u8 filename. Leave blank for the derived name. Patterns and subdirectories are unavailable for Live.",
		hlsVideoUriPerTitle:
			"Individual video playlist filenames are unavailable for Per-Title. Clear this override and use the manifest's bitrate-derived names.",
		onDemandDrmTemplateUnavailable:
			"YAML export is unavailable for OnDemand MP4 DRM. Use Plan JSON or run this plan in the app to preserve DRM.",
		supplementTemplateUnavailable:
			"Use Plan JSON to keep supplementary captions, thumbnails, and provider metrics.",
		dolbyLoudnessTemplateUnavailable:
			"Use Plan JSON for Dolby Loudness. The Encoding Template schema does not include this filter.",
		spekeTemplateUnavailable: "SPEKE settings are available as Plan JSON.",
		spekeOtherSystems: "Other system IDs (optional)",
		spekeProvider: "SPEKE key provider",
		spekeSystems: "DRM systems",
		spekeSystemsHelp:
			"Select at least one DRM system supported by the key provider.",
		spekeContentHelp:
			"Optional; an ID is generated when omitted. Matching Content ID and KID request the same keys.",
		spekeIvHelp: "Required for FairPlay; 32 hex characters.",
		burnInSrt: "Burn in SRT subtitles",
		burnInSrtHelp:
			"Select an SRT file from Input files. Subtitles become part of the video.",
		burnInSrtNone: "Off",
		subtitleEncoding: "Character encoding",

		gcsRegion: "GCS region",
		gcsRegionHint:
			"Select a Google Cloud region. Leave unset to use the provider default.",
		segmentNamingTemplate: "Segment naming template",
		segmentNamingTemplateHint:
			"When set, takes precedence over segment naming. Example: seg-{rand_chars:8}-%number%.m4s",
		credentialsLoadFailed:
			"Could not load credentials. Retry to select your storage credentials.",
		accountsLoadFailed:
			"Could not load Bitmovin accounts. Retry to select an account.",
		skippedWhileMeasureOnly:
			"“{option}” is on, so {feature} is skipped. Turn that option off to use the settings saved here.",
		qcMirrorOwnFolder: "Write the measured copies to one folder",
		qcMirrorOwnFolderHelp:
			"Unchecked, each copy is written beside its rendition, in qc/ under that rendition's output folder. Checked, every copy goes to qc/ under the folder named below. A copy is named by its rendition key and nothing else, so jobs whose renditions share an output folder should each name a folder of their own: otherwise a later job replaces the copies an earlier job is measured on.",
		qcMirrorFolder: "Folder for the measured copies",
		qcMirrorFolderHelp:
			"Relative to the base output path. The copies are written to qc/ inside it; empty is the base output path itself.",
		qcMeasurementMethodHelp:
			"Set by the plan that was loaded; the wizard cannot choose it. Frame-index comparison requires cloud execution, and its scores are compared apart from the standard method's. Choosing Standard removes it.",
		previewPlacementNeedsJit:
			"Previews require generation at encoding start. Change the timing or reset Start placement to VOD (default).",
		encodingModeFromLadder: "Use ladder encoding modes / presets",
		encodingModeFromLadderHint: "Set the mode or preset in the ladder.",
		noPreset: "None (use encoding mode)",
		copiedPerTitleBitrateFixed:
			"Cleared the incompatible fixed bitrate on copied Per-Title templates. All other settings and the source job are unchanged.",
		copySourceFailed:
			"The source job could not be loaded. Check the copy link and try again; no job has been created.",
		copiedJobHint:
			"Settings copied. Review and edit them, then start encoding when ready. No new job has been created yet.",
		muxedAudioNone: "None — video only",
		muxedAudio: "Muxed-in audio",
		muxedAudioHint:
			"Audio tracks that travel INSIDE these segments. Each variant that carries its own audio needs no EXT-X-MEDIA group; the ones that carry none point at a standalone audio container instead.",
		muxedAudioFileHint:
			"The audio track written into this file together with the video.",
		ownContainer: "Standalone container",
		ownContainerLabel: "Create a separate container for this track",
		ownContainerOnHint:
			"A container of its own, referenced by an EXT-X-MEDIA group. Leave this on unless every variant that needs this track already carries it.",
		ownContainerOffHint:
			"No container of its own — this track ships only inside the video containers that carry it.",
		ownContainerOffUncarriedHint:
			"Nothing carries this track, so a container is built anyway — turning this off would drop the audio from the delivery entirely.",
		aManifestInThisPlanMultipliesHls:
			"A manifest in this plan multiplies HLS variants per audio group: give each audio rendition a media entry (group id / name / uri) and each video rendition a variant label, or the master playlist comes out incomplete. The dolby-dv-hdr10-sdr presets show the full pattern.",
		aPresetWithThatNameAlreadyExists:
			"A preset with that name already exists — pick another name.",
		aclPublicReadNeededForDirectPlayback:
			"ACL PUBLIC_READ (request public read access)",
		adaptiveSpatialTransform: "Adaptive spatial transform",
		addAdaptationSet: "Add adaptation set",
		addAudio: "Add audio",
		addCenc: "Add CENC",
		addConcatenation: "Add concatenation",
		addContainerFormat: "Add container format",
		addDash: "Add DASH",
		addDeinterlaceFilter: "Add filter",
		addDolbyStream: "Add Dolby stream",
		addEncoding: "Add encoding",
		addFairplay: "Add FairPlay",
		addHls: "Add HLS",
		addHlsMediaEntry: "Add HLS media entry",
		addIngestTrack: "Add ingest track",
		addInputFile: "Add input file",
		addKeyframe: "Add keyframe",
		addNexguardWatermarking: "Add NexGuard watermarking",
		addSmooth: "Add SMOOTH",
		addSource: "Add source",
		addSprite: "Add sprite",
		addSubtitle: "Add subtitle",
		addThumbnail: "Add thumbnail",
		addTrim: "Add input clip",
		addVideo: "Add video",
		addWebvttSubtitle: "Add WebVTT subtitle",
		additionalManifests: "Additional manifests",
		addsAProgressiveMp4QcMirrorPer:
			"Adds a QC mirror file for each video rendition (MP4, or WebM for VP9, under the qc/ output prefix). After encoding finishes, libvmaf compares it with the source automatically. View the report in VMAF Lab (/qc).",
		adoptConfigurationThreshold: "Adopt configuration threshold",
		advanced: "Advanced",
		advancedAv1: "Advanced (AV1)",
		advancedH264: "Advanced (H264)",
		advancedH265: "Advanced (H265)",
		advancedNeededOnlyForMultiAudioGroup:
			"Standard VOD can use custom video playlist filenames. Other fields assign renditions to HLS audio groups or DASH adaptation sets and set HLS variant labels. Leave routing fields unset unless you need separate audio groups or ladders.",
		advancedPaddingAspect: "Advanced (padding, aspect)",
		advancedPlacementHlsAudioGroups: "Advanced placement (HLS audio groups)",
		advancedVp9: "Advanced (VP9)",
		ai: "ai",
		alsoComputePsnr: "Also compute PSNR",
		alsoComputePsnrMoreInformation: "Also compute PSNR — more information",
		anEncryptionRowTargetsThisOutputIts:
			"An encryption row targets this output — its destination is omitted and the DRM output writes instead. A value here overrides that.",
		analysisJson: "analysis.json",
		apiDefaultCtr: "(API default — CTR)",
		appliesWhileARenditionUsesTheImplicit:
			"Applies while a rendition uses the implicit video track",
		appliesWhileARenditionUsesTheImplicit2:
			"Applies while a rendition uses the implicit audio track",
		apply: "Apply",
		aqMode: "AQ mode",
		aqStrength: "AQ strength",
		arnrMaxFrames: "ARNR max frames",
		arnrStrength: "ARNR strength",
		arnrType: "ARNR type",
		aspectMode: "Aspect mode",
		assetDescriptionFilename: "Asset description filename",
		attachDolbyVisionMetadata: "Attach Dolby Vision metadata",
		attachFilter: "Attach filter",
		attachmentOrderMattersPositionIsTheCreate:
			"Attachment order matters — position is the create order on the stream. Filters are defined in the Ladder step's filter list.",
		audioGroupId: "Audio group id",
		audioInputFile: "Audio input file",
		audioLanguage: "Audio language",
		audioMediaUri: "Audio media uri",
		audioMuxingKind: "Audio muxing kind",
		audioRenditions: "Audio renditions",
		audioVariantStreams: "Audio variant streams",
		iFrameFilename: "I-frame playlist filename",
		iFrameFilenameHint: "For multiple renditions, include the {token} token.",
		audioVideoSyncMode: "Audio/video sync mode",
		autoEnable: "Auto enable",
		autoLevelSetup: "Auto level setup",
		av1MaxLevel: "Maximum AV1 level",
		av1MaxLevelHelp:
			"Upper limit for automatic level selection. Leave blank for the provider default. Has no effect when automatic level setup is disabled.",
		av1MaxLevelDisabled:
			"AV1 maximum level has no effect while automatic level setup is disabled.",
		av1DetailPreservation: "Detail preservation",
		av1DetailPreservationHelp:
			"Tunes film grain and fine detail. AUTO applies at 25% or more of the largest AV1 output’s pixel count in the same encoding. ON/AUTO require VOD Encoder 2.291.0 or later. Blank uses the API default (OFF).",
		av1DetailPreservationVersion:
			"AUTO and ON require Encoder 2.291.0 or later. Select a supported encoder version or leave detail preservation OFF.",
		av1DetailPreservationVersionUnresolved:
			"AUTO and ON require Encoder 2.291.0 or later. This version alias has not been resolved; pin a supported numeric version to confirm compatibility.",
		encoderVersion2294Help:
			"Encoder 2.294.0 is a Beta release. Select STABLE to use the current stable release.",
		addHdr10PlusStream: "Add HDR10+ video",
		hdr10PlusMetadataPath: "HDR10+ metadata JSON path",
		hdr10PlusMetadataHelp:
			"Choose the HDR10+ JSON sidecar on the same input storage and bucket as the video. Use this stream as the source of an H.265 rendition.",
		embeddedCaptionTimelineConflict:
			"Embedded captions use the source timestamps. Remove the embedded caption sources to edit the timeline.",
		hdr10PlusTimelineConflict:
			"HDR10+ uses its video source directly. This app cannot combine it with an input timeline yet; switch to ordinary sources or remove the HDR10+ stream.",
		av1DetailPreservationOff: "OFF — Standard encoding",
		av1DetailPreservationAuto: "AUTO — Apply by resolution",
		av1DetailPreservationOn: "ON — Apply to all renditions",
		av1HdrMetadataHelp:
			"Optional HDR10 static metadata. Master display uses G(...)B(...)R(...)WP(...)L(...). MaxCLL and MaxFALL accept 0–65535; blank leaves them unset.",
		autoNull: "Auto",
		automaticAdPlacementAllsceneboundaries:
			"Automatic ad placement (allSceneBoundaries)",
		aisaSchedule: "Scheduled cue points",
		aisaDefaultLanguage: "English is the default analysis language.",
		aisaTobacco: "Detect tobacco (TOBACCO)",
		aisaAdvisoriesHelp:
			"Requires this feature to be enabled for your organization. Findings are saved in the asset description; no text is added to the video.",
		aisaAdditionalLanguagesHelp:
			"Add up to three language codes separated by commas, for example ja, de. English does not need to be added.",
		aisaPosition: "Position (seconds)",
		aisaMaxDeviation: "Max deviation (seconds)",
		aisaDuration: "Duration (seconds, optional)",
		aisaAddCue: "Add cue point",
		aisaRemoveCue: "Remove cue point",
		aisaNeedsCue: "Add at least one cue point.",
		aisaNonnegativeNumber: "Enter a number greater than or equal to 0.",
		aisaScheduleHelp:
			"Deviation 0 disables scene-boundary adjustment; matching cut frames across codecs are not guaranteed.",
		bFrames: "B-frames",
		back: "Back",
		aesKeyFileUri: "Key filename",
		aesKeyFileUriHelp:
			"An existing key filename relative to the encrypted output. Serve the key through your authorized playback endpoint.",
		base64PublicManifestMetadata: "Base64 — public manifest metadata",
		baselinePreset: "Baseline preset",
		basics: "Basics",
		beforeYouStartPresetChecklist: "Before you start — preset checklist",
		bitmovinAccount: "Bitmovin account",
		bitrateBps: "Bitrate (bps)",
		bitrateSelection: "Bitrate selection",
		blocked: "blocked",
		browseStorage: "Browse storage…",
		browseThePresetGallery: " Browse the preset gallery",
		bucket: "Bucket",
		buckets: "Buckets",
		bufsizeBits: "Bufsize (bits)",
		cabac: "CABAC",
		campaignAUhd: "campaign-a, uhd",
		change: "Change",
		channelLayout: "Channel layout",
		channelName: "Channel name",
		heAacSignaling: "Signaling",
		heAacBitrateLimit: "Maximum {bps} bps",
		codecConfigurationName: "Codec configuration name",
		clEnumEmptyClStereo: "CL_* enum — empty = CL_STEREO",
		clientManifest: "Client manifest",
		closedCaptions: "Closed captions",
		cloudRegion: "Cloud region",
		codec: "Codec",
		codecBufsizeFactor: "Codec bufsize factor",
		codecMaxBitrateFactor: "Codec max bitrate factor",
		codecMinBitrateFactor: "Codec min bitrate factor",
		colorConfig: "Color config",
		colorPrimaries: "Color primaries",
		colorSpace: "Color space",
		colorTransfer: "Color transfer",
		outputColorRange: "Output color range",
		chromaLocation: "Chroma location",
		inputColorOverrides: "Input color overrides",
		inputColorSpace: "Input color space",
		inputColorRange: "Input color range",
		inputColorPrimaries: "Input color primaries",
		inputColorTransfer: "Input color transfer",
		drmResourceName: "DRM resource name",
		drmResourceDescription: "Description",
		drmDestinationAcl: "Output access",
		drmInheritAcl: "Inherit output setting",
		drmStorageDefaultAcl: "Storage default",
		drmPrivateAcl: "Private",
		drmPublicReadAcl: "Public read",
		dolbyDigitalAdvanced: "Dolby audio metadata",
		dolbyLoudnessMode: "Loudness processing",
		dolbyLoudnessPassthrough: "Preserve level",
		dolbyLoudnessManual: "Manual correction",
		dolbyDialnorm: "Dialogue level (dBFS)",
		dolbyPeakLimit: "Peak limit (dB)",
		dolbyDynamicRangeCompression: "Dynamic range compression",
		dolbyDrcAuto: "Auto",
		dolbyLfeLowPassFilter: "LFE low-pass filter (120 Hz)",
		dolbyNinetyDegreePhaseShift: "90-degree phase shift",
		dolbyThreeDbAttenuation: "3 dB attenuation",
		dolbyDrcLineMode: "Line mode compression",
		dolbyDrcRfMode: "RF mode compression",
		dolbyDrcNone: "Off",
		dolbyDrcFilmStandard: "Film standard",
		dolbyDrcFilmLight: "Film light",
		dolbyDrcMusicStandard: "Music standard",
		dolbyDrcMusicLight: "Music light",
		dolbyDrcSpeech: "Speech",
		dolbySurroundMode: "Dolby Surround signaling",
		dolbySurroundExMode: "Dolby Surround EX signaling",
		dolbyDownmixPreferredMode: "Preferred stereo downmix",
		dolbyLtRtCenterMixLevel: "Lt/Rt center mix level",
		dolbyLtRtSurroundMixLevel: "Lt/Rt surround mix level",
		dolbyLoRoCenterMixLevel: "Lo/Ro center mix level",
		dolbyLoRoSurroundMixLevel: "Lo/Ro surround mix level",
		commaSeparatedEncodingLabelsTagsThatGroup:
			"Comma separated — Encoding.labels tags that group results in Bitmovin statistics; empty = none",
		commaSeparatedInTheChosenUnit: "Comma-separated, in the chosen unit",
		compareYourBuiltPlanAgainstASample:
			"Compare your built plan against a sample or one of your saved presets",
		complexityFactor: "Complexity factor",
		configuredInSettingsBitmovinAccounts:
			"Configured in Settings → Bitmovin accounts",
		container: "Container",
		contentKeyVault: "Content key (vault)",
		contentKeyOrSeedVault: "Content key or seed (vault)",
		playReadyCredentialHelp:
			"Select a saved content key or a PlayReady key seed.",
		clearKeyRequiresNoManifests:
			"Turn off manifest generation for standalone ClearKey output.",
		contentKey32Hex: "Content key (32 hex chars)",
		contentKeyMustBe32Hex:
			"The key must be exactly 32 hex characters (16 bytes).",
		enterKeyDirectly: "Enter key directly…",
		inlineKeyDefaultLabel: "Wizard content key",
		inlineKeyStoredEncrypted:
			"Saved as a DRM_CENC credential — AES-256-GCM encrypted at rest, write-only afterwards. The plan carries only the reference.",
		saveKeyAndUse: "Save key and use it",
		contentKeysStayInTheVaultA:
			"DRM credentials stay encrypted in the vault; each row carries a credential reference. Encrypted outputs use the DRM destination.",
		contentReference: "Content reference",
		copyChromaLoc: "Copy chroma loc",
		copyColorRange: "Copy color range",
		copyColorSpace: "Copy color space",
		copyPreview: "Copy preview",
		copyPrimaries: "Copy primaries",
		copyTransfer: "Copy transfer",
		couldNotReadTheSelectedFile: "Could not read the selected file",
		couldNotSaveThePreset: "Could not save the preset.",
		cpuUsed: "CPU used",
		creationMode: "Creation mode",
		credential: "Credential",
		credentials: "Credentials",
		current: "current:",
		dashAdaptationSet: "DASH adaptation set",
		dashAdaptationSetRoutingAppearsHereOnce:
			"DASH adaptation-set routing appears here once a DASH manifest declares adaptation sets (Manifests step) — used by the dolby multi-ladder presets.",
		dashOptions: "DASH options",
		dashStreamMpd: "DASH (stream.mpd)",
		default: "(default)",
		default10: "Default 10",
		default6: "Default 6",
		defaultApi: "Default (API)",
		defaultEnWebvttSegNumberVtt: "Default en_webvtt_seg_%number%.vtt",
		defaultInitHdr: "Default init.hdr",
		defaultInitMp4: "Default init.mp4",
		defaultOutputMov: "Default output.mov",
		defaultOutputTs: "Default output.ts",
		defaultOutputWebm: "Default output.webm",
		encoderDefaultWhenEmpty:
			"Optional. Leave empty to use the encoder's default.",
		subtitleMuxingDetails: "WebVTT details",
		subtitleStartOffsetHint:
			"Match the timestamp offset of the transport-stream video and audio in the same playlist.",
		startOffsetS: "Start offset (s)",
		startOffsetHint:
			"Offsets the MPEG-TS timestamps by this many whole seconds. Leave empty to use the encoder's default.",
		defaultSegNumberChk: "Default seg_%number%.chk",
		defaultSegNumberTs: "Default seg_%number%.ts",
		addDeliveryMirror: "Add delivery mirror",
		deliveryMirror: "Delivery mirror",
		deliveryMirrors: "Additional delivery mirrors",
		defaultSegmentNumberM4s: "Default segment_%number%.m4s",
		defaultThumbnailNumberJpg: "Default thumbnail-%number%.jpg",
		defaultVodHighQuality: "Default VOD_HIGH_QUALITY",
		demoChannelJp: "Demo Channel JP",
		description: "Description",
		destinationPath: "Destination path",
		dialogueIntelligence: "Dialogue intelligence",
		diffVsPreset: "Diff vs preset",
		discardImport: "Discard import",
		dismissPresetNotice: "Dismiss preset notice",
		dolbyDvHdr10SdrLaddersRunAs:
			"Dolby DV/HDR10/SDR ladders run as sibling encodings (the API rejects mixed dynamic-range formats in one encoding) whose muxings merge into shared manifests. Multi-encoding plans are POST_ENCODING-only — JIT raises PLAN_MULTI_ENCODING_JIT in the preview. When rows exist, streams, renditions and keyframes gain an encoding select.",
		dolbyVisionMetadata: "Dolby Vision metadata",
		dolbyvisionBox: "DolbyVision box",
		drmCencCredentialTheKeyItselfNever:
			"DRM_CENC credential — the key itself never enters the plan",
		drmKind: "DRM kind",
		drmOutputOwnsTheDestination: "DRM output owns the destination",
		durationS: "Duration (s)",
		dvProfile: "DV profile",
		dvTrackSignalingOnTheMp4Box: "DV track signaling on the MP4 box",
		dynamicRangeFormat: "Dynamic range format",
		enableAiSceneAnalysis: "Analyze within the main encoding",
		inlineVodAnalysisHelp:
			"Writes scene metadata as JSON during the main encoding. You can add ad cues and keyframes to the main output.",
		standaloneVodAnalysis: "Clipping API",
		enableStandaloneVodAnalysis: "Analyze with the Clipping API",
		standaloneVodAnalysisHelp:
			"Starts a separate analysis of the original video. All three options write analysis JSON and 720p HLS to the selected output.",
		standaloneVodAnalysisMode: "Clipping API action",
		standaloneVodAnalysisOnly: "Export analysis results",
		standaloneVodAnalysisOnlyHelp:
			"Write the analysis JSON and 720p HLS preview.",
		standaloneVodAnalysisPrepare: "Prepare for later clipping",
		standaloneVodAnalysisPrepareHelp:
			"Also save video for generating clips later in the Library. Select ‘Use Bitmovin API’ in the clip editing settings.",
		standaloneVodAnalysisGenerate: "Generate clips automatically",
		standaloneVodAnalysisGenerateHelp:
			"Also export clips based on the instruction you enter.",
		standaloneVodAnalysisPrompt: "Clip instruction",
		standaloneVodAnalysisPromptRequired: "Enter a clip instruction.",
		standaloneVodAnalysisSubtitles: "Include subtitles",
		standaloneVodAnalysisUnavailable:
			"Turn off Clipping API analysis or enable it for this deployment.",
		standaloneVodAnalysisTargetRequired:
			"Choose one original video from S3 or a GCS service-account input and a compatible output to use the Clipping API.",
		enableKantarAudioWatermarking: "Enable Kantar audio watermarking",
		encoderVersion: "Encoder version",
		encoding: "Encoding",
		encodingLevelKeyframesCutSegmentsAtAd:
			"Encoding-level keyframes cut segments at ad-break times (seconds).",
		encodingMode: "Encoding mode",
		encodingStartOptions: "Encoding start options",
		encodingModePresetConflict:
			"When using a quality preset, set Encoding start options > Encoding mode back to (default).",
		mixedEncodingModeGuidance:
			"Prefer one video codec per job. Advanced mixed-codec jobs require explicit settings without presets and a common encoding mode.",
		concatAvQualificationError:
			"Use matching video/audio sources, trim ranges, positions and padding for cloud concatenation.",
		onDemandClearDrmGuidance:
			"For clear OnDemand DASH, use MP4 muxings without DRM. Put clear and encrypted MP4 outputs in separate encoding plans.",
		encryptionMode: "Encryption mode",
		endPictureTiming: "End picture timing",
		endTimecode: "End timecode",
		enterManually: "Enter manually",
		fairplayIv32Hex: "FairPlay IV (32 hex)",
		fairplayUri: "FairPlay URI",
		false: "false",
		fileStream: "File stream",
		filename: "Filename",
		filenamePattern: "Filename pattern",
		filter: "Filter",
		filterKey: "Filter key",
		filtersDeinterlace: "Filters (ordered)",
		defineAndAttachDeinterlace: "Define a deinterlace filter and attach it",
		fixTheValidationIssuesAboveBeforeSaving:
			"Fix the validation issues above before saving — only a valid plan can be stored as a preset.",
		forcedRenditionAboveHighest: "Forced rendition above highest",
		forcedRenditionFactor: "Forced rendition factor",
		forcedRenditionMode: "Forced rendition mode",
		fragmentDurationMs: "Fragment duration (ms)",
		frameRateFps: "Frame rate (fps)",
		frameSelection: "Frame selection",
		gBRWpLMasteringMetadata: "G(…)B(…)R(…)WP(…)L(…) mastering metadata",
		generationTiming: "Generation timing",
		gridColumnsVtiles: "Grid columns (vTiles)",
		gridRowsHtiles: "Grid rows (hTiles)",
		groupId: "Group id",
		h264PictureTiming: "H264 picture timing",
		handleVariableInputFps: "Handle variable input FPS",
		handleVariableInputFpsMoreInformation:
			"Handle variable input FPS — more information",
		hdr: "HDR",
		heightP: "Height (p)",
		heightPx: "Height (px)",
		hideImport: "Hide import",
		highComplexityBoundary: "High-complexity boundary",
		hlsOptions: "HLS options",
		hlsStreamM3u8: "HLS (stream.m3u8)",
		hlsVariantLabel: "HLS variant label",
		host: "Host",
		hostPortLiveInTheSftpCredential: "host/port live in the SFTP credential",
		noCredentialNeeded: "No credential needed",
		httpsAuthFree: "HTTPS (auth-free)",
		thumbnailSampling: "Sampling",
		thumbnailInterval: "Regular interval",
		thumbnailIntervalSeconds: "Thumbnail interval (seconds)",
		thumbnailWidth: "Width (px)",
		spriteJpegQuality: "JPEG quality (%)",
		iFramePlaylists: "I-frame playlists",
		imageFilename: "Image filename",
		imagesPerFile: "Images per file",
		implicitAudioReadsTheSameObjectAs:
			"Implicit audio reads the same object as the video by default. Point it at a different input file when the audio is a separate object (separate A/V).",
		implicitAudioTrackEncoding: "Implicit audio track → encoding",
		implicitSet: "(implicit set)",
		implicitVideoTrackEncoding: "Implicit video track → encoding",
		importPlanJson: "Import plan JSON…",
		importPlanJsonExpert: "Import plan JSON (expert)",
		incomplete: "incomplete",
		infrastructureAdvanced: "Infrastructure (advanced)",
		infrastructureId: "Infrastructure id",
		infrastructureRegion: "Infrastructure region",
		ingestTrackFileStreamOrDolbyStream:
			"Ingest track, file stream or Dolby stream from the Sources step",
		initSegment: "Init segment",
		initSegmentNameTemplate: "Init segment name template",
		framesPerCmafChunk: "Frames per CMAF chunk",
		cmafCompatibility:
			"CMAF: H264/AAC with DASH or Live Media Ingest. HLS and DRM are not supported.",
		injectedIntoBitmovinAccountidTheOneException:
			"Injected into bitmovin.accountId — the one exception to verbatim submission",
		inputAudioTrackImplicit: "Input audio track (implicit)",
		inputFile: "Input file",
		inputFile1PrimaryRequired: "Input file 1 — primary (required)",
		inputFiles: "Input files",
		inputFormat: "Input format",
		inputStreamNeedsAVisionMetadataSidecar:
			"INPUT_STREAM needs a VISION_METADATA sidecar stream",
		inputVideoTrackImplicit: "Input video track (implicit)",
		intervalDistance: "Interval (distance)",
		intervalStartRecommendedForTrickPlay:
			"INTERVAL_START recommended for trick-play",
		iv32HexChars: "IV (32 hex chars)",
		jobName: "Job name",
		jpgJpegPng: ".jpg / .jpeg / .png",
		justInTimeWithTheEncodingStart: "At encoding start",
		k2RungH264AacJitHls: "2-rung H264 + AAC, JIT HLS",
		kantarChannelThisContentIsReportedUnder:
			"Kantar channel this content is reported under",
		kantarCredential: "Kantar credential",
		kantarLicenseIdInteger: "Kantar license id (integer)",
		kantarWatermarkingServiceEndpoint: "Kantar watermarking service endpoint",
		key: "Key",
		kid32HexChars: "kid (32 hex chars)",
		kidIsPublicNeverPasteTheContent:
			"kid is PUBLIC — never paste the content key here",
		kind: "Kind",
		label: "Label",
		labels: "Labels",
		ladder: "Ladder",
		lang: "Lang",
		language: "Language",
		level: "Level",
		levelHighTier: "Level high tier",
		licenseId: "License id",
		licenseUri: "License URI",
		loadFile: "Load file…",
		lossless: "Lossless",
		loudnessControlAtmos: "Loudness control (Atmos)",
		lowComplexityBoundary: "Low-complexity boundary",
		mainReferenceStream: "Main (reference stream)",
		manifestFilename: "Manifest filename",
		manifestType: "Manifest type",
		manifests: "Manifests",
		masterDisplay: "Master display",
		masterVersion: "Master version",
		maxBitrateBps: "Max bitrate (bps)",
		maxBitrateStepSize: "Max bitrate step size",
		maxCtuSize: "Max CTU size",
		maxKeyframeInterval: "Max keyframe interval",
		maxcll: "MaxCLL",
		maxfall: "MaxFALL",
		mediaUri: "Media uri",
		mediaVersion: "Media version",
		metadataInputFileOptional: "Metadata input file (optional)",
		metadataSource: "Metadata source",
		metadataStream: "Metadata stream",
		meteringMode: "Metering mode",
		minBitrateBps: "Min bitrate (bps)",
		minBitrateStepSize: "Min bitrate step size",
		minKeyframeInterval: "Min keyframe interval",
		mode: "Mode",
		motionEstimation: "Motion estimation",
		motionSearch: "Motion search",
		motionSearchRange: "Motion search range",
		multiLegPlansWhichLegThisManifest:
			"Multi-leg plans: which leg this manifest enumerates",
		mustBeReplacedWithYourRealObject:
			" must be replaced with your real object paths before starting.",
		mvPredictionMode: "MV prediction mode",
		mvSearchRangeMax: "MV search range max",
		myPresets: "My presets",
		namesThisLadderSVariantEntriesWhen:
			"Names this ladder's variant entries when the master multiplies variants per audio group — match it across the ladder (dv81 / sdr in the dolby-dv-hdr10-sdr presets). Single-audio-group HLS does not need it.",
		newVodJob: "New VOD Job",
		nexguardLicense: "NexGuard license",
		nexguardWatermarking: "NexGuard watermarking",
		nexguardPayloadId: "NexGuard payload ID",
		next: "Next",
		noAudioRenditionsVideoOnlyPlansSkip:
			"No audio renditions — video-only plans skip the implicit audio ingest track.",
		noManifestsSelectedSegmentsWillBeWritten:
			"Segmented outputs are selected without a playable playlist. Select a manifest for these outputs.",
		noVideoRenditionsAudioOnlyPlansAre:
			"No video renditions — audio-only plans are valid (Dolby Atmos masters).",
		none: "(none)",
		noneAddOneToExtractJpegThumbnails:
			"None. Add one to extract JPEG thumbnails from a rendition at the given positions.",
		noneAddOneToGenerateATiled:
			"None. Add one to generate a tiled scrub-preview image plus a WebVTT index from a rendition, sampled at the given interval.",
		null: "null",
		offsetS: "Offset (s)",
		onDemandProfile: "ON_DEMAND profile",
		oneOrMoreContainerOutputsPerRendition:
			"One or more container outputs per rendition, each with its encryption configured inline. A stream can have several containers (e.g. fMP4 for DASH + TS for HLS, as in the per-title H264 samples) — each extra container gets its own resource key.",
		oneTileEveryNUnits: "One tile every N units",
		onlyNeededForMultiAudioGroupHls:
			"Only needed for multi-audio-group HLS (Dolby ladders) — see the dolby presets. With a single audio group the default placement is already correct and these stay unset.",
		optionalShownInThePresetGallery: "Optional — shown in the preset gallery",
		optionalVtt: "Optional, .vtt",
		output: "Output",
		outputLanguageCodes: "Additional analysis languages",
		outputPath: "Output path",
		packaging: "Packaging",
		paddingAfterS: "Padding after",
		paddingBeforeS: "Padding before",
		parity: "Parity",
		partitionedPlansMustAssignEveryRenditionTo:
			"Partitioned plans must assign every rendition to an encoding",
		pasteAFullEncodingplanEverySdkField:
			"Paste or load a plan JSON to edit it in the wizard. Plans with settings the wizard cannot preserve stay in JSON editing mode. Importing does not create or start a job; template saving and execution are separate actions.",
		perRenditionPlacementHlsGroupsDashSets:
			"Per-rendition placement (HLS groups / DASH sets)",
		perTitleAndMultiEncodingPlansMust:
			"Per-Title and multi-encoding plans must generate their manifests after encoding — the validation in the preview enforces it.",
		perTitleConfiguration: "Per-Title configuration",
		perTitleSavedConfiguration: "Saved Per-Title configuration",
		perTitleAutoRepresentations: "Generate renditions automatically",
		perTitleAutoRepresentationsHelp:
			"Bitmovin analyzes the input video and selects resolutions and bitrates for the ladder.",
		perTitleFixedRules: "Fixed-resolution and bitrate rules",
		perTitleFixedResolutionBitrate: "Per-title fixed resolution & bitrate",
		perTitleLeavesBitrateToTheAlgorithm:
			"Per-Title chooses the bitrate automatically.",
		perTitleSamplesPinRateToNull:
			"Per-Title samples set the frame rate automatically.",
		perTitleTemplatesLeaveBitrateToThe:
			"Per-title templates leave bitrate to the algorithm (manifests are generated after encoding)",
		perTitleVariantUri: "Per-title variant uri",
		pinnedEncoderVersion: "Pinned encoder version",
		pinnedVersion: "Pinned version…",
		pinnedVersionEG22660: "Pinned version, e.g. 2.266.0",
		pixelFormat: "Pixel format",
		placeholder: "placeholder",
		placeholderPaths: "Placeholder paths",
		placeholdersResolved: "placeholders resolved",
		placementExtras: "Placement & extras",
		providerQualityMetadata: "Compute PSNR during encoding",
		providerQualityMetadataHelp:
			"Bitmovin measures PSNR for supported fixed video renditions. See the results in the job’s Resources tab.",
		planDefault: "(plan default)",
		planIsIncomplete: "Plan is incomplete",
		planJson: "Plan JSON",
		planPreview: "Plan preview",
		planValidation: "Plan validation",
		resizePlanPreview: "Resize plan preview",
		showPlan: "Show plan",
		reviewSummary: "Job summary",
		reviewEnabledOptions: "Enabled features",
		reviewInputLocation: "Choose the input credential or location.",
		reviewKeyframes: "Keyframes",
		reviewOutputLocation: "Choose the output credential or location.",
		reviewHlsFmp4Version:
			"Set the HLS media playlist version to 6 or later for fMP4 output (EXT-X-MAP).",
		playreadyLaUrl: "PlayReady LA URL",
		playreadyPssh: "PlayReady PSSH",
		playReadyWrmHeaderXml: "PlayReady WRM header custom attributes (XML)",
		playReadyWrmHeaderXmlHelp:
			"Use the public XML provided by your DRM provider.",
		position: "Position",
		positions: "Positions",
		postEncodingAfterFinished: "After encoding",
		preset: "preset:",
		preset2: "Preset",
		presetChecklist: "Preset checklist",
		presetConfiguration: "Preset configuration",
		presetName: "Preset name",
		chooseFromTemplates: "Choose from templates…",
		presetsAreThePythonSampleGoldenPlans:
			"Presets are ready-made sample configurations: swap the placeholder credentials and storage below for your own (managed under Settings → Credentials), then pick the Bitmovin account. Sample object paths that are not flagged here may still need adjusting to your bucket layout — discard and re-import the edited JSON for free-form changes.",
		preview: "Preview",
		previewWatchWhileEncodingManifestListsOn:
			"Preview = watch-while-encoding manifest lists on the start request",
		producesOnlyThePerVideoQcMirror:
			"Produces only the per-video QC mirror files (MP4, or WebM for VP9, under the qc/ output prefix), with no HLS/DASH muxings or manifests, audio outputs, thumbnails, sprites or DRM. This configuration is for VMAF/PSNR measurement. Choose the storage output where the QC mirrors will be written. Delivery format and manifest controls are disabled while this is on.",
		profile: "Profile",
		psnrDbRidesTheSameLibvmafPass:
			"PSNR (dB) rides the same libvmaf pass and shows alongside VMAF in the report.",
		psyRdo: "Psy RDO",
		psyRdoq: "Psy RDOQ",
		psyTrellis: "Psy trellis",
		publicInitializationVectorTheKeyStaysIn:
			"Public initialization vector — the key stays in the vault",
		qpMax: "QP max",
		qpMin: "QP min",
		quality: "Quality",
		rateOvershoot: "Rate overshoot %",
		rateUndershoot: "Rate undershoot %",
		rcLookahead: "RC lookahead",
		rePointToOutput: "Re-point to output",
		realObjectPathExt: "real/object/path.ext",
		referenceFrames: "Reference frames",
		relativeToBaseEmptyTheMuxingS:
			"Relative to base — empty = the muxing's derived path",
		relativeToTheBaseOutputPath: "Relative to the base output path",
		relativeToTheBaseOutputPathWhere:
			"Relative to the base output path — where Kantar's processing report is written",
		remove: "Remove",
		removeContainer: "Remove container",
		removeDolbyVisionMetadata: "Remove Dolby Vision metadata",
		removeEncryption: "Remove encryption",
		removeHlsMediaEntry: "Remove HLS media entry",
		removeNexguardWatermarking: "Remove NexGuard watermarking",
		renditionsJoinASetViaTheirDash:
			'Renditions join a set via their "DASH adaptation set" extra. Absent ⇒ the implicit video+audio pair.',
		replaceWithVaultCredential: "Replace with vault credential…",
		reportPath: "Report path",
		reports: "reports",
		representationType: "Representation type",
		requiredEGVideoMp4VideoIsmv: "Required — e.g. video.mp4 / video.ismv",
		review: "Review",
		reviewThePlanOnTheRightThe:
			"Review the plan preview — the operation list is exactly what will be executed, in order.",
		routesThisRenditionIntoTheMatchingSet:
			"Routes this rendition into the matching set declared under Manifests → DASH options (label routing) — how the dolby multi-ladder presets keep DV/HDR10/SDR ladders apart. Unset = the implicit video/audio pair.",
		runVmafQcAfterEncoding: "Run VMAF QC after encoding",
		runVmafQcAfterEncodingMoreInformation:
			"Run VMAF QC after encoding — more information",
		sameObjectAsTheVideo: "(same object as the video)",
		sameObjectAsTheVideoUnlessChanged:
			"Same object as the video unless changed",
		sampleRateHz: "Sample rate (Hz)",
		samples: "Samples",
		sao: "SAO",
		saveAsPreset: "Save as preset",
		savedItIsNowInThePreset:
			"Saved. It is now in the preset gallery under “My presets”.",
		saving: "Saving…",
		sceneCutThreshold: "Scene-cut threshold",
		segmentLengthS: "Segment length (s)",
		segmentNaming: "Segment naming",
		selectABaseline: "Select a baseline…",
		selectABitmovinAccountInStep1: "Select a Bitmovin account in Basics.",
		selectAccount: "Select account…",
		selectCredential: "Select credential…",
		selectFileStream: "Select file stream…",
		selectFilter: "Select filter…",
		selectInputFile: "Select input file…",
		selectSourceStream: "Select source stream…",
		selectStream: "Select stream…",
		selectingAnS3CredentialOpensTheBrowser:
			"Selecting an S3 credential opens the browser",
		selectionMode: "Selection mode",
		separateDolbyVisionMetadataSidecarEmptyEmbed:
			"Select a Dolby Vision XML file on the same input storage as the video. Leave blank for embedded metadata.",
		serverManifest: "Server manifest",
		serverUrl: "Server URL",
		set: "set",
		setWithManifestTypeForFragmentedMp4:
			"Set with manifest type for fragmented MP4; both empty = progressive",
		severalManifestsOfOneKindAreValid:
			"Several manifests of one kind are valid — the segment-timeline sample writes a TEMPLATE and a TIMELINE DASH manifest side by side.",
		showSummary: "Show summary",
		singleMp4SegmentbaseRepresentationsDashOnDem:
			"Single-MP4 SegmentBase representations (DASH_ON_DEMAND muxings)",
		skdLicenseTokenUri: "skd:// license token uri",
		slices: "Slices",
		sourceStream: "Source stream",
		sources: "Sources",
		speechThreshold: "Speech threshold (%)",
		sprite: "sprite",
		spriteJpg: "sprite.jpg",
		spriteJpgResourceName: "sprite.jpg (resource name)",
		spriteName: "Sprite name",
		spriteVtt: "sprite.vtt",
		spritesTrickPlay: "Sprites (trick-play)",
		startEncoding: "Start encoding",
		startEncodingImportedPlan: "Start encoding (imported plan)",
		startOptionsAdvanced: "Start options (advanced)",
		startPictureTiming: "Start picture timing",
		startPlacement: "Start placement",
		startRequestPertitleBlocksPairThemWith:
			"Pair the per-title start settings with per-title stream modes on the ladder. Generate manifests after encoding.",
		startTimecode: "Start timecode",
		startencodingrequestEncodingmodeEmptyApiDefa:
			"Encoding mode — leave blank to use the provider default.",
		startencodingrequestHandlevariableinputfpsDr:
			"Variable input frame rate — drop or duplicate frames to keep audio and video synchronized.",
		startencodingrequestTweaksFailsWithDolbyDigi:
			"Advanced encoder tweaks cannot be combined with Dolby Digital, Dolby Digital Plus or Dolby Atmos audio. The plan is checked before submission.",
		starting: "Starting…",
		stream: "Stream",
		streamMode: "Stream mode",
		modeMixed: "Mixed",
		modePerTitle: "Per-Title",
		intakeQcRequired: "Select a passing input QC report.",
		intakeQcSource: "Use one versioned S3 or Generic S3 video for input QC.",
		modeStandard: "Standard",
		streamModeAll: "Stream mode (all video renditions)",
		strength: "Strength",
		subMe: "Sub-ME",
		subMeNumeric: "Sub-ME (numeric)",
		submitFailed: "Submit failed",
		subtitleTracksWebvtt: "Subtitle tracks (WebVTT)",
		subtitleWebvtt: "subtitle · WEBVTT",
		targetQualityCrf: "Target quality CRF",
		targetQualityQp: "Target quality QP",
		templateYaml: "Template YAML",
		templateGenerationUnavailable:
			"Template YAML is unavailable for this plan. You can use Plan JSON.",
		theInputStreamThisTrimWraps: "The input stream this clip wraps",
		theObjectAStreamReadsWhenIt:
			"The object a Stream reads when it references this file",
		theObjectDeclaredInInputFilesThis:
			"The object (declared in Input files) this stream reads",
		thePlanIsSubmittedAsImportedThe:
			"The original JSON is preserved. Use Edit JSON to change it, save it as a template, or explicitly create the job. The selected account is used when the plan has none.",
		theProcessingReportIsOperationalDataSo:
			"The processing report is operational data, so it is normally written PRIVATE even when the delivery output is public. Unchecked, the report inherits the storage output's public/private setting like every other destination.",
		theseEncryptionRowsTargetAnOutputKey:
			"These encryption rows target an output key that no longer exists (its rendition was renamed or removed). Re-point them to a current output or remove them — otherwise the preview flags an unresolved reference.",
		thisPlanHasNoAudioRenditionAdd:
			"This plan has no audio rendition — add one on the Ladder step or the plan will be rejected (Kantar watermarks audio).",
		thisPlanReferencesNoVaultCredentials:
			"This plan references no vault credentials.",
		thumbnail: "thumbnail",
		thumbnailNumberJpg: "thumbnail-%number%.jpg",
		thumbnails: "Thumbnails",
		tileColumns: "Tile columns",
		tileHeightPx: "Tile height (px)",
		tileWidthPx: "Tile width (px)",
		timeBasedSeconds: "Time-based (seconds)",
		timeS: "Time (s)",
		timecodeTrackSmpte12m: "Timecode track (SMPTE-12M)",
		trellis: "Trellis",
		true: "true",
		tuInterDepth: "TU inter depth",
		tuIntraDepth: "TU intra depth",
		type: "Type",
		unassigned: "(unassigned)",
		unit: "Unit",
		unset: "(unset)",
		useInsteadOfRowsColumnsNotBoth: "Use instead of rows×columns, not both",
		valid: "Valid ✓",
		variantLabelsMostlyBelongOnVideoRenditions:
			"Variant labels mostly belong on video renditions; audio/subtitle placement happens via the media entry below.",
		variantsPerAudioGroup: "Variants per audio group",
		vaultCredentialTheLicenseItselfNeverEnters:
			"Vault credential — the license itself never enters a plan",
		vaultCredentialTheServiceLoginPasswordNever:
			"Vault credential — the service login/password never enter a plan",
		videoMuxingKind: "Video muxing kind",
		videoRenditions: "Video renditions",
		visionMetadataStreamsFromTheSourcesStep:
			"VISION_METADATA streams from the Sources step",
		vmafModel: "VMAF model",
		vmafOnlySkipDeliveryOutputs: "VMAF only (skip delivery outputs)",
		vmafOnlySkipDeliveryOutputsMoreInformation:
			"VMAF only (skip delivery outputs) — more information",
		vodDefault: "VOD (default)",
		vodPreview: "VOD + Preview",
		watermarkType: "Watermark type",
		webvttFileStreamsComeFromTheSources:
			"WEBVTT file streams come from the Sources step",
		webvttIndex: "WebVTT index",
		weightPredictionB: "Weight prediction (B)",
		weightPredictionP: "Weight prediction (P)",
		weightedPredictionP: "Weighted prediction (P)",
		widevinePssh: "Widevine PSSH",
		widthOrHeightRequired: "Width or height required",
		widthOrHeightRequiredOtherIsDerived:
			"Width or height required; other is derived",
		withColumnsOrUseImagesFile: "With columns; or use images/file",
		withRowsOrUseImagesFile: "With rows; or use images/file",
		wizardSteps: "Wizard steps",
		writeTheReportPrivatelyAclPrivate:
			"Write the report privately (ACL PRIVATE)",
		writeTheReportPrivatelyAclPrivateMore:
			"Write the report privately (ACL PRIVATE) — more information",
		yourIdentifierForThisAssetInKantar:
			"Your identifier for this asset in Kantar's reporting",
		yuv420p10leForMain10Hdr10: "YUV420P10LE for MAIN10/HDR10",
	},
	delivery: {
		galleryTitle: "Delivery presets",
		galleryIntro:
			"Curated file-delivery specs: a plan plus a machine-readable requirements table. Load one, and the wizard warns when your edits deviate from the spec. Export as a .bitovp-preset.json file to encode your own platform's delivery spec — we ship the mechanism and generic examples, never third-party specs.",
		importButton: "Import preset file",
		importing: "Importing…",
		importFailed: "Import failed: {error}",
		importSelfDeviations:
			"Imported with {count} self-deviation(s): the file's example plan does not fully satisfy its own constraints — review before relying on it.",
		requirementCol: "Requirement",
		exportButton: "Export JSON",
		suggestedGateLine: "Suggested QC gate: {metric} ≥ {gte} (advisory)",
	},
	wizardX: {
		dynamicIngest: "Dynamic",
		staticIngest: "Static",
		generateIngestKey: "Generate a stream key",
		assignIngestKey: "Use an existing stream key",
		srtListen: "Listener",
		srtCall: "Caller",
		liveAdSignaling: "Ad signaling",
		liveDeliveryHeaders: "Delivery headers",
		addDrm: "Add encryption",
		aesEncryption: "AES encryption",
		muxingDetails: "Output details",
		renditionOutputs: "Outputs by rendition",
		adBoundaryEnabled: "Use scene boundaries for ad breaks",
		adBoundaryCueTags: "Insert cue tags",
		importLoadedForEditing:
			"Plan loaded into the wizard. Review it before creating a job, or save it as a template.",
		importPendingCreation:
			"A previous channel creation is waiting for confirmation. Use the original JSON to retry it.",
		importReceiptChecking:
			"Checking previous channel creation requests in this tab…",
		importReceiptUnavailable:
			"Previous creation requests could not be checked. Retry when your session and browser storage are available.",
		importCannotEditWithoutLoss:
			"The wizard cannot preserve every setting in this plan. The original JSON remains active; use Edit JSON to change it.",
		importAffectedFields: "Affected fields",
		importEditJson: "Edit JSON",
		muxedAudioCarrying: "Carrying {key} inside these segments.",
		muxedAudioCarryingFile: "Carrying {key} inside this file.",
		qcDisabledCarriedBlock:
			"This plan carries a QC/VMAF block, but QC/VMAF is turned off for this deployment — starting it will be refused. Remove the block to continue, or enable QC/VMAF in Settings.",
		qcDisabledRemoveBlock: "Remove the QC block",
		// QC gate editor .
		qcGateHint:
			"Threshold rules over the VMAF/PSNR measurement. PER_RENDITION holds every rung to the bar; OVERALL judges the ladder mean. MARK_ONLY records the verdict; BLOCK_MANIFESTS holds manifest generation until the gate passes (or an operator forces delivery).",
		qcGateHintMoreInformation: "QC gate — more information",
		qcGateAddRule: "Add gate rule",
		qcGateRemoveRule: "Remove gate rule",
		qcGateTargets: "Target renditions (none selected = all)",
		qcGateOnFail: "On fail",
		qcGatePsnrOffOption: "{metric} (enable PSNR first)",
		qcGateBlockNeedsPost:
			"Blocking requires every manifest to be generated after encoding — just-in-time manifests exist before the measurement can run.",
		// Delivery-spec drift banner .
		deliverySpecLoaded: "Delivery spec: {name}",
		deliveryCommitmentLabel: "Enforcement",
		deliveryActiveCommitment: "Enforcing {specId} ({mode})",
		deliveryCommitNone: "Banner only (no commitment)",
		deliveryCommitWarn: "Record deviations and proceed (WARN)",
		deliveryCommitRefuse: "Refuse submission on deviation (REFUSE)",
		deliveryDrift: "Deviates from {name}: {count} item(s)",
		deliveryDriftShow: "Show deviations",
		deliveryDriftHide: "Hide deviations",
		deliveryDriftDismiss: "Dismiss",
		deliveryDriftRequirement: "Requirement",
		deliveryDriftFound: "Found",
		deliveryDriftAbsent: "(absent)",
		importLiveMustBeObject: "A live channel plan must be a JSON object",
		importMustBeObject: "A plan must be a JSON object",
		importNotValidJson: "Not valid JSON: {detail}",
		importParseError: "parse error",
		reasonUsesUnrepresentedOptions:
			"uses options the wizard form can't represent yet",
		reasonCannotBeRebuilt: "can't be rebuilt from the wizard form",
		reasonNotAValidPlan: "is not a valid encoding plan",
		adaptationSetsCount: "Adaptation sets ({count})",
		aiSceneAnalysis: "AI Scene Analysis",
		audioNBitrate: "Audio {n} bitrate",
		audioNSampleRate: "Audio {n} sample rate",
		audioWord: "audio",
		bitmovinAccountFromPlan: "Bitmovin account from plan:",
		c9PairsIvSize:
			"The IV size follows the encryption mode automatically: {pairing}",
		completeValidPlanToDiff:
			"Complete a valid plan to diff it against “{name}”.",
		concatenationKey: "Concatenation ({key})",
		concatenationStreamsCount: "Concatenation streams ({count})",
		couldNotLoadPreset: "Could not load preset",
		couldNotLoadPresetNamed: "Could not load preset “{name}”.",
		deinterlaceFiltersCount: "Filter definitions ({count})",
		// Multi-output delivery  — provenance lives HERE, not in
		// the rendered copy: an operator cannot resolve a registry number.
		deliveryMirrorsHint:
			"Every rendition and manifest is ALSO written to each mirror, at the same paths and ACL — one encode, several storages.",
		derivedPathHint:
			'Relative to the base output path — empty = derived "{path}". Per-title outputs need {uuidToken}/{bitrateToken} placeholders.',
		destinationBasePathHint:
			"Relative to the base output path — empty = that path itself, with no subfolder.",
		enableCodecPerTitle: "Enable {codec} per-title configuration",
		encryptionDrmCount: "Encryption / DRM ({count})",
		extraContainerOf: "extra container of {key}",
		fieldsDifferOne: "{count} field differs from “{name}” (preset → current).",
		fieldsDifferOther:
			"{count} fields differ from “{name}” (preset → current).",
		identicalToNamed: "Identical to “{name}”.",
		importedPlan: "Imported plan",
		inputFileN: "Input file {n}",
		inputFilesCount: "Input files ({count})",
		issueCountOne: "{count} issue",
		issueCountOther: "{count} issues",
		kantarAudioWatermarking: "Kantar audio watermarking",
		keyColon: "key:",
		keyframesAdCuesCount: "Keyframes — ad cues ({count})",
		labelsAndInfrastructure: "Labels & infrastructure",
		clearCloudConnect: "Clear Cloud Connect",
		addManifest: "Add manifest",
		loadedPreset: "Loaded preset",
		loadedPresetTail:
			" into the wizard. The sample credentials were cleared — pick your own in the Sources and Output steps, then review each step before starting.",
		loadingNamed: "Loading “{name}”…",
		loadingPreset: "Loading preset",
		locationLabelForSection: "{label} for {section}[{index}]",
		mediaKey: "Media {key}",
		missingInputParen: "(missing input)",
		missingParen: "(missing)",
		multiEncodingPartitionCount: "Multi-encoding partition ({count})",
		noExtraOptionsFor: "No extra options for {label}.",
		notDeclaredParen: "(not declared)",
		onSuffix: " (on)",
		operationsCount: "{count} operations",
		placeholderTokensHint:
			"These tokens stand in for real object paths — fill in yours. Run-time placeholders like {height}/{bitrate}/{uuid} stay in the plan and are not listed.",
		placeholdersMustBeReplaced:
			"{count} placeholder value(s) must be replaced before starting",
		presetDoesNotExist: " — it does not exist.",
		presetFallbackReason:
			"This preset {reason}, which the step-by-step wizard form doesn't cover yet — it's loaded as an editable plan you can resolve below and submit directly.",
		qualityControl: "Quality control",
		removeAdaptationSetN: "Remove adaptation set {n}",
		removeAudioN: "Remove audio {n}",
		removeConcatenationStreamN: "Remove concatenation stream {n}",
		removeEncodingN: "Remove encoding {n}",
		removeFilterAttachmentN: "Remove filter attachment {n}",
		removeFilterN: "Remove filter {n}",
		removeInputFileN: "Remove input file {n}",
		removeKeyframeN: "Remove keyframe {n}",
		removeManifestN: "Remove manifest {n}",
		removeSourceN: "Remove source {n}",
		sourceUsedBeforeRemoval:
			"Choose another source before removing this stream.",
		removeStreamKey: "Remove stream {key}",
		removeSubtitleN: "Remove subtitle {n}",
		removeTrimmingStreamN: "Remove input clip {n}",
		removeVideoN: "Remove video {n}",
		replacementCredentialFor: "Replacement credential for {id}",
		replacementFor: "Replacement for {token}",
		samplePlaceholderPaths: "{count} sample placeholder path(s)",
		schemaColon: "Schema:",
		setKeyConflictingTypes:
			'set key "{key}" has conflicting types across manifests — rename one; the validator will block type mismatches',
		setSuffix: " (set)",
		sourceN: "Source {n}",
		streamsCount: "Streams ({count})",
		chooseStreamTypeToAdd: "Choose a stream type to add",
		addEmbeddedCaptionSource: "Add embedded captions",
		sourceTypeIngest: "Input track",
		sourceTypeWebvtt: "WebVTT subtitles",
		sourceTypeTtml: "TTML / IMSC subtitles",
		sourceTypeAtmos: "Dolby Atmos",
		sourceTypeVision: "Dolby Vision",
		sourceTypeVisionMetadata: "Dolby Vision metadata",
		sourceTypeHdr10Plus: "HDR10+ video",
		subtitleWord: "subtitle",
		toResolveCount: "{count} to resolve",
		tokenPathsLabel: "Paths using {token}",
		tokenUsedAt: "{token} — used at {paths}",
		trimSourceKey: "Clip · {source} ({key})",
		trimmingStreamsCount: "Input clips ({count})",
		videoNBitrate: "Video {n} bitrate",
		videoNHeight: "Video {n} height",
		videoWord: "video",
		vmafV1DockerWorker: "{model} (VMAF v1 — bundled model)",
	},
	experiments: {
		alsoMeasureVmafV1: "Also measure VMAF v1.0.16",
		sdkSettings: "NVENC settings",
		sdkFilter: "Filter settings",
		sdkField: "Setting",
		sdkSelectField: "Select a setting",
		sdkSession: "Session",
		sdkPicture: "Picture",
		sdkFrame: "Frame index (zero-based)",
		sdkValue: "Value",
		sdkSelectValue: "Select a value",
		sdkApply: "Apply setting",
		sdkCatalogUnavailable: "Could not load NVENC settings.",
		scoringProfile: "Quality scoring profile",
		reference: "Selection source and window",
		bitrateCeiling: "Bitrate ceiling (bps)",
		timeCeiling: "Time ceiling (ms)",
		selectBest: "Select best quality",
		selectedTrial: "Selected trial {id}",
		encodeTime: "Encode time (ms)",
		selectionStatus: {
			no_feasible_candidate: "No measured trial satisfies the constraints.",
			insufficient_evidence: "More measurement evidence is needed.",
		},
		title: "Encoding experiments",
		workerUnavailable: "NVENC is unavailable",
		campaigns: "Campaigns",
		selectCampaign: "Select a campaign",
		campaignName: "Campaign name",
		createCampaign: "Create campaign",
		moreCampaigns: "More campaigns",
		source: "Registered source",
		selectSource: "Select a source",
		trialJson: "Trial configuration (JSON)",
		queueTrial: "Queue trial",
		invalidJson: "Enter valid trial JSON.",
		sealed: "Sealed",
		pause: "Pause",
		resume: "Resume",
		seal: "Seal",
		cancel: "Cancel campaign",
		confirmCancel: "Confirm cancellation",
		codec: "Codec",
		status: "Status",
		measuredRate: "Measured video bitrate",
		moreTrials: "More trials",
		emptyTrials: "No trials queued.",
		emptyCampaigns: "No campaigns yet.",
		states: {
			PENDING: "Queued",
			RUNNING: "Running",
			SUCCEEDED: "Succeeded",
			FAILED: "Failed",
			CANCELED: "Canceled",
			REJECTED: "Rejected",
			PAUSED: "Paused",
		},
	},
	tokens: {
		scope: "Access scope",
		scopeGeneral: "General API · OPERATOR",
		scopeExperimentsRead: "Encoding experiments · Read",
		scopeExperimentsRun: "Encoding experiments · Run",
		active: "Active",
		dismissSecret: "I stored it — dismiss",
		expired: "Expired",
		expiresDays: "Expires in (days, optional)",
		expiresDaysHint: "Empty = never expires.",
		intro:
			"Bearer tokens authenticate scripts and CI against /api/* for the current organization. Tokens issued here have at most OPERATOR permissions, further limited by the issuer's current membership and role. The secret is stored only as a hash and shown exactly once. Tokens cannot mint tokens.",
		lastUsed: "last used",
		listHeading: "Tokens",
		mint: "Mint token",
		mintFailed: "Could not mint the token.",
		mintHeading: "Mint a token",
		mintedHint:
			"Stored as a hash only — this value cannot be shown again. Send it as: Authorization: Bearer <secret>",
		mintedOnce: 'Token "{name}" minted — copy the secret NOW:',
		name: "Name",
		never: "never",
		noneYet: "No tokens yet.",
		revoke: "Revoke",
		revokeFailed: "Revoking failed — the token is STILL ACTIVE. Retry.",
		revokeLatencyHint:
			"Once revocation is saved, subsequent token checks reject it. Requests already authorized may still complete.",
		confirmRevoke: "Revoke permanently?",
		created: "created",
		expires: "expires",
		listFailed: "Could not load the token list.",
		revoked: "Revoked",
		title: "API tokens",
	},
	users: {
		title: "Users",
		intro:
			"Per-user accounts with roles. VIEWER reads; OPERATOR runs jobs and channels; ADMIN also manages credentials, settings, and users. A created user gets a temporary password shown once — they must change it at first sign-in.",
		createHeading: "Create a user",
		email: "Email",
		emailHint: "The email address used to log in to this account.",
		displayName: "Display name",
		role: "Role",
		create: "Create user",
		createFailed: "Could not create the user.",
		createdOnce: 'User "{email}" created — copy the temporary password NOW:',
		createdHint:
			"Shown once. They sign in with it and must set their own password immediately. It expires in 72 hours.",
		dismissTempPassword: "I sent it — dismiss",
		listHeading: "Users",
		listFailed: "Could not load the user list.",
		noneYet: "No users yet.",
		active: "Active",
		inactive: "Inactive",
		lastLogin: "last sign-in",
		never: "never",
		mustChange: "must change password",
		deactivate: "Deactivate",
		reactivate: "Reactivate",
		resetPassword: "Reset password",
		resetConfirm: "Issue a new temporary password?",
		changeOwnPassword: "Change my password",
		changeRole: "Change role",
		actionFailed: "The change did not apply. Retry.",
		you: "you",
	},
	wizardDraft: {
		retainedSettings: "Your older draft settings are still available.",
		legacyWatermarks:
			"This older draft saved ordinary video watermarks only. Review any other filter edits before starting the encode.",
		legacyRenditions:
			"This older draft did not record all filter or rendition settings. Restore its name and labels on the original configuration. Download the saved settings to recover other edits.",
		restoreMetadata: "Restore name and labels",
		downloadSettings: "Download saved settings",
		available: "Saved draft available",
		restore: "Restore",
		discard: "Discard",
		help: "Saved for 7 days on this browser. VOD drafts keep filter settings, including image object paths and channel gains. Secrets, URLs, DRM, text-overlay contents and imported JSON are omitted.",
	},
	templates: {
		protectedInputHint:
			"The original source path is private. Enter a replacement to reuse these settings.",
		useReplacementInputs: "Use replacement paths",
		savedDeliveryHeading: "Saved delivery presets",
		emptyDelivery:
			"No saved delivery presets yet. Import a delivery specification below to save one.",
		savedView: "Saved",
		deliveryView: "Delivery presets",
		samplesView: "Samples",
		retry: "Retry",
		loadVodFailed: "Could not load VOD templates.",
		loadLiveFailed: "Could not load live templates.",
		loadDeliveryFailed: "Could not load saved delivery presets.",
		deleteFailed: "Could not delete this template. Try again.",
		deliveryDeleteFailed: "Could not delete this preset. Try again.",
		deliveryDeleteBlockedByRules:
			"Watch rules reference this preset. Remove those references before deleting it.",
		heading: "Templates",
		intro:
			"A template is a hardened workflow saved for reuse: launching one asks only for the source files, the output prefix, and a name — everything else is the template's. Save one from the VOD wizard's preset panel.",
		loading: "Loading…",
		empty: "No templates yet.",
		emptyHint:
			"Build a job in the VOD wizard and save it as a preset — it appears here as a launchable template.",
		revision: "rev {n}",
		usesAndUpdated: "{uses} uses · updated {date}",
		launch: "Launch",
		createVodJob: "Create VOD job",
		createLiveChannel: "Create live channel",
		edit: "Edit",
		delete: "Delete",
		confirmDelete: "Really delete?",
		deleteBlockedByRules:
			"Watch rules reference this template — delete or repoint them first.",
		launchTitle: "Launch \u201C{name}\u201D",
		notAPlan: "This template's body is not a valid encoding plan.",
		sources: "Sources",
		hdrPairRequired:
			"Select both the replacement HDR10+ picture and its matching JSON metadata.",
		sourceOriginal: "Template's own path — leave as-is to re-run it.",
		sourceMoved: "Overridden for this launch.",
		browse: "Browse",
		noSources: "This plan has no file sources (nothing to substitute).",
		outputPrefix: "Output prefix",
		outputPrefixPreview: "Rendered: {preview}",
		jobName: "Job name",
		create: "Create job",
		creating: "Creating…",
		editInWizard: "Edit details in the wizard instead",
		updateTemplate: "Update template",
		updating: "Updating…",
		editingBanner:
			"Editing template \u201C{name}\u201D — updating changes future launches; already-launched jobs keep their copies.",
		launchLiveTitle: "Launch channel from \u201C{name}\u201D",
		notALivePlan: "This template's body is not a valid live channel plan.",
		channelName: "Channel name",
		createChannel: "Create channel",
		filterAll: "All",
		filterJobs: "Job templates",
		filterChannels: "Channel templates",
		kindJob: "Job",
		kindChannel: "Channel",
		saveAsTemplate: "Save as template",
		templateName: "Template name",
		templateSaved: "Saved as template \u201C{name}\u201D.",
		saveTemplateFailed: "Save failed: {error}",
		livePrefixEmpty:
			"The output prefix rendered EMPTY — a launch writing at the template's own paths would overwrite the previous channel's output. Give it a non-empty prefix.",
		editConflict:
			"This template was modified since you loaded it — reload the page and re-apply your edit.",
	},
	ui: {
		aChannelWithoutAManifestHasNo:
			"A channel without a manifest has no playback surface — enable HLS and/or DASH.",
		aMovieFileNeedsItsVideoStream:
			"A movie file needs its video stream at position 0 and must match the live stream exactly (codec, resolution, framerate) plus the same audio layout. Images (PNG, JPEG, GIF, BMP, TIFF, WebP and more) have no intrinsic length, so durationInSeconds is REQUIRED when scheduling an image; for movies it is optional and truncates a longer file or loops a shorter one.",
		aTimeBasedRescheduleCloudConnectAccounts:
			" a time-based reschedule. Cloud Connect accounts are managed under Settings → Infrastructure.",
		accountDefaultRtmpInputResolvedByListing:
			"Account-default RTMP input — resolved by listing (the API has no create)",
		acquisitionPointIdentity: "Acquisition point identity",
		adAvailOffsetMs: "Ad avail offset (ms)",
		adBreakLengthSignalledToDownstreamSystems:
			"Ad-break length signalled to downstream systems",
		adInsertion: "Ad insertion",
		adMarkersSource: "Ad markers source",
		addAudio: "Add audio",
		addBackup: "Add backup",
		addIngestPoint: "Add ingest point",
		addStaticPoint: "Add static point",
		addVideo: "Add video",
		adinsertionsettingsEnableesammediapointinser:
			"adInsertionSettings.enableEsamMediaPointInsertion",
		all: "All",
		allLegs: "(all legs)",
		audioGroupId: "Audio group id",
		audioLanguage: "Audio language",
		audioMuxingPin: "Audio muxing pin",
		audioRenditionsAacDdDd: "Audio renditions (AAC / DD+ / DD)",
		autoRestart: "Auto-restart",
		autoShutdown: "Automatic stop",
		automaticallyRestartWhenTheEncodingHitsAn:
			"Automatically restart when the encoding hits an error. On for unattended self-healing channels; off if you want a failure to stop and surface for inspection.",
		availabilityStartTime: "Availability start time",
		back: "Back",
		backupSrtInputsFailover: "Backup SRT inputs (failover)",
		basics: "Basics",
		bitmovinAccount: "Bitmovin account",
		bitmovinAposS: "Bitmovin’s",
		bitmovinDialsYourSourceHost: "Bitmovin dials your source host",
		bitmovinListensYourEncoderCallsTheEncoder:
			"Bitmovin listens — your encoder calls the encoder IP",
		bitmovinOvp: "bitovp",
		bitmovinPullsAnHlsSourceUrl: "Bitmovin pulls an HLS source URL",
		bitrateBps: "Bitrate (bps)",
		blocked: "blocked",
		browse: "Browse…",
		browseABucketAndChooseTheSource:
			"Browse a bucket and choose the source file.",
		browseStorageFillsCredentialBucketKeyThe:
			"Browse storage fills credential/bucket/key — the file is spooled locally at run time",
		bucket: "Bucket",
		bucketNameManual: "Bucket name (manual)",
		byDefaultAMarkerAppearsInThe:
			"By default a marker appears in the playlist before the break starts. AWS MediaTailor expects the marker only once the break begins — turn this on when MediaTailor (or a similar ad server) mis-times breaks.",
		bytesReadTimeoutS: "Bytes read timeout (s)",
		bytesWrittenTimeoutS: "Bytes written timeout (s)",
		c19WhenAnHlsManifestSetsA:
			"When an HLS manifest sets a program-date-time SOURCE, it must MATCH this mode — mismatching an HLS PDT source FAILS the encoding (set only one, or align both). Empty = not sent.",
		cacheControl: "Cache-Control",
		campaignAUhd: "campaign-a, uhd",
		cancel: "Cancel",
		cancelTheJobBeforeDeleting: "Cancel the job before deleting",
		carrierIsFmp4OnlyTsHasNo:
			"carrier is fMP4-only (TS has no emsg box), and DASH requires fMP4. Insert cues from the channel page once the channel is running.",
		cbcIv16Bytes: "CBC → IV_16_BYTES",
		channelLayout: "Channel layout",
		channelName: "Channel name",
		clockSynchronizationMode: "Clock synchronization mode",
		close: "Close",
		cloudRegion: "Cloud region",
		codec: "Codec",
		commaSeparatedEncodingLabelsTagsThatGroup:
			"Comma separated — Encoding.labels tags that group results in Bitmovin statistics; empty = none",
		completeTheRequiredFields: "— complete the required fields —",
		configuredInSettingsBitmovinAccounts:
			"Configured in Settings → Bitmovin accounts",
		confirm: "Confirm",
		container: "Container",
		copyPlanJson: "Copy plan JSON",
		create: "Create",
		createChannelImportedPlan: "Create channel (imported plan)",
		createFailed: "Create failed",
		createLiveChannel: "Create live channel",
		creating: "Creating…",
		credential: "Credential",
		ctrIv8Bytes: "CTR → IV_8_BYTES",
		curlUnavailable: "cURL unavailable",
		curlNoEndpoint: "No single Bitmovin endpoint maps to {kind}",
		curlVaultFieldsOmitted:
			"Encryption keys and key-server credentials are omitted from saved logs, so this request cannot be copied as cURL.",
		curlRoleFieldsOmitted:
			"The saved request omits credential fields needed to run this command.",
		curlUnresolvedPathParams:
			"Could not resolve all URL path parameters for {kind}",
		curlNoStepEntry: "The step entry is unavailable",
		dagaaaaaaaaapWdwaa: "/DAgAAAAAAAAAP/wDwAA…",
		dashDvrBudgetC8: "DASH DVR budget",
		dashManifest: "DASH manifest",
		dashManifestIntervalS: "DASH manifest interval (s)",
		dashManifestsUpdateTimeoutS: "DASH manifests update timeout (s)",
		dashPlayback: "DASH playback",
		dashTemplateManifest: "DASH template manifest",
		dashTimelineManifest: "DASH timeline manifest",
		decryptionType: "Decryption type",
		default: "(default)",
		defaultExtXDaterange: "(default EXT_X_DATERANGE)",
		defaultSinglePeriod: "(default SINGLE_PERIOD)",
		defaultXmlBin: "(default XML_BIN)",
		defaultsSinglePeriodXmlBin: "(defaults SINGLE_PERIOD / XML_BIN)",
		delayThresholdS: "Delay threshold (s)",
		delete: "Delete",
		deleteThisJob: "Delete this job?",
		deleteThisVmafReport: "Delete this VMAF report?",
		deleting: "Deleting…",
		disablePreAnnouncing:
			"Emit tags only at ad break start (no pre-announcing)",
		disablePreAnnouncingMoreInformation: "About pre-announcing",
		discardImport: "Discard import",
		dolbyDigital: "Dolby Digital+",
		dolbyDigital2: "Dolby Digital",
		dynamicRtmpEncoderIpApplication:
			"Dynamic (rtmp://<encoder-ip>/<application>)",
		eachInputFileIsOneObjectThe:
			"Each input file is one object the job reads — its own credential, bucket and object path. The first is the primary video source (required); add more for a separate audio master, Dolby sidecars, or subtitles. A Stream below references a file; its path is the file's, never re-entered.",
		eachMediaSegmentImmutableOnceWritten:
			"Each media segment — immutable once written",
		embedsAnInaudibleKantarWatermarkInThe:
			"Embeds an inaudible Kantar watermark in the AUDIO renditions — a video-only plan watermarks nothing and is rejected by the plan validator. This is an ENCODING-level singleton: one configuration per encoding, and it is applied to every sibling encoding of a multi-encoding ladder. The Kantar service login and password are vault-only (managed in Settings → Credentials under “Kantar audio watermarking”) — the plan carries the credential reference, never the login itself.",
		emptyClStereo: "Empty = CL_STEREO",
		emptyNoDvrWindowLiveEdgeOnly: "Empty = no DVR window (live edge only)",
		emsg: "emsg",
		enableEsamMediaPointInsertion: "Enable ESAM media-point insertion",
		enableEsamMediaPointInsertionInThe:
			"Enable ESAM media point insertion in the live wizard's start options BEFORE starting the channel; it cannot be turned on for an already-running encoding. Match time is when the signal should be matched into the stream (leave blank to insert as soon as possible); each signal's offset shifts it relative to that match, as an ISO 8601 duration such as PT10S or -PT1.5S.",
		enableScte35AdMarkers: "Use SCTE-35 for ad markers",
		encoderVersion: "Encoder version",
		encodingPlacementAdvanced: "Encoding placement (advanced)",
		endpointTakesOnlyAnInfrastructureIdIt:
			"endpoint takes ONLY an infrastructure id — it moves this encoding onto a different Cloud Connect (BYOC) infrastructure. It is ",
		esamMediaPointInsertionMoreInformation:
			"ESAM media-point insertion — more information",
		esamPoisScte250: "ESAM / POIS (SCTE-250)",
		eventStreamSignalling: "Event stream signalling",
		everySourceBeyondTheImplicitVideoAudio:
			"Every source beyond the implicit video/audio pair: extra ingest tracks, WebVTT subtitle sidecars, and Dolby Atmos / Vision / metadata inputs — one list. Each stream reads a declared input file; renditions and subtitle tracks reference them by label under Placement & extras.",
		// Explain restart triggers and viewer impact before the API minimum.
		everyTimeoutHasAnApiMinimumOf:
			"When an input loss, a stalled output or an unresponsive encoder is detected, the encoder restarts automatically. The broadcast is interrupted while it restarts, which viewers see as a break in the stream. Every timeout has an API minimum of 30s — shorter values are rejected, not rounded up.",
		extXDaterange: "#EXT-X-DATERANGE",
		failedToListObjects: "Failed to list objects",
		failedToLoadCredentials: "Failed to load credentials.",
		failoverDelayThresholdS: "Failover delay threshold (s)",
		ffmpegLoopFeedersReStreamLoop1:
			"Loop feeders that push a storage MP4 into this channel's ingest on repeat. Sessions are one-shot: stop, then create a new one.",
		ffprobeReturnedNoRecognizableFormatOrStream:
			"ffprobe returned no recognizable format or stream data — the raw output is below.",
		ffprobeStreams: "ffprobe streams",
		firstConnectTimeoutMin: "First-connect timeout (min)",
		fixValidationErrorsToCompile:
			"Resolve the validation errors to generate the operation list.",
		fmp4InitMp4ImmutableForTheLife:
			"fMP4 init.mp4 — immutable for the life of the channel",
		framesWrittenTimeoutS: "Frames written timeout (s)",
		gateForInsertingEsamMediaPointsWhile:
			"Gate for inserting ESAM media points while the channel runs: the encoder keeps at least one SCTE-35 data stream so a POIS-driven media point can be applied. Without it the ESAM settings above only report signals.",
		generateCreatesOneAssignUsesAnAccount:
			"GENERATE creates one; ASSIGN uses an account StreamKey id",
		generatesDefaultVodManifestsOverThisChannel:
			"Generates default VOD manifests over this channel’s recording, written next to it in the output this channel already uses.",
		guardAudioRenditionsWithAudiostreamcountGt0:
			"Guard audio renditions with AUDIOSTREAMCOUNT > 0 (only output audio when the input has an audio stream)",
		guiFirstOnlineVideoPlatformExposingThe:
			"Encoding GUI with the goal of covering the full Bitmovin Encoding API",
		heightP: "Height (p)",
		hideImport: "Hide import",
		hint: "hint",
		hlsDvrBudgetC8: "HLS DVR budget",
		hlsManifest: "HLS manifest",
		hlsManifestIntervalIsDeliberatelyAbsentThe:
			"HLS manifest interval is deliberately absent — the Bitmovin API marks it unused (the master playlist re-uploads on every media-playlist change regardless).",
		hlsManifestsUpdateTimeoutS: "HLS manifests update timeout (s)",
		hlsMediaEntryWritesAnExtX:
			"HLS media entry — writes an EXT-X-MEDIA line for this rendition: group id ties the audio variants together, name is the player-facing label, uri the media playlist. Required per audio rendition when variants are multiplied per audio group (dolby presets); leave absent otherwise.",
		hlsMultiVariantPlaylist: "HLS multi-variant playlist",
		hlsPlayback: "HLS playback",
		hlsPull: "HLS pull",
		hlsVariantPlaylist: "HLS variant playlist",
		host: "Host",
		howMuchOfTheExistingDvrWindow:
			"How much of the existing DVR window survives the reset",
		howOftenTheTagRepeats: "How often the tag repeats",
		identifiesThisEncoderToThePoisScte:
			"Identifies this encoder to the POIS (SCTE-250 AcquisitionPointIdentity)",
		importPlanJson: "Import plan JSON…",
		importedPlanActiveTheFormIsBypassed:
			"Imported plan active — the form is bypassed and the JSON is submitted verbatim.",
		incomplete: "incomplete",
		// Automatic stop can end a broadcast before the planned end; billing continues until it completes.
		independentOfAutoRestartARestartDoes:
			"Stops the channel automatically when a condition is met: no input for a set time, the total run time reaching its limit, or no first connection within a set time. It can stop before the planned end of the program, and billing continues until the stop completes. Independent of auto-restart — a restart does NOT reset these timers.",
		infrastructureAdvanced: "Infrastructure (advanced)",
		infrastructureId: "Infrastructure id",
		infrastructureRegion: "Infrastructure region",
		ingestPointsExactlyOneModeTheSdk:
			"Ingest points (exactly one mode — mixing is not allowed)",
		initSegment: "Init segment",
		injectedIntoBitmovinAccountidTheOneException:
			"Injected into bitmovin.accountId — the one exception to verbatim submission",
		input: "Input",
		inputIdOrPasteOneFromAnother: "input id (or paste one from another org)",
		inputKind: "Input kind",
		inputName: "Input name",
		insertExtXProgramDateTimeTags: "Insert EXT-X-PROGRAM-DATE-TIME tags",
		intervalSeconds: "Interval (seconds)",
		intervalSegments: "Interval (segments)",
		job: "job",
		k128Aes128: "128 (AES-128)",
		k1Low: "1% low",
		k1LowMoreInformation: "1% low — more information",
		k256Aes256: "256 (AES-256)",
		k30sUnsetApiDefaultNeverSendsAn:
			"≥30s; unset = API default. “Never” sends an explicit null to disable re-uploads.",
		keyLength: "Key length",
		labels: "Labels",
		ladder: "Ladder",
		latencyMs: "Latency (ms)",
		leaveEveryBoxClearToSendThe:
			"Leave every box clear to send the default set. Add types only for a player/packager that needs them — extra tags are inert elsewhere.",
		lettersOnlyAZAZ3:
			"Letters only (a–z, A–Z), 3–20 characters — ^[a-zA-Z]{3,20}$",
		streamKeyManagedByStaticPoint:
			"Set by the static ingest point (GENERATE / ASSIGN); the start request's key is filled in automatically.",
		listenerBitmovinListensOrCallerBitmovinDials:
			"Listener (Bitmovin listens) or caller (Bitmovin dials your source)",
		listenerPort: "Listener port",
		listingUnavailableTypeBelow: "Listing unavailable — type below",
		noBucketsListedTypeBelow:
			"The listing succeeded but returned no buckets — the account may have none, or this key cannot see them. Type a bucket name below to open it directly.",
		liveChannelPlanJson: "Live channel plan JSON",
		liveEdgeOffsetS: "Live edge offset (s)",
		liveEncodingMode: "Live encoding mode",
		livePresets: "Live presets",
		loadInWizard: "Load in wizard",
		loadPlan: "Load plan",
		loadingYourPresets: "Loading your presets…",
		localTimeSentAsUtc: "Local time, sent as UTC",
		localTimeSentAsUtcBlankInserts:
			"Local time, sent as UTC — blank inserts as soon as possible",
		locationPresets: "Location presets:",
		loopOffsetConfidenceDrift: "loop offset · confidence · drift",
		manifestName: "Manifest name",
		manifests: "Manifests",
		maxAcceptedTransmissionLatencyBothPartiesMax:
			"Max accepted transmission latency — both parties' max wins",
		maximumOverallStreamDuration: "Maximum overall stream duration",
		meanVmafVsBitrate: "mean VMAF vs bitrate",
		meanVmafVsBitrateOneCurvePer: "mean VMAF vs bitrate · one curve per report",
		mediaSegment: "Media segment",
		millisecondsAddedToTheStreamtimePtsOf:
			"Milliseconds added to the StreamTime/PTS of outbound signals — negative pulls the signal earlier",
		min: "Min",
		minBitrateBps: "Min bitrate (bps)",
		minMoreInformation: "Min — more information",
		minimumUpdatePeriodMs: "Minimum update period (ms)",
		mode: "Mode",
		moreInformation: "More information",
		mostRecentOutputSegmentsToAlign10:
			"Most-recent output segments to align (10–600s)",
		moveFailed: "Move failed",
		movflagsFaststart: "-movflags +faststart",
		mpdWrittenForSegmenttemplateRepresentations:
			"MPD written for SegmentTemplate representations",
		mpdWrittenForSegmenttimelineRepresentations:
			"MPD written for SegmentTimeline representations",
		multipleIngestPointsWithAutomaticFailover:
			"Multiple ingest points with automatic failover",
		mustMatchTheVaultedPassphrase12816:
			"Must match the passphrase saved in the credential (AES-128: 16 characters; AES-256: 32 characters).",
		muxingInitFileIntervalS: "Muxing init-file interval (s)",
		myPresets: "My presets",
		namedBucketPrefixShortcutsOfferedAsOne:
			" — named bucket+prefix shortcuts offered as one-click choices in the VOD wizard’s “Browse storage…” pickers.",
		navigateToTheDestinationPrefixThenUse:
			"Navigate to the destination prefix, then use it as the output base.",
		neverReUploadNull: "Do not re-upload",
		newLiveChannel: "New Live Channel",
		next: "Next",
		noBackupsTheSingleSrtConnectionIs:
			"No backups — the single SRT connection is the only source.",
		noPassphrase: "No passphrase",
		noVideoRenditionsAudioOnlyChannelsAre:
			"No video renditions — audio-only channels are unusual; add at least one video rung for playback.",
		none: "None",
		none2: "(none)",
		not: "not",
		oncePerPlaylistWritesOneTagPer:
			"ONCE_PER_PLAYLIST writes one tag per playlist; the *_INTERVAL modes repeat it",
		onlyValidWhenNoCodecConfigSets:
			"Only valid when no codec config sets an encoding mode",
		open: "Open",
		operations: "Operations",
		optionalEmptyTheAccountDefaultResolveBy:
			"Leave blank if the account has one RTMP input. If it has multiple inputs, enter the ID of the input you want to use.",
		optionalStreamPathId: "Optional stream path/id",
		optionalZoneRegionTagSentWithEvery:
			"Optional zone/region tag sent with every signal",
		orTypeBucket: "or type bucket",
		outOfBandAdSignalingTheEncoder:
			"Out-of-band ad signaling: the encoder reports every detected SCTE-35 message to a POIS and applies the response. POIS basic auth rides a POIS_ENDPOINT vault credential referenced by id — manage it in Settings → Credentials; the username/password never enter the plan and resolve at start. Runtime media-point insertion additionally needs the ad-insertion gate below.",
		outputCredential: "Output credential",
		outputFolder: "Output folder",
		outputsScte35MarkersSoAnInserted:
			"Outputs SCTE-35 markers so an inserted cue is visible downstream. HLS works with both fMP4 and TS — the",
		overview: "Overview",
		p1MoreInformation: "p1 — more information",
		passphraseCredential: "Passphrase credential",
		pasteALivechannelplanEGALive:
			"Paste a LiveChannelPlan — submitted verbatim",
		path: "Path",
		pdtSource: "PDT source",
		perArtifact: "Per-artifact",
		perRenditionMediaPlaylistsRefreshedEverySegm:
			"Per-rendition media playlists — refreshed every segment on live",
		periodOption: "Period option",
		pickALivePresetTheValidatorWarns:
			"Pick a LIVE_* preset — the validator warns on VOD presets",
		pickAnInputObject: "Pick an input object",
		pickAnOutputPrefix: "Pick an output prefix",
		pickOneOfThisProviderSInfrastructures:
			"Pick one of this provider's infrastructures, or paste an id from another organisation.",
		pickOrTypeABucket: "Pick or type a bucket.",
		pinOneFamilyWhenRenditionsCarryFmp4:
			"Pin one family when renditions carry FMP4 + TS legs",
		pinThisEncodingOntoACloudConnect:
			"Pin this encoding onto a Cloud Connect (BYOC) infrastructure — Cloud Connect accounts are managed in Settings → Infrastructure. Both fields are required together; the region here is the one INSIDE the infrastructure, and the encoding’s own cloud region switches to EXTERNAL automatically (Bitmovin requires it for Cloud Connect).",
		pinThisEncodingOntoACloudConnect2:
			"Pin this encoding onto a Cloud Connect (BYOC) infrastructure — Cloud Connect accounts are managed in Settings → Infrastructure. Both fields are required together; the region here is the one INSIDE the infrastructure, and the channel’s own cloud region switches to EXTERNAL automatically (Bitmovin requires it for Cloud Connect).",
		pinnedEncoderVersion: "Pinned encoder version",
		pinnedVersion: "Pinned version…",
		pinnedVersionEG22660: "Pinned version, e.g. 2.266.0",
		placementMode: "Placement mode",
		planJson: "Plan JSON",
		planLevelFilterResourcesAttachThemPer:
			"Plan-level filter resources — attach them per rendition under Placement & extras.",
		playerFailedToLoad: "Player failed to load",
		playlistTagsAreWrittenAtTheManifest:
			"playlist tags are written at the manifest level. The in-segment",
		poisCredentialId: "POIS credential (optional)",
		poisEndpoint: "POIS endpoint",
		poisEndpointVaultCredentialUsernamePasswordI:
			"For authenticated access, choose the credential registered for this endpoint.",
		port: "Port",
		prefixBreadcrumb: "Prefix breadcrumb",
		preset: "Preset",
		programDateTimeSettings: "Program-date-time settings",
		psnrDb: "PSNR (dB)",
		psnrDb2: "PSNR dB",
		psnrMeanMoreInformation: "PSNR mean — more information",
		publicMaxAge0NoCache: "public, max-age=0, no-cache",
		rawRequest: "Request",
		rawResponse: "Response",
		rawSnapshots: "Raw request/response",
		rawSnapshotsLabel: "Step {step} — persisted snapshots (redacted)",
		reUploadSettings: "Re-upload settings",
		redundantRtmp: "Redundant RTMP",
		refs: "refs",
		relativeToTheChannelSOutputEmpty:
			"Relative to the channel's output; empty = the recording's own folder. Bitmovin requires a default manifest to sit ABOVE every muxing it lists, so only that folder or one of its parents is accepted.",
		remove: "Remove",
		representationType: "Representation type",
		reprioritizeFailed: "Reprioritize failed",
		requiredForImageContentTruncatesLoopsMovies:
			"Required for image content; truncates/loops movies",
		requiredForLiveFixedLaddersOnly: "Required for live — fixed ladders only",
		reschedule: "reschedule",
		reservedInSettingsInfrastructureConsumedWhen:
			"Reserved in Settings → Infrastructure; consumed when the encoding is CREATED — an already-USED IP puts the encoding in ERROR",
		resourceId: "resource id",
		resources: "Resources",
		responseUnavailableStepRanButNoResponse:
			"response unavailable (step ran but no response was recorded)",
		restartIfDashManifestsStopUpdatingFor:
			"Restart if DASH manifests stop updating for this long (min 30s). Set when DASH is a primary output.",
		restartIfHlsManifestsStopUpdatingFor:
			"Restart if HLS manifests stop updating for this long (min 30s). Set when HLS is your primary delivery and a frozen playlist is the failure you care about.",
		restartIfNoDataAtAllIs:
			"Restart if no data at all is written for this long (min 30s). A coarser stall guard that catches any output stoppage.",
		restartIfNoFramesAreEncodedFor:
			"Restart if no frames are encoded for this long (min 30s). Catches a decode/pipeline stall upstream of muxing.",
		restartIfNoSegmentsAreWrittenFor:
			"Restart if no segments are written for this long (min 30s). The most direct 'output stalled' watchdog for segmented output.",
		restartOnEncoderError: "Restart on encoder error",
		restartOnEncoderErrorMoreInformation:
			"Restart on encoder error — more information",
		review: "Review",
		reviewThePlanOnTheRightThe:
			"Review the plan preview — the operation list is exactly what will be provisioned, in order. The channel is created and provisioning starts immediately; stop and restart are actions on the channel afterwards.",
		rtmp: "RTMP",
		rtmpEncoderIpLive: "rtmp://<encoder-ip>/live",
		rtmpInputId: "RTMP input id",
		running: "running",
		s3AzureBlobSftpLiveSegmentsAnd:
			"Live segments and manifests are written to this destination",
		sameForAudioLegs: "Same for audio legs",
		samplePresets: "Sample presets",
		sampleRateHz: "Sample rate (Hz)",
		scheduleExpression: "Schedule expression",
		schemaDefaultVodWarns: "Default (VOD_HIGH_QUALITY)",
		sdkPassthroughEGAes128: "Passed to the Bitmovin API as-is, e.g. AES_128",
		searchPresets: "Search presets",
		searchTitleDescriptionFamily: "Search title, description, family…",
		secondsWithoutSignalBeforeSwitchingIngestPoi:
			"Seconds without signal before switching ingest points",
		secondsWithoutSignalBeforeSwitchingToA:
			"Seconds without signal before switching to a backup",
		segmentLengthS: "Segment length (s)",
		segmentsWrittenTimeoutS: "Segments written timeout (s)",
		segmenttemplateVsSegmenttimeline: "SegmentTemplate vs SegmentTimeline",
		selectABitmovinAccountInStep1: "Select a Bitmovin account in Basics.",
		selectAccount: "Select account…",
		selectBucket: "Select bucket…",
		selectCredential: "Select credential…",
		// Owner request 2026-08-19: register a credential without abandoning
		// a half-filled wizard. The copy says NEW TAB because the form's
		// state does not survive a route change.
		addCredentialNewTab: "Add a credential (opens a new tab)",
		sharedByEveryMuxingFeedsTheC8:
			"Shared by every muxing — feeds the DVR element budget",
		shiftAppliedToTheWindowStart: "Shift applied to the window start",
		showingTheFirst500InputsOnlyPaste:
			"Showing the first 500 inputs only — paste the id if yours is not listed.",
		shutDownAfterNoInputBytesFor:
			"Shut down after no input bytes for this long",
		shutDownIfNoEncoderEverConnects: "Shut down if no encoder ever connects",
		signalProcessingUrlTheEncoderPostsA:
			"Signal-processing URL — the encoder POSTs a SignalProcessingEvent whenever it detects a SCTE-35 message",
		signalingDeliveryAdvanced: "Signaling & delivery (advanced)",
		singlePeriodKeepsOneContinuousPeriodMulti:
			"SINGLE_PERIOD keeps one continuous period; MULTI_PERIOD splits a new period at every cue (needed by some ad servers, harder on players)",
		sourceHost: "Source host",
		sourcePort: "Source port",
		sourceUrl: "Source URL",
		srt: "SRT",
		srtIsCallerOnlyTheFeederDials:
			"SRT is caller-only: the feeder dials Bitmovin's listener",
		srtListenerPortsAreRestrictedTo2088:
			"SRT LISTENER ports are restricted to 2088–2091 (a Bitmovin constraint)",
		start: "Start",
		starting: "starting…",
		staticIpId: "Static IP id",
		staticRtmpsIngest: "Static ({url})",
		stitchOrderedSourceInputStreamsIntoOne:
			"Stitch ordered source input streams into one. Exactly one source must be marked main (the reference for scaling, aspect ratio, FPS and sample rate). A rendition reads the result by selecting it under Placement & extras.",
		stop: "Stop",
		stream: "Stream",
		streamKey: "Stream key",
		streamKeyConfig: "Stream key config",
		streamTimeoutMin: "Stream timeout (min)",
		streamkeyId: "StreamKey id",
		suggestedFromTheChannelEditable: "Suggested from the channel — editable",
		suggestedPresentationDelayMs: "Suggested presentation delay (ms)",
		systemClockTheEncoderClockEmbeddedTimestamps:
			"SYSTEM_CLOCK = the encoder clock; EMBEDDED = timestamps carried in the ingest",
		theBitmovinInputResourceHoldingTheFile:
			"The Bitmovin input resource holding the file — pick one, or paste an id",
		theChannelNameIsAppendedAutomaticallyOutputs:
			"A URL-safe folder name is generated from the channel name. This folder contains the manifests and the video/{heightToken}p and audio/{bitrateToken} subfolders.",
		theMasterM3u8UsuallyShortLivedRendition:
			"The master .m3u8 — usually short-lived (rendition list can change)",
		thisReportFinishedWithNoRenditionResults:
			"This report finished with no rendition results.",
		thisSessionOnlyMediaPointsAreNot:
			"(this session only — media points are not recorded in the step log; see the API audit log for history)",
		timeshiftDvrWindowS: "Timeshift / DVR window (s)",
		trimASourceInputStreamToA:
			"Clip a source input stream to a sub-range (the modern input-stream path, independent of the start request's `trimming` field). A rendition reads the clip by selecting it under Placement & extras.",
		ts: "TS",
		tsHlsOnlyAacOnly: "TS carries AAC-LC or HE-AAC audio in HLS.",
		tsHlsOnlyH264Only: "TS = HLS-only, H264-only",
		type: "Type",
		unsetApiDefaultsToTheSegmentDuration:
			"Unset = API defaults to the segment duration",
		unsetNotWrittenToTheMpd: "Unset = not written to the MPD",
		searchInputsByName: "Search inputs by name",
		search: "Search",
		prewarmedPoolIds: "Prewarmed pool ids (this plan)",
		perPlanPoolPinningHint:
			"Pin THIS encoding onto prewarmed pools — overrides nothing; account defaults still apply when empty",
		couldNotListInfrastructures: "Could not list infrastructures",
		infrastructureFamiliesSkipped:
			"Some families could not be listed ({families}) — paste the id if yours is there",
		noInfrastructuresInAccount:
			"No Cloud Connect infrastructures in this account",
		infrastructuresInAccount: "Infrastructures in this account",
		infrastructureIdCopyLabel: "infrastructure id",
		couldNotListStaticIps: "Could not list static IPs",
		noStaticIpsInAccount: "No static IPs reserved in this account",
		staticIpsTruncated:
			"Showing {shown} of {total} static IPs — paste the id if yours is not listed",
		staticIpsInAccount: "Static IPs in this account",
		staticIpIdCopyLabel: "static IP id",
		useCurrentPrefix: "Use current prefix",
		useTheUseAsInputActionOn: "Use the “Use as input” action on a file row.",
		usesTheAccountSDefaultRtmpInput:
			"Uses the account's default RTMP input, resolved by listing — if the account has none, or more than one, provisioning fails with a clear error instead of guessing.",
		usingAPastedIdNotInThe: "Using a pasted id — not in the list above.",
		validateAmpLoad: "Validate & load",
		validateSaveAmpCompare: "Validate, save & compare",
		vaultSrtPassphraseRefResolvedAtSpawn:
			"Vault SRT_PASSPHRASE ref — resolved at spawn, never persisted",
		vaultSrtPassphraseRefThePassphraseItself:
			"Vault SRT_PASSPHRASE ref — the passphrase itself never enters a plan",
		vaultZixiRefPasswordAndOrDecryption:
			"Vault ZIXI ref (password and/or decryption key) — required",
		videoMuxingPin: "Video muxing pin",
		videoRenditionsH264H265: "Video renditions (H264 / H265)",
		vmafLab: "VMAF Lab",
		vmafLab2: "← VMAF Lab",
		vodPresetsLivePresetVodWarning: "VOD presets (LIVE_PRESET_VOD warning)",
		waitForTheReportToFinishBefore:
			"Wait for the report to finish before deleting",
		whenBothAreSetMismatchedModesFail:
			"when both are set — mismatched modes FAIL the encoding.",
		whereScte35MarkersAreReadFrom: "Where SCTE-35 markers are read from",
		whereThePdtWallClockComesFrom:
			"Where the PDT wall-clock comes from and how often it is written. A source set here must MATCH the start request’s ad insertion",
		wizardSteps: "Wizard steps",
		xmlBinCarriesTheBinarySpliceInfo:
			"XML_BIN carries the binary splice info as Signal.Binary; XML writes the parsed SCTE-35 as XML elements",
		zixi: "Zixi",
		zixiBroadcasterPull: "Zixi broadcaster pull",
		zixiCredential: "Zixi credential",
		zixiFeederExampleCom: "zixi-feeder.example.com",
		zoneIdentity: "Zone identity",
	},
	origin: {
		// Name the output side being monitored.
		title: "Output monitoring",
		explainer:
			"Read directly from the media playlists at the output destination — a check independent of the encoder's self-report.",
		lastFetch: "read {at}",
		noneYet:
			"Output monitoring has not started yet — it begins within seconds of the channel running.",
		unavailable:
			"The output state cannot be confirmed. Check the output destination and its access permissions.",
		summaryUnavailable: "Origin observation unavailable",
		awaiting: "Awaiting first segment",
		playlistReadLimitReached:
			"Some HLS checks are incomplete (256 KiB read limit).",
		playlistReadLimitHelp:
			"The last origin check reached the read limit for at least one playlist. Its completeness and progress cannot be determined; incomplete content is not used to judge staleness or ENDLIST. Check manifest size and DVR settings. Push/Poll reports are separate evidence.",
		stale: "STALE",
		advancing: "advancing",
		edgeDelay: "edge delay {s}s",
	},
	startup: {
		reSaveForAccount:
			"no Bitmovin account — re-save this destination to pick the account probes run under",
		runsUnder: "runs under {account}",
		account: "Bitmovin account",
		pickAccount: "Pick an account…",
		title: "Startup times",
		explainer:
			"How long each region takes from start to RUNNING, measured on this installation's own channel starts. Queue time isolates Bitmovin's encoder allocation from our resource-creation calls.",
		window: "Window",
		windowDays: "Last {days} days",
		loadFailed: "Could not load startup profiles.",
		empty: "No samples yet — profiles appear after the first channel start.",
		region: "Region",
		source: "Source",
		failures: "Failures",
		censored: "Censored",
		max: "Max",
		sourceChannel: "Channel",
		sourceProbe: "Probe",
		smallNNote:
			"Rows without P50/P90 have too few samples for percentiles to be honest (fewer than 20) — max and counts are shown instead.",
		probeDestination: "Probe destination",
		probeDestinationExplainer:
			"Startup probes write ONLY to this explicitly designated area — never to any customer output. Saving verifies the credential can DELETE here (a sentinel-key check): probe cleanup is the app's only destructive storage operation and a list-only credential must fail now, not after ten probes.",
		abandonAfter: "abandon after {minutes} min",
		noDestinationYet: "No probe destination designated yet.",
		credential: "Credential",
		pickCredential: "Pick a credential…",
		bucket: "Bucket",
		prefix: "Prefix",
		prefixHint: "8+ chars — short prefixes are refused",
		abandonDeadline: "Abandon deadline (min)",
		verifyingDelete: "Verifying delete permission…",
		saveDestination: "Verify & save",
		designationFailed: "Could not save the probe destination.",
		deleteVerified: "Delete permission verified and saved.",
		runProbes: "Run startup probes",
		runProbesExplainer:
			"Each probe starts a REAL minimal live encoder in the region, measures time to RUNNING, stops it and deletes its output. Probes bill; they run serially, and results carry the probe's 1-rendition shape.",
		probeCount: "Probes",
		worstCaseLine:
			"Worst case: {count} probes × up to {perProbe} min each (abandon deadline + stop wait) ≈ {minutes} min total encoder time if every probe hangs to its deadline.",
		acknowledgeWorstCase: "I acknowledge the worst-case cost above.",
		launchProbes: "Launch probes",
		destinationFirst: "Designate a destination first.",
		launchFailed: "Could not enqueue the probe batch.",
		probesEnqueued:
			"Probe batch enqueued — results appear in the table above as samples land.",
		probeList: "Probes",
		noProbesYet: "No probes have run yet.",
		strandedProbe: "stop unconfirmed — open and retry stop (blocks data reset)",
		openProbe: "Open",
	},
	runs: {
		loadFailed: "Could not load the channel run history.",
		loading: "Loading run history…",
		empty: "No runs yet — this channel has never been started.",
		seq: "Run #{n}",
		window: "{from} → {to}",
		queueSeconds: "queue {s}s",
		heading: "Runs",
	},
	uiX: {
		matchCountOne: "{count} match",
		matchCountOther: "{count} matches",
		opPayloadLabel: "Step {step} — operation payload",
		opsListFailed: "Could not load the operation list.",
		opsListLabel: "{name} — compiled operations",
		scanningThePrefix: "Scanning the prefix…",
		downsampledExportFull:
			"downsampled for display · export for the full {frames}-frame series",
		perFrameVmaf: "Per-frame VMAF",
		addOrCheckCredentials: "Add or check them in Settings → Credentials.",
		cacheControlHint:
			"headers written on upload. Honoured on S3 / GCS / Azure outputs only — other providers ignore them (the plan validator warns). Empty = the provider default.",
		couldNotStartNewRun: "Could not start a new run",
		enterTheBucketName: "— enter the bucket name:",
		failedToLoadDnsMappings: "Failed to load DNS mappings",
		failedToLoadRegisteredContent: "Failed to load registered content",
		failedToLoadSchedule: "Failed to load the schedule",
		heartbeatHistoryHint:
			"Packet deltas over the last {minutes} minutes. Dots mark input status changes.",
		heartbeatHistoryRunHint:
			"Packet deltas for this run. Dots mark input status changes.",
		logTailAutoRefreshing: ", auto-refreshing",
		logTailShowing: "(last {count} scrubbed lines{suffix})",
		loopBoundariesShowing:
			"(showing last {shown} of {total} — wall clock vs source stream time; VMAF alignment input)",
		thisJobIsUnchanged: " This job is unchanged.",
		vmafOnlyManifestsNote:
			"VMAF only is on (Encoding options → Quality control): this encode produces just the per-video QC mirror files (MP4, or WebM for VP9), so HLS/DASH muxings and manifests are skipped. Turn VMAF only off to configure delivery manifests.",
		vmafOnlyPackagingNote:
			"VMAF only is on (Encoding options → Quality control): this encode emits just the per-video QC mirror files (MP4, or WebM for VP9), so delivery muxings, thumbnails and sprites are skipped. Turn VMAF only off to configure them.",
		pickTwoReportsTail: ", tick two or more reports, then choose “{label}”.",
		libvmafModelTooltip:
			"Use the same model for reports you compare. The standard viewing condition is recommended for most comparisons.",
		dashRepushTooltip:
			"How often to re-push the DASH manifest (min 30s, or 'never' = explicit null to disable). Set when an MPD must refresh on a fixed cadence behind a cache that won't otherwise revalidate.",
		encodingsHoldingAKey:
			"Encodings holding a key, and this app's live channels",
		initRepushTooltip:
			"How often to re-upload the fMP4 init segment (min 30s, or 'never'). Set to recover from an origin/CDN that may drop or corrupt the init file mid-stream.",
		inputIdNoun: "input id",
		inputsInThisAccount: "Inputs in this account",
		jobOutputPathHint:
			"The job name is appended automatically — outputs land under <folder>/<job name> (video/{heightToken}p, audio/{bitrateToken}).",
		noInputsInAccount:
			"No inputs in this Bitmovin account — create one (or run an encoding) first, or paste an id below.",
		objectPath: "Object path",
		outputFolderLabel: "Output folder",
		outputStep: "Output",
		restartOnFixedSchedule:
			"Restart on a fixed schedule (Unix crontab). For planned maintenance restarts of a 24/7 channel — not tied to any failure.",
		shutDownNeverConnects:
			"Shut down if the source never connects within this window after start. Reclaims a channel started early whose encoder never showed up.",
		shutDownNoInput:
			"Shut down if no input arrives for this long. Use this to limit idle runtime after the source disconnects.",
		shutDownTotalRuntime:
			"Shut down after this total runtime regardless of input. Use this to limit runtime for an event of known duration.",
		defaultEn: 'Default "en"',
		defaultEnglishSample: 'Default "english - sample"',
		defaultStreamIsm: 'Default "stream.ism"',
		defaultStreamIsmc: 'Default "stream.ismc"',
		defaultSubtitle: 'Default "SUBTITLE"',
		defaultSubtitlesEnM3u8: 'Default "subtitles_en.m3u8"',
		emptyAudio: 'Empty = "audio"',
		emptyEnLang: 'Empty = "en"',
		emptyHlsInput: 'Empty = "HLS Input"',
		emptyRedundantRtmpInput: 'Empty = "Redundant RTMP Input"',
		emptySrtInput: 'Empty = "SRT Input"',
		dvrBudgetTooltip:
			"Live DVR/timeshift manifests list every still-available segment; Bitmovin holds ~54,000 elements total. Each separate playlist or segmented DASH representation adds (timeshift ÷ segment length) segments. A longer window, shorter segments, or more segment lists raise the count. Keep the window under ~3h (10,800s) — larger manifests slow updates. This gauge never clamps your value; it only warns past ~80% of budget.",
		liveEdgeOffsetTooltip:
			"How far behind the newest segment players start. Recommended ~10–12s (about 2–3 segment durations — Bitmovin's reference samples use 10–12). Larger = more latency but more buffer headroom against ingest/CDN jitter; smaller = lower latency but higher rebuffer risk near the live edge.",
		hlsLiveEdgeOffsetTooltip:
			"Buffer in seconds before HLS manifest segment publication, not the player's playback start position. A smaller value reduces publication delay but leaves less headroom for input and delivery jitter.",
		hlsLiveEdgeOffsetDefaultHint:
			"Empty uses the service default (120 seconds), which may add publication delay. Enter seconds before starting to change it.",
		hlsTimeshiftDefaultHelp:
			"Empty uses the service default; it does not mean no DVR.",
		emptyStreamM3u8: 'Empty = "stream.m3u8"',
		emptyStreamMpd: 'Empty = "stream.mpd"',
		emptyZixiInput: 'Empty = "Zixi Input"',
		iso6391CommaSeparated: 'ISO 639-1, comma separated — "en" is implicit',
		unixCrontabExample: 'Unix crontab, e.g. "0 5 * * 1"',
		fixValidationForTemplateYaml:
			"— fix the validation errors above to export Template YAML (Plan JSON stays available) —",
		cancelSelected: "Cancel selected",
		cancelSelectedCount: "Cancel selected ({count})",
		driftDetectedFullOne:
			"Drift detected: the offset spans {count} frame across the window (per-segment offsets {offsets}). The encoder/clock skew shifted the alignment over the capture — scores near the window edges are less reliable.",
		driftDetectedFullOther:
			"Drift detected: the offset spans {count} frames across the window (per-segment offsets {offsets}). The encoder/clock skew shifted the alignment over the capture — scores near the window edges are less reliable.",
		esamRejectsTail: "— Bitmovin rejects the insertion otherwise.",
		ffprobeNoData:
			"ffprobe returned no recognizable format or stream data — the raw output is below.",
		ffprobeStreamsCaption: "ffprobe streams",
		inspectBoundedTailRest:
			", or just run the encoding — that reads the full input.",
		liveToVodTail:
			" recording, so a manifest generated while segments are still being written would be truncated. (status: {status})",
		noBrowsableCredential:
			"No browsable credential — add an AWS S3 credential in Settings.",
		asOfSweep: "as of {when}",
		credentialsUnavailable: "Credentials unavailable — see the error above.",
		deletePresetLabel: "Delete preset {label}",
		failedCount: "· {count} failed",
		feederSession: "Feeder session",
		feedersAttachRunningOnly:
			"Feeders attach to RUNNING or PROVISIONING channels only (status: {status}) — the create will be rejected.",
		ffprobeBoundedTitle:
			"{bucket}/{key} — ffprobe over a bounded read (a capped head, plus at most one capped retry slice). Overall bitrate is shown as — because a bounded read cannot establish it. Per-stream values and raw JSON remain ffprobe observations.",
		healthy: "healthy",
		sampleStale:
			"Sample is stale — the last sweep is older than the vouching window.",
		ingestStatusBadge: "ingest {status}",
		lastCueInsertedAt: "Last cue inserted at",
		lastMediaPointInsertedAt: "Last media point inserted at",
		logTail: "Log tail",
		loopBoundaries: "Loop boundaries",
		newJobQueued: "New job queued.",
		openJobId: "Open {id} →",
		pickTwoReportsHead:
			"Pick at least two finished VMAF or CAMBI reports to compare — open the",
		pidValue: "Process ID {pid}",
		priorityRangeHint:
			"{min}–{max} (default {dflt}). Higher priority runs first among your organisation's queued encodings, so it only has an effect while the run is still waiting for capacity.",
		readBytes: "read {bytes}",
		scanTruncated:
			"{matches} so far — the scan stopped after {scanned} objects, so there may be more. Keep scanning with “Load more”, or open a narrower folder.",
		scanWholePrefix:
			"{matches} — {scanned} objects scanned, whole prefix covered.",
		selectCredentialToBrowse: "Select a credential to start browsing.",
		startedStopped: "started {started} · stopped {stopped}",
		stepsFraction: "{done}/{total}",
		targetProtocolMasked: "Target ({protocol}; stream key masked)",
		thisPollLifetime: "since previous sample · lifetime {total}",
		timeshiftResetRunningOnly:
			"Timeshift can only be reset on a RUNNING channel (status: {status}).",
		unhealthy: "unhealthy",
		concurrentCount: "{count} concurrent",
		coresCountOne: "{count} core",
		coresCountOther: "{count} cores",
		driftSpreadTail: "; spread ≤ 1 frame).",
		noDriftHead: "No drift detected (per-segment offsets",
		bitrateAxis: "bitrate",
		bitrateAxisWithUnit: "bitrate (kbps)",
		captureRejected: "Capture rejected: {message}",
		capturedFramesLine:
			"{captured} captured frames · {source}-frame source @ {fps}",
		copyCoordinate: "Copy {label}",
		copyLabelledValue: "Copy {label}: {value}",
		copyUriFor: "Copy URI for {name}",
		copyValue: "Copy {value}",
		couldNotListInputs: "Could not list this account's inputs",
		deleteJobNamed: "Delete “{name}”?",
		deleteNJobsOne: "Delete {count} job?",
		deleteNJobsOther: "Delete {count} jobs?",
		deleteNReportsOne: "Delete {count} report?",
		deleteNReportsOther: "Delete {count} reports?",
		deletePresetNamed: "Delete preset {name}",
		downsampledSeries: "downsampled · {shown} of {total} series",
		driftDetectedOne:
			"Drift detected: the offset spans {count} frame across the window — VMAF is aligned per segment, not globally.",
		driftDetectedOther:
			"Drift detected: the offset spans {count} frames across the window — VMAF is aligned per segment, not globally.",
		encodingIdLine: "encoding {id}",
		fromEncodingJob: "from encoding job",
		heightAxis: "height",
		heightAxisWithUnit: "height (px)",
		hlsPlaybackFailed: "HLS playback failed ({type})",
		idNoun: "id",
		insertionRejected: "Insertion rejected: {message}",
		libvmafThreadsOne: "{count} libvmaf thread",
		libvmafThreadsOther: "{count} libvmaf threads",
		loadingList: "Loading {list}",
		loopsInWindowOne: "{count} loop in window",
		loopsInWindowOther: "{count} loops in window",
		noDriftDetected:
			"No drift detected (per-segment offsets {offsets}; spread ≤ 1 frame).",
		noPresetsMatch:
			"No presets match “{query}” — try a family name like “dolby” or “per-title”.",
		onlyRunningCanBeMoved: "Only a running job can be moved (status: {status})",
		onlyRunningCanBeReprioritized:
			"Only a running job can be reprioritized (status: {status})",
		opsCount: "{count} ops",
		pasteAnIdBelow: "{message} — paste an id below.",
		presetCountOne: "{count} preset",
		presetCountOther: "{count} presets",
		psnrForRendition: "{rendition} PSNR",
		removeSignalN: "Remove signal {n}",
		reportCountOne: "{count} report",
		reportCountOther: "{count} reports",
		renditionCountOne: "{count} rendition",
		renditionCountOther: "{count} renditions",
		renditionsOmittedOne:
			"{count} rendition without a {axis} omitted from the ladder.",
		renditionsOmittedLabel: "Omitted from the ladder",
		renditionsOmittedOther:
			"{count} renditions without a {axis} omitted from the ladder.",
		reportShortId: "Report {id}",
		requestResponseAt: "request / response ({when})",
		insertionAccepted: "Insertion accepted",
		insertionUnverified: "Outcome unverified",
		insertionProtocol: "Acceptance record (advanced)",
		insertionAcceptedHelp:
			"This records acceptance of the insertion request, not successful video or audio delivery. For the current run, check the provider reservations and the actual output. Once a reservation disappears from the provider, its outcome is not retained in this history.",
		resourceCreatedByStep: "{id} (created by {step})",
		runningOn: "Running on {parts}",
		savedCount: "{count} saved",
		scenariosCount: "{count} scenarios",
		scoredUnitsOne: "Scored {done}/{total} unit",
		scoredUnitsOther: "Scored {done}/{total} units",
		scte35BinaryMax: "SCTE-35 binary (base64, ≤{max})",
		selectJobNamed: "Select {name}",
		selectReport: "Select report {label}",
		selectReportUnavailable:
			"Select report {label} (unavailable — still {status})",
		selectedCount: "{count} selected",
		selectedJobsCount: "{count} selected jobs",
		selectedReportsCount: "{count} selected reports",
		seriesCount: "{count} series",
		seriesShown: "Series ({shown}/{total} shown)",
		skippedReportsOne: "Skipped {count} report that failed to load:",
		skippedReportsOther: "Skipped {count} reports that failed to load:",
		stepsProgress: "{done}/{total} steps",
		stoppedSiblingsOne:
			"Stopped {count} sibling encoding (still billing when this step failed)",
		auditErrorLabel: "Bitmovin call error",
		stoppedSiblingsLabel: "Stopped sibling encodings (ids)",
		stoppedSiblingsOther:
			"Stopped {count} sibling encodings (still billing when this step failed)",
		toggleSeries: "Toggle series {label}",
		upToNJobsPerBulk: "Up to {max} jobs per bulk request",
		upToNReportsCompared:
			"Up to {max} reports can be compared — deselect a few",
		upToNReportsPerBulk: "Up to {max} reports per bulk request",
		applicationName: "application name",
		audioRendition: "Audio rendition",
		backup: "Backup",
		bitmovinAccountFromPlan: "Bitmovin account from plan:",
		couldNotDuplicateInvalidPlan:
			"Couldn't duplicate channel {name} — its stored plan is no longer a valid live plan. Starting from a blank form.",
		couldNotDuplicateUnrepresentedOptions:
			"Couldn't duplicate channel {name} — its plan uses options the step-by-step form can't represent, so opening it here would build a different channel. Starting from a blank form.",
		couldNotLoadChannelToDuplicate:
			"Could not load channel {id} to duplicate. Check the link and retry.",
		countOfLabel: "{label} ({count})",
		dashSignalling: "DASH signalling",
		duplicatedFromNamed:
			"Duplicated from “{name}”. Edit any fields — fix the account, input, or stream key — then create a fresh channel.",
		dvrPerLegLabel: "Segments per rendition leg",
		dvrLegName: "leg {n}",
		dvrLegSegments: "{count} segments",
		dvrMathMixed:
			"Σ ceil({timeshift}s / segmentLength) over {renditions} segment lists = {total} of ~{budget} elements",
		dvrMathUniform:
			"ceil({timeshift}s / {segment}s) = {segments} segments × {renditions} segment lists = {total} of ~{budget} elements",
		dvrMathUniformOne:
			"ceil({timeshift}s / {segment}s) = {segments} segments × {renditions} segment list = {total} of ~{budget} elements",
		hlsPlaylistMarkers: "HLS playlist markers",
		ingestPoint: "Ingest point",
		intervalRequiredFor: "interval is required for {mode}",
		maxInBudgetTimeshift: "Max in-budget timeshift for this ladder:",
		modeField: "mode",
		moreInformationFor: "{label} — more information",
		nameField: "name",
		namedNField: "{item} {n} {field}",
		noDvrWindowHint:
			"DVR budget is not estimated. Empty timeshift uses the service default. Set a positive timeshift and valid segment configuration to estimate the manifest-element budget (~{budget} elements).",
		overBudgetBlocks:
			"Over the ~{budget}-element budget — validation blocks this plan. Shorten the timeshift, lengthen segments, or trim the ladder (values are never clamped for you).",
		overBudgetPct: "+{pct}% over budget",
		pctOfBudget: "{pct}% of budget",
		recommendedSecTail: "({sec}s) — Bitmovin recommends ≤ 3h.",
		removeNamedN: "Remove {item} {n}",
		staticPoint: "Static point",
		videoRendition: "Video rendition",
	},
	ingest: {
		copyPointCoordinate: "Copy {label} for {name} (point {n})",
		availableOnceRunning: "— available once the channel is RUNNING —",
		endpointPending: "Available when the encoder is ready",
		obsServerUrl: "OBS Server URL",
		serverUrl: "Server URL",
		backupListenerN: "Backup listener {n}",
		bitmovinCallsHost: "Bitmovin calls {host}:{port}",
		dynamicIngestPointHint:
			"Dynamic ingest point — failover switches automatically",
		encoderIp: "Encoder IP",
		fullRtmpTarget: "Full RTMP target",
		fullRtmpTargetHint:
			"URL + stream key combined (players/encoders that take one string)",
		hlsSourceHint: "Bitmovin pulls this HLS source",
		hlsSourceUrl: "HLS source URL",
		ingestPointNamed: "Ingest point {name}",
		rtmpPushUrl: "RTMP push URL",
		rtmpPushUrlHint:
			"Point the encoder here; the stream key below is the stream name",
		srtCallerHint: "Encoder runs in caller mode",
		srtCallerHintWithPassphrase:
			"Encoder runs in caller mode; the vaulted passphrase must match",
		srtCallerTarget: "SRT caller target (Bitmovin listens)",
		srtSourceBitmovinCalls: "SRT source (Bitmovin calls you)",
		srtSourceHint:
			"Run your encoder in listener mode at this address — Bitmovin dials it",
		startRequestStreamKeyHint:
			"Start-request stream key (not the SRT passphrase)",
		staticIngestPointHint:
			"Fixed-FQDN ingress; the stream key comes from the StreamKey resource",
		staticIngestPointNamed: "Static ingest point {name}",
		streamKey: "Stream key",
		zixiSource: "Zixi source",
		zixiSourceHint:
			"Bitmovin pulls from this Zixi broadcaster (credentials from the vault)",
	},
	presetGallery: {
		...liveEvaluationGallery,
		// Family labels + one title/description pair per SAMPLE_PRESETS name
		// (keys ARE the stable preset names — : core is UI-free, the
		// copy lives here; the gallery's totality test fails on a missing pair).
		family: {
			live: "Live encoding",
			"ai-scene-analysis": "AI Scene Analysis",
			"audio-only": "Audio-only",
			"dash-timeline": "DASH segment timeline",
			dolby: "Dolby Vision & Atmos",
			drm: "DRM",
			filters: "Filters",
			"fixed-bitrate": "Fixed bitrate",
			"forensic-watermark": "Forensic watermark",
			hdr10: "HDR10",
			keyframes: "Keyframes (ad cues)",
			pertitle: "Per-Title",
			webvtt: "WebVTT subtitles",
		},
		"cmaf-abr": {
			title: "Live Media Ingest · H.264 ABR (CMAF)",
			description:
				"Send 720p and 360p H.264 video with stereo AAC to a CMAF origin such as AWS Elemental MediaPackage v2.",
		},
		"ai-scene-analysis-batch-item": {
			title: "AI Scene Analysis — batch-runner item",
			description:
				"One parameterized instantiation of the AISA batch driver: per-title H264 + asset description, HLS+DASH.",
		},
		"ai-scene-analysis-passthrough": {
			title: "AI Scene Analysis — MP4 passthrough",
			description:
				"Minimal video-only H264 MP4 plus an AI Scene Analysis asset description with ja/ko outputs (encoder BETA).",
		},
		"ai-scene-analysis-passthrough-test": {
			title: "AI Scene Analysis passthrough (test-run variant)",
			description:
				"Structural clone of the AISA passthrough as executed by the test_ script (paths redacted).",
		},
		"ai-scene-analysis-pertitle": {
			title: "AI Scene Analysis — per-title H264",
			description:
				"H264 per-title ladder with automatic ad-placement cue tags and multi-language AISA output, HLS+DASH post-encoding.",
		},
		"ai-scene-analysis-pertitle-test": {
			title: "AI Scene Analysis per-title (test-run variant)",
			description:
				"Structural clone of the per-title AISA run as executed by the test_ script (paths redacted).",
		},
		"audio-only-aac-fmp4-hls-dash": {
			title: "Audio-only AAC → fMP4 HLS+DASH",
			description:
				"AAC-only ladder with no video track — audio-only adaptation sets and HLS_V6 audio variant streams.",
		},
		"cenc-cbc-drm-on-aws": {
			title: "CENC cbcs DRM (Widevine+PlayReady+FairPlay) on fMP4, DASH+HLS",
			description:
				"Five-rung H264 ladder; every fMP4 muxing encrypted with CENC CBC carrying Widevine PSSH, PlayReady LA-URL and FairPlay iv/uri (16-byte IV).",
		},
		"dash-template-and-timeline-on-aws": {
			title: "DASH SegmentTemplate vs SegmentTimeline, side by side",
			description:
				"One encoding, two DASH manifests — template.mpd (TEMPLATE) and timeline.mpd (TIMELINE) over the same fMP4 muxings.",
		},
		"deinterlace-filter": {
			title: "Deinterlace filter chain",
			description:
				"A DEINTERLACE filter (auto-enable META_DATA_AND_CONTENT_BASED) attached to the video stream before encoding.",
		},
		"dolby-atmos-progressive-mp4": {
			title: "Dolby Atmos → progressive MP4",
			description:
				"Audio-only Atmos DAMF master muxed into a single progressive MP4 download — no manifests.",
		},
		"dolby-audio-only-atmos-adm": {
			title: "Audio-only Dolby Atmos (ADM) → HLS+DASH",
			description:
				"ADM BWF Atmos master to a 448k DOLBY_ATMOS rendition with HLS_V8 audio-variant streams and DASH.",
		},
		"dolby-audio-only-atmos-damf": {
			title: "Audio-only Dolby Atmos (DAMF) → HLS+DASH",
			description:
				"DAMF Atmos master to a 448k DOLBY_ATMOS rendition with HLS_V8 audio-variant streams and DASH.",
		},
		"dolby-dv-3ladder-profile5-dash-ondemand": {
			title: "DV P5 three-ladder → DASH OnDemand",
			description:
				"Three sibling encodings merged into a single-MP4 SegmentBase DASH OnDemand manifest (DVH1 sample entries, no HLS).",
		},
		"dolby-dv-atmos-adm": {
			title: "Dolby Vision + Atmos ADM, fMP4 DASH+HLS",
			description:
				"DV mezzanine (embedded metadata) to a DOLBY_VISION H265 rendition plus ADM Atmos audio.",
		},
		"dolby-dv-atmos-adm-https": {
			title: "Dolby Vision + Atmos ADM over HTTPS input",
			description:
				"The DV+ADM flow fed from an auth-free HTTPS host input instead of S3.",
		},
		"dolby-dv-atmos-damf": {
			title: "Dolby Vision + Atmos DAMF, fMP4 DASH+HLS",
			description:
				"DV mezzanine (embedded metadata) to a DOLBY_VISION H265 rendition plus DAMF Atmos audio.",
		},
		"dolby-dv-atmos-damf-aac": {
			title: "Dolby Vision + Atmos DAMF + AAC fallback",
			description:
				"Adds an AAC ladder beside the Atmos group — multi-audio-group HLS with media entries per group.",
		},
		"dolby-dv-atmos-damf-https": {
			title: "Dolby Vision + Atmos DAMF over HTTPS input",
			description:
				"The DV+DAMF flow fed from an auth-free HTTPS host input instead of S3.",
		},
		"dolby-dv-ddp-multi-audio": {
			title: "Dolby Vision + DD+/DD/AAC multi-audio",
			description:
				"DV H265 ladder with Atmos-sourced DDPLUS, DD and AAC fallbacks across HLS audio groups and DASH sets.",
		},
		"dolby-dv-embedded-ddp": {
			title: "Dolby Vision (embedded metadata) + DD+",
			description:
				"DV with container-embedded metadata and a DDPLUS 5.1 track, fMP4 DASH+HLS.",
		},
		"dolby-dv-hdr10-sdr-2ladder-profile81": {
			title: "DV P8.1 + SDR two-ladder multi-encoding",
			description:
				"Two sibling encodings (Dolby Vision Profile 8.1 and SDR) merged into shared DASH adaptation sets and a variants-per-audio-group HLS master with Atmos+AAC.",
		},
		"dolby-dv-hdr10-sdr-2ladder-profile81-test": {
			title: "DV P8.1 + SDR two-ladder (test-run variant)",
			description:
				"Structural clone of the 2-ladder run as executed by the test_ script (paths redacted).",
		},
		"dolby-dv-hdr10-sdr-3ladder-profile5-dv-sdr-inputs": {
			title: "DV P5 / HDR10 / SDR three-ladder (DV + SDR inputs)",
			description:
				"Three sibling encodings fed by separate DV and SDR mezzanines, merged manifests post-encoding.",
		},
		"dolby-dv-hdr10-sdr-3ladder-profile5-dv-sdr-inputs-test": {
			title:
				"DV P5 / HDR10 / SDR three-ladder, DV+SDR inputs (test-run variant)",
			description:
				"Structural clone of the DV+SDR-inputs 3-ladder run as executed by the test_ script (paths redacted).",
		},
		"dolby-dv-hdr10-sdr-3ladder-profile5-single-input": {
			title: "DV P5 / HDR10 / SDR three-ladder (single input)",
			description:
				"Three sibling encodings derived from one DV mezzanine, merged into one DASH+HLS manifest pair post-encoding.",
		},
		"dolby-dv-hdr10-sdr-3ladder-profile5-single-input-test": {
			title:
				"DV P5 / HDR10 / SDR three-ladder, single input (test-run variant)",
			description:
				"Structural clone of the single-input 3-ladder run as executed by the test_ script (paths redacted).",
		},
		"dolby-dv-separated-metadata-adm": {
			title: "Dolby Vision separated metadata + Atmos ADM",
			description:
				"DV video plus a standalone VISION_METADATA XML sidecar read from a second S3 input — the multi-input scenario.",
		},
		"fixed-bitrate-dash-hls-streamcondition-on-aws": {
			title: "Fixed-bitrate DASH+HLS + audio guard (AWS S3)",
			description:
				"HLS and DASH manifests over the guarded H264+AAC fMP4 ladder.",
		},
		"fixed-bitrate-dash-hls-streamcondition-on-azure": {
			title: "Fixed-bitrate DASH+HLS + audio guard (Azure Blob)",
			description:
				"The dual-manifest guarded ladder on Azure Blob input/output.",
		},
		"fixed-bitrate-dash-hls-streamcondition-thumbnail-on-aws": {
			title: "Fixed-bitrate DASH+HLS + thumbnails (AWS S3)",
			description:
				"The guarded dual-manifest ladder plus a per-stream thumbnail extraction.",
		},
		"fixed-bitrate-dash-hls-streamcondition-thumbnail-on-azure": {
			title: "Fixed-bitrate DASH+HLS + thumbnails (Azure Blob)",
			description: "The thumbnail variant on Azure Blob input/output.",
		},
		"fixed-bitrate-hls-on-aws": {
			title: "Fixed-bitrate H264+AAC → HLS (AWS S3)",
			description:
				"The canonical starter: 2-rung H264 ladder + 2 AAC tracks, fMP4 segments, one just-in-time HLS manifest on S3.",
		},
		"fixed-bitrate-hls-on-azure": {
			title: "Fixed-bitrate H264+AAC → HLS (Azure Blob)",
			description:
				"The starter ladder with Azure Blob input and output instead of S3.",
		},
		"fixed-bitrate-hls-streamcondition-on-aws": {
			title: "Fixed-bitrate HLS + audio guard (AWS S3)",
			description:
				"Adds Condition(AUDIOSTREAMCOUNT > 0) on every audio rendition so inputs without an audio stream skip audio outputs.",
		},
		"fixed-bitrate-hls-streamcondition-on-azure": {
			title: "Fixed-bitrate HLS + audio guard (Azure Blob)",
			description:
				"The AUDIOSTREAMCOUNT-guard variant on Azure Blob input/output.",
		},
		"fixed-bitrate-hls-vtt-on-aws": {
			title: "WebVTT subtitles on fMP4 HLS (AWS S3)",
			description:
				"Sidecar .vtt file stream → WEBVTT rendition → chunked-text muxing + subtitles media entry in the HLS master.",
		},
		"fixed-bitrate-hls-vtt-on-azure": {
			title: "WebVTT subtitles on fMP4 HLS (Azure Blob)",
			description: "The WebVTT sidecar chain on Azure Blob input/output.",
		},
		"hdr10-pertitle": {
			title: "HDR10 per-title (H265 MAIN10 + PQ)",
			description:
				"MAIN10/PQ/BT.2020 with mastering metadata (master display, MaxCLL/MaxFALL) and per-title autoRepresentations, HLS_V8 + DASH.",
		},
		"keyframes-segment-aligned": {
			title: "Ad-cue keyframes — segment-aligned",
			description:
				"Encoding-level keyframes at ad-break times that land on the segment grid (clean cuts, unchanged segment count).",
		},
		"keyframes-segment-non-aligned": {
			title: "Ad-cue keyframes — non-aligned",
			description:
				"Ad-break keyframes off the segment grid, splitting segments mid-stream.",
		},
		"mp4-fixed-bitrate-hls-on-aws": {
			title: "MP4 byte-range HLS (AWS S3)",
			description:
				"One progressive MP4 per rendition enumerated via EXT-X-BYTERANGE — the non-segmented HLS path.",
		},
		"mp4-fixed-bitrate-hls-on-azure": {
			title: "MP4 byte-range HLS (Azure Blob)",
			description: "The byte-range HLS path on Azure Blob input/output.",
		},
		"mp4-fixed-bitrate-hls-vtt-on-aws": {
			title: "WebVTT subtitles on MP4 byte-range HLS (AWS S3)",
			description:
				"The WebVTT sidecar chain over the single-MP4 byte-range HLS variant.",
		},
		"mp4-fixed-bitrate-hls-vtt-on-azure": {
			title: "WebVTT subtitles on MP4 byte-range HLS (Azure Blob)",
			description: "The byte-range WebVTT variant on Azure Blob input/output.",
		},
		"nexguard-watermarking": {
			title: "NexGuard forensic watermarking (A/B outputs)",
			description:
				"FileMarker OTT watermarking per video stream producing A/B variant outputs; the license stays in the vault.",
		},
		"pertitle-h264-fmp4-ts-dash-hls-on-aws": {
			title: "Per-Title H264 — dual fMP4+TS legs, DASH+HLS",
			description:
				"Per-title templates with fixed-resolution pins; every rendition muxes to fMP4 (DASH) and TS (HLS) under {height}/{bitrate}/{uuid} placeholder paths.",
		},
		"pertitle-h264-fmp4-ts-drm-on-aws": {
			title: "Per-Title H264 + CENC and FairPlay dual legs",
			description:
				"CENC on the fMP4 leg (DASH) and FairPlay on the TS leg (HLS) over a per-title H264 ladder.",
		},
		"pertitle-h264-mp4-smooth-drm-on-aws": {
			title: "Per-Title H264 → Smooth Streaming + PlayReady",
			description:
				"SMOOTH-type MP4 muxings with PlayReady CENC and .ism/.ismc SmoothStreaming manifests.",
		},
		"pertitle-h264-openapi": {
			title: "Per-Title H264 — dual-output reference",
			description:
				"An H264 Per-Title ladder with two delivery outputs, based on the provider's standard reference configuration.",
		},
		"pertitle-h264-separate-av-inputs": {
			title: "Per-Title H264 — separate video/audio source files",
			description:
				"Video-only and audio-only files feed distinct video/audio ingest tracks from one S3 input — the separate-A/V multi-path scenario.",
		},
		"pertitle-h265-fmp4-dash-hls-on-aws": {
			title: "Per-Title H265 — fMP4 DASH+HLS, 3-pass encoding",
			description:
				"Seven-step H265 Per-Title ladder combining automatically sized and fixed-resolution renditions, with detailed x265 settings and 3-pass encoding.",
		},
		"pertitle-h265-fmp4-drm-on-aws": {
			title: "Per-Title H265 + CENC and FairPlay on fMP4",
			description:
				"Per-title H265 ladder with CENC (Widevine+PlayReady) plus standalone FairPlay legs on the same fMP4 muxings.",
		},
		"pertitle-vp9-webm-cenc-drm-on-aws": {
			title: "Per-Title VP9 WebM + Widevine CENC, DASH",
			description:
				"VP9 per-title WebM muxings encrypted with CENC (Widevine) beside fMP4 audio — DASH only.",
		},
		"pertitle-vp9-webm-fmp4-dash-on-aws": {
			title: "Per-Title VP9 — WebM video + fMP4 audio, DASH",
			description:
				"VP9 per-title WebM muxings beside AAC fMP4 audio in a DASH-only manifest.",
		},
	},
	/**
	 * (c): authored zod sentences, EN verbatim from the two schema
	 * files — the FORM-layer choke point (zod-issue-message.ts) maps the raw
	 * English sentence to its key by exact match, so the schemas stay
	 * untouched and API routes keep English (the standing policy). zerr.z*
	 * are the maps for zod's own common issue codes.
	 */
	rateCard: {
		label: "Live rate card (JSON)",
		hint: "Your contract's live encoding rates by output height — feeds the run cost estimate. Emptying this removes the card.",
		insertExample: "Insert example",
		exampleBanner: "Example values — replace with your contract's rates.",
	},
	estimate: {
		invalidDuration: "Enter a positive number of minutes to estimate.",
		title: "Run cost estimate",
		wizardExplainer:
			"Arithmetic over your rate card for a hypothetical duration — not billing truth.",
		minutesLabel: "Minutes",
		line: "≈ {total} {currency} ({perHour} {currency}/h, tier ≤{tier}p)",
		noRateCard:
			"No rate card configured — add one in Settings → Bitmovin to see estimates.",
		noVideoLadder: "No video renditions with a fixed height to price.",
		exceedsTiers:
			"The ladder ({ladder}p) is taller than every rate-card tier (max {max}p) — no estimate.",
		invalidMinutes: "Enter a positive number of minutes.",
		assumeEncodingOnly: "encoding minutes only (no egress/storage/feeder)",
		assumeNoIncrements: "no minimum billing increments",
		assumeNullHeights: "free-scaling renditions ignored for tier",
	},
	schedule: {
		upcomingCaption: "Reserved schedule actions, next 7 days",
		// The planned input feed time is separate from channel creation, which starts provisioning.
		// The three schedule times describe the input feed, program start and channel stop.
		enableAtCreation: "Set program times and automatic stop",
		// Always visible, enabled or not: the one sentence separating the
		// planned time from the start time.
		provisionsNote:
			"The channel begins starting up as soon as it is created (it does not wait for the planned input feed time).",
		// Also derived from PROVISIONS_AT_CREATE: "WITHOUT a slot the channel
		// provisions immediately" reads as "with one it does not", which is the
		// same false belief `streamUpHint` carried. Scheduling a slot changes
		// what RUNS, never when the channel comes up.
		disabledHint: `${PROVISIONS_AT_CREATE}. Scheduling does not delay provisioning. Without scheduled times, manual stop and configured shutdown limits still apply. These settings are also available later on the channel detail page.`,
		streamUpAt: "Planned input feed time",
		// Share PROVISIONS_AT_CREATE with rampHint to keep the lifecycle explanation consistent.
		streamUpHint: `${PROVISIONS_AT_CREATE}. These are the planned input feed, program and stop times, not when the channel starts. Have your feed arriving at the input endpoint by the planned input feed time. If enabled, the slate is scheduled to play from that time until the program starts.`,
		programStartAt: "Planned program start",
		programStartHint:
			"The planned program start. The slate, if enabled, is scheduled to play until this time.",
		programEndAt: "Planned channel stop",
		programEndHint:
			"Requests a channel stop at this time. A runtime limit is also set as a fallback if the scheduled stop cannot run.",
		enableSlate: "Insert a slate until the program starts",
		slateSource: "Slate clip",
		slateSourceHint:
			"Choose a clip from your storage. It is registered after the channel is running and scheduled to play until the planned program start.",
		slatePickPlaceholder: "Pick a clip via Browse",
		capPreview:
			"Runtime-limit estimate: {minutes} min. The actual limit is calculated when the channel is created; reaching it requests a stop.",
		errIncomplete: "All three slot times are needed.",
		errUpAfterStart:
			"The planned input feed time must not be after the planned program start.",
		errEndBeforeStart:
			"The planned channel stop must be after the program starts.",
		errNoSlateSource: "Pick a slate clip, or turn the slate off.",
		errZeroSlateWindow:
			"A slate needs the planned input feed time strictly before the planned program start — there is no window to cover.",
		// Describe the consequence of automatic shutdown before the planned end rather than its raw property name.
		errStreamTimeoutShorterThanSlot:
			"Automatic stop after {minutes} minutes of total run time is shorter than this {slot}-minute slot, so the channel stops before the planned end — every stop, slate and file-input action scheduled after it would run against a stopped channel. Raise the limit under Automatic stop, or shorten the slot.",
		autoShutdownConditionalNote:
			"Automatic shutdown {knobs} can still end the run early — an idle or never-connected input has no fixed time, so the slot is not checked against it.",
		timelineIncomplete: "The timeline draws once all three times are set.",
		timelineUnordered: "Times are out of order — fix them to see the timeline.",
		timelineAria:
			"Broadcast slot: input feed {up}, program start {start}, stop {end}",
		slateCover: "Slate inserted",
		preAirNoSlate: "Before the program, no slate",
		programWindow: "Program",
		nowMarker: "Now",
		streamUpShort: "Feed",
		onAirShort: "Program",
		endShort: "Stop",
		reviewLine: "Planned: feed {up} · program {start} · stop {end}{slate}",
		reviewSlateSuffix: " · slate inserted",
		//  (2026-08-15 incident): the three sentences the operator
		// needed BEFORE the black stream, not after.
		slateNeedsIngest:
			"The reserved slate is waiting for a CONNECTED input. A slate needs a flowing input. Connect your feed (or a file input). Once the clip is ready and the insertion window is open, insertion is requested automatically.",
		rampHint: `${PROVISIONS_AT_CREATE}. The planned input feed time anchors the slate, the stop and the runtime cap. Start-up takes a few minutes before the channel accepts a feed.`,
		slateIngestHint:
			"A slate covers a CONNECTED input — it cannot render on an empty channel. Have your feed (or a file input) connected by the planned input feed time, or the slate waits and is marked not run (MISSED) when the window closes.",
		// File-fed programs are configured separately from external input scheduling; point operators to that screen.
		feederPointer:
			"Pushing a clip from your own bucket as the program, instead of connecting a live input? That is a file input (pseudo-live), created on its own screen — this step sets the planned feed time for an external input and its slate.",
		// Show the operator action first and its raw code second. These are upstream file-input actions,
		// separate from the MediaLive Input prepare and switch APIs.
		actionFeederStart: "Start file input — slate loop (FEEDER_START)",
		actionFeederSwitch: "Switch input source — program (FEEDER_SWITCH)",
		upcomingTitle: "Upcoming broadcasts",
		upcomingEmpty: "No scheduled slots in the next 7 days.",
		upcomingAt: "{action} at {at}",
		cancelFailed: "Cancel failed: {error}",
		// Use schedule-action terms in customer copy rather than worker implementation details.
		title: "Schedule actions",
		timelineEvents: "Schedule events",
		explainer:
			"Schedules are one-off actions, checked approximately every 30 s and dispatched when due. A start or slate that is too late is marked not run to avoid disrupting the program. Stops remain eligible even when late.",
		action: "Action",
		actionStart: "Start channel (START)",
		actionStop: "Stop channel (STOP)",
		actionSlate: "Insert slate (SLATE_IN)",
		fireAt: "Run at",
		airAt: "Air time (deadline alert)",
		autoLead: "Auto-lead (derive run time)",
		autoLeadExplainer:
			"The scheduled start is calculated as air time minus this region's measured start-up time (90th percentile) minus a margin. A default lead is used when there are too few measurements. An earlier manually selected start time takes precedence.",
		autoLeadResolvedP90:
			"Auto-lead calculation: {at} (based on {n} recorded start-ups in this region: 90th percentile {p90}s plus a margin). An earlier manual time takes precedence.",
		autoLeadResolvedDefault:
			"Auto-lead calculation: {at} (insufficient data; default lead {lead}s). An earlier manual time takes precedence.",
		deadlineMargin: "Deadline margin (seconds)",
		invalidAirAt: "Enter a valid air time",
		airAtLine: "on air {at}",
		airAtExplainer:
			"Air time is optional and separate from the run time: the run time is when the start command runs, air time is when the program must be live. If the channel is not running by air time minus the margin (default 5 minutes), one alert event is raised while there is still time to act.",
		content: "Insertable content",
		contentPlaceholder: "Choose READY content…",
		contentNoneReady: "No READY content on this encoding",
		durationSeconds: "Duration (seconds)",
		slateNeedsAccount:
			"Slate schedules need a Bitmovin account on this channel.",
		slateExplainer:
			"Slates cut READY insertable content over the live program at the scheduled time. Content lives on the current encoding — register and wait for READY in Content insertion below.",
		armButton: "Arm schedule",
		arming: "Arming…",
		armFailed: "Arming the schedule failed",
		invalidFireAt: "Enter a valid run time",
		fireAtPast: "The run time must be in the future",
		cancel: "Cancel",
		upcoming: "Upcoming",
		noneUpcoming: "Nothing armed.",
		history: "History",
		noneHistory: "Nothing has run yet.",
		// Distinguish unconfirmed, pushing, connected and delivered outcomes. A provider-armed slate or a feed
		// that has only started pushing must not imply confirmed delivery.
		outcomePending: "Requested — outcome not confirmed yet",
		outcomePushing: "Pushing — provider has not confirmed the ingest yet",
		outcomeIngestConnected:
			"Ingest connected — the provider is receiving the feed",
		outcomeSlateArmed:
			"Slate armed — provider accepted it; airing not confirmed",
		outcomeDelivered: "Delivered",
		outcomeLegacyUnverified: "Legacy data — delivery not verified",
		outcomeFailed: "Requested but did NOT deliver",
		outcomeUnknown: "Requested — outcome never confirmed",
		// : armed for one airing, refused against another. Not an
		// error — the guard working — so the wording says what it protected.
		statusSkippedStaleGeneration: "Skipped — armed for an earlier airing",
		// Display a readable status before its raw code.
		statusArmed: "Reserved",
		statusFired: "Requested",
		statusCompleted: "Completed",
		statusCanceled: "Cancelled",
		statusMissed: "Not run",
		statusError: "Error",
		outcomesFailedOne: "{count} fired schedule did not deliver",
		outcomesFailedOther: "{count} fired schedules did not deliver",
		// : a FEEDER_SWITCH row separates "scheduled" from "ready" —
		// its source is staged ahead of the fire time, and only a ready
		// session switches; the seam is the measured cost of the swap.
		switchScheduled: "scheduled — not staged yet",
		switchStaging: "staging the source",
		switchReady: "ready to switch",
		// rev367 S-2: the staged session ended (or is gone) — only a READY
		// session switches, so this row will land MISSED at its fire time.
		switchStageFailed: "stage failed — will not switch",
		switchSeam: "seam {ms} ms",
		slateDurationLine: "{seconds}s slate",
		capTitle: "Maximum run time",
		capExplainer:
			"Safety cap: once the channel has been running this many minutes it is stopped automatically — measured from observed running, so a late start does not eat the window. Empty = no cap.",
		capLabel: "Minutes",
		capNonePlaceholder: "no cap",
		capSave: "Save cap",
		capSaveFailed: "Saving the cap failed",
		// : the arm form and the fired history are disclosures now —
		// the panel opens with the timeline and the upcoming rows.
		armDisclose: "Schedule an action",
		armDiscloseClose: "Hide the scheduling form",
		historyDisclose: "Show past and cancelled rows",
		historyDiscloseClose: "Hide past and cancelled rows",
		capSummary: "cap {minutes} min",
		capNone: "no cap",
		capInvalid: "The cap must be between 1 and 10080 minutes",
		capActiveNote: "Applies to the current run within ~30s.",
		nextFire: "Next: {action} {time}",
	},
	watch: {
		awsOutput: "Output location",
		awsTemplateOutput: "Use the template destinations",
		awsSnapshot: "Keep the saved destination",
		awsOutputHelp:
			"The output folder template is appended to this location. This replaces all template destinations.",
		awsEdit: "Edit rule",
		awsSave: "Save rule",
		awsReady: "Synced",
		awsSyncing: "Sync pending",
		awsArn: "Forwarder Lambda ARN",
		awsTokenInfo:
			"The server manages the event token. Connect the bucket to this Lambda once.",
		awsHeldOnly: "Show only uploads awaiting approval",
		awsNoHolds: "No uploads await approval on this page.",
		awsPrevious: "Previous page",
		awsNext: "Next page",
		awsApproval: "Review changes",
		awsApprove: "Approve revision {version} and resume",
		awsBefore: "At upload",
		awsAfter: "Current settings",
		awsCharge:
			"Resuming starts a billable encoding with the approved settings.",
		awsRevision: "Revision {version}",
		awsEnable: "Enable watch folder for {name}",
		awsDisable: "Disable watch folder for {name}",
		awsNew: "Add watch folder",
		awsReset:
			"The reset cleared upload history for {name}. Enabling it issues a new token. Replayed uploads can start billable jobs again.",
		awsAll: "All extensions",
		awsTokenRotated: "The server updated the event token.",
		awsNoOutput: "Register an output location",
		awsSyncFailed: "Sync failed",
		presetUnavailable:
			"Reload the page and choose an available FULL_PLAN preset.",
		credentialUnavailable:
			"The selected credential is unavailable. Choose the watched location again with an available credential.",
		triggerCredential:
			"Choose a storage credential that supports this trigger or switch to Scheduled scans.",
		folderPrefixInvalid:
			"Choose the watched location again. Omit the leading slash and use a single trailing slash. Keep the entire prefix within 1,024 bytes.",
		azureAccountInvalid:
			"Select an Azure credential with a valid storage account name.",
		ruleInvalid:
			"Check the watched location, trigger and job template, then try again.",
		templatePerTitlePrefix:
			"Per-Title watch prefixes cannot contain encoder variables such as height, width or bitrate. Use a generated UUID for each file, for example {example}.",
		templateInputCount: "Use a template with exactly one input.",
		templateNoIngest: "Add at least one ingest stream to the template.",
		templateHdrSidecar:
			"Submit the HDR10+ video and its metadata JSON together in a VOD job.",
		templateCaptionSource:
			"Use captions embedded in the same file as the input video.",
		templateAudioCopy:
			"To copy audio, analyze the input file in a VOD file job.",
		templateSource:
			"Watch rules process one file at a time. Use a VOD job for multiple or fixed sources.",
		templateOutputPath:
			"Check the output prefix and file names. Use a distinct relative path for each output.",
		templateOverlap:
			"Detecting output files again can cause repeated charges. Choose an output bucket or prefix that does not overlap the watched location.",
		templateInputKind:
			"Use a template input with a bucket or container you can select in the storage browser.",
		templateCredential:
			"Match the watch credential to the template’s input type. For Azure, also check the input and output storage accounts.",
		templateUnknown:
			"Check the watched location and the template’s input and output settings, then try again.",
		invalidTemplate: "This template cannot be used with a watch rule.",
		invalidPlan:
			"Open the template and replace any retired presets or invalid settings.",
		retiredOutput: "Choose a different output instead of SFTP in the template.",
		retiredCodec:
			"In the template, replace AC3 with Dolby Digital and EAC3 with Dolby Digital Plus.",
		reArmCost:
			"Re-encoding {bucket}/{key} with {preset} starts another job and may incur additional charges.",
		reArmDisabled: "This rule is disabled.",
		deleteConfirm:
			"Delete watch folder “{name}” and its history? Linked jobs will lose the upload record needed for retries, QC overrides and full-reference VMAF.",

		title: "Watch folders",
		explainer:
			"Watch a bucket prefix and automatically submit encoding jobs from a FULL_PLAN preset. Use scheduled scans or receive upload notifications from S3, GCS or Azure Blob Storage.",
		noWritesPromise:
			"The app uses read-only access to watch your input files and stores processing records in its own database.",
		name: "Rule name",
		location: "Watched location",
		pickLocation: "Choose bucket / prefix…",
		noLocation: "no location chosen",
		pickLocationFirst: "Choose the bucket and prefix to watch first.",
		preset: "Job template (FULL_PLAN preset)",
		presetPlaceholder: "Choose a preset…",
		extensions: "Extensions",
		extensionsHint: "Comma-separated allowlist; empty = every object.",
		outputTemplate: "Output prefix template",
		outputTemplateHint:
			"Tokens (write them in curly braces): basename, ext, date, uuid, rule — outputs land under this per-object prefix.",
		trigger: "Trigger",
		triggerHelp:
			"Select events to start on upload completion. Configure the forwarding function after creating the rule.",
		triggerPoll: "Scheduled scans",
		triggerS3: "S3 events (Lambda)",
		triggerGcs: "GCS events (Pub/Sub)",
		triggerAzure: "Azure Blob events (Event Grid)",
		eventDetails: "Events & objects",
		eventError: "Processing error",
		eventSetup: "Event setup",
		eventSetupGuide: "Setup guide",
		eventWebhookPath: "Webhook path",
		eventWebhookPathHelp:
			"Append this path to the console’s public URL and configure the forwarding function with the full URL.",
		copyEventWebhookPath: "Copy webhook path",
		generateEventToken: "Generate token",
		rotateEventToken: "Rotate token",
		rotateEventTokenConfirm:
			"Rotation revokes the previous token immediately. Update the token in the forwarding function.",
		eventToken: "Event token",
		eventTokenOnce:
			"Copy this token before closing and add it to the forwarding function.",
		copyEventToken: "Copy event token",
		eventTokenFailed: "The event token could not be issued. Try again.",
		eventResetTitle: "Enable this event rule?",
		eventResetBody:
			"The reset removed the processing records and token for “{name}”. Enable the rule and issue a new event token to resume. Replaying old notifications can start billable encodings again.",
		createButton: "Create rule",
		createFailed: "Creating the rule failed",
		noRules: "No watch rules yet — new objects go unnoticed until one exists.",
		countsErrorsOne: "{errors} error",
		countsErrorsOther: "{errors} errors",
		reArmConfirm: "Really re-encode? Click again",
		reArmFailed: "Re-encode failed: {message}",
		enabled: "enabled",
		disabled: "disabled",
		errorBadge: "sweep error",
		countsLine: "{submitted} submitted · {pending} pending",
		redetectConfirmTitle: "Re-detect everything under this prefix?",
		redetectConfirmBody:
			"“{name}” was disarmed by the data reset, which deleted its memory of already-encoded objects. Enabling it re-detects EVERY object under the prefix as new and submits a billable encoding for each.",
		redetectConfirmEnable: "Enable and re-detect",
		lastSweep: "swept {time}",
		neverSwept: "never swept",
		objects: "Objects",
		collapse: "Hide",
		enable: "Enable",
		disable: "Disable",
		delete: "Delete",
		noObjects: "Nothing seen under this prefix yet.",
		jobLink: "job: {status}",
		reArm: "Re-encode",
	},
	alerts: {
		// Keep alert configuration and resolved history in Diagnostics, separate from the current monitoring readout.
		rulesTitle: "Alert rules & resolved history",
		title: "Alerts",
		openBannerLineOne: "{count} alert firing — see the Alerts section below.",
		openBannerLineOther:
			"{count} alerts firing — see the Alerts section below.",
		fetchFailed: "Alerts could not be loaded: {message}",
		resolveButton: "Resolve",
		resolveFailed: "Resolve failed: {message}",
		deleteCascadeWarning:
			"Deleting the rule also deletes its ENTIRE alert history (cascade). Disable instead to keep the history.",
		noneOpen: "No alerts firing.",
		history: "Resolved history",
		noneHistory: "Nothing has fired yet.",
		openedAt: "opened {time}",
		addChannelRule: "Add a rule for THIS channel",
		addRuleButton: "Add channel rule",
		addGlobalRuleButton: "Add global rule",
		addFailed: "Adding the rule failed",
		metric: "Metric",
		metricInputDisconnected: "Input disconnected",
		metricHeartbeatStale: "Heartbeat stale",
		metricBitrateBelow: "Bitrate below",
		metricFpsBelow: "FPS below",
		metricProgramStartNoIngest: "No ingest at program start",
		metricOriginManifestStale: "Output manifest stale",
		metricOriginEndlistPresent: "ENDLIST in a live playlist",
		metricOriginEdgeDelayAbove: "Output delay above threshold",
		metricProviderWarning: "Encoder warning/error event",
		providerMessage: "Encoder message",
		subjectIngest: "input",
		subjectDelivery: "output",
		provenanceHelp:
			"An encoder-sourced signal is the encoder's own report; an output-sourced signal is measured directly from the output destination's playlists and stands even when the encoder's report disagrees.",
		threshold: "Threshold",
		severity: "Severity",
		windowPolls: "Window (polls)",
		windowLineOne: "{polls} poll",
		windowLineOther: "{polls} polls",
		settingsTitle: "Live alert rules",
		settingsExplainer:
			"Evaluated inside the 30s heartbeat sweep — detection latency is at least the sweep interval × window. Global rules apply to every channel; channel-scoped ones come from each channel's page. Deleting a rule also deletes its alert history.",
		noRules: "No rules yet — alerts are silent until one exists.",
		scopeGlobal: "global",
		scopeChannel: "channel",
		disabled: "disabled",
		enable: "Enable",
		disable: "Disable",
		delete: "Delete",
		confirmDelete: "Delete rule + history?",
	},
	zerr: {
		credMoqRelayUrl:
			"Relay URL must be moqt://host[:port][/path] without user credentials, query or fragment",
		credMoqTokenType:
			"Authorization token type requires an authorization token",
		spekeBasicPair: "Provide both Basic authentication username and password",
		spekeGatewayRegion: "Gateway region is required with roleArn",
		spekeRoleArn: "AWS role settings require roleArn",
		spekeCustomExternalId: "CUSTOM external ID mode requires externalId",
		spekeGeneratedExternalId:
			"GENERATED external ID mode cannot set externalId",
		diagnosticsSrtInputOnly: "srtInputId is only supported for SRT diagnostics",
		diagnosticsTaskDownload: "Task text download requires task diagnostics",
		diagnosticsHttpsDownload:
			"Expected an HTTPS download URL without credentials",

		ociNamespaceCharset: "OCI namespace is lowercase alphanumeric",
		ociRegionShape: "OCI region looks like ap-osaka-1",
		hostBareHostname: "Host must be a bare hostname (no scheme, path or port)",
		watchRuleName: "Rule names are lowercase letters, digits and hyphens",
		watchTemplateToken:
			"Template must contain the basename or uuid token — outputs would overwrite each other",
		offsetIso8601:
			"offset must be an ISO 8601 duration (e.g. PT10S, -PT1.500S)",
		binaryRequired: "binary is required",
		binaryBase64: "binary must be base64-encoded SCTE-35 data",
		signalsMin: "At least one signal is required",
		inputPathRequired: "inputPath is required",
		inputsMin: "At least one input is required",
		// C36 (WP-A1): the two body shapes of a slate registration / preflight.
		inputsOrSource: "Provide exactly one of inputs or source",
		sourceOrInput: "Provide exactly one of source or input",
		streamKeyMin: "A manual stream key must be at least 8 characters",
		streamKeyCharset:
			"A manual stream key may only contain letters, digits, dot, underscore and dash",
		subdomainRequired: "subdomain is required",
		subdomainMax: "subdomain must be at most 63 characters",
		subdomainCharset:
			"subdomain may only contain lowercase letters, digits and dashes",
		encodingTemplateRequired: "encodingTemplate is required",
		nameRequired: "name is required",
		targetPoolSizeMin: "targetPoolSize must be at least 1",
		targetPoolSizeMax: "targetPoolSize must be at most 100",
		accessSecretTogether: "accessKey and secretKey must be provided together",
		gcsEitherOr:
			"Provide EITHER serviceAccountCredentials OR serviceAccountEmail/privateKey/projectId — not both",
		gcsAllOfTriple:
			"Provide serviceAccountCredentials, or ALL of serviceAccountEmail, privateKey and projectId",
		requiredUnlessJson: "Required unless serviceAccountCredentials is provided",
		customDataTooLarge:
			"customData is too large ({size} chars serialized; max {max})",
		apiTokenRequired: "API token is required",
		awsAccountNumberRequired: "AWS account number is required",
		compartmentOcidRequired: "Compartment OCID is required",
		encoderVersionRequired: "Encoder version is required",
		networkRequired: "Network is required",
		networkNameRequired: "Network name is required",
		resourceGroupIdRequired: "Resource group id is required",
		securityGroupIdRequired: "Security group id is required",
		subnetOcidRequired: "Subnet OCID is required",
		subnetIdRequired: "Subnet id is required",
		subnetNameRequired: "Subnet name is required",
		subscriptionIdRequired: "Subscription id is required",
		tenancyOcidRequired: "Tenancy OCID is required",
		tenantIdRequired: "Tenant id is required",
		credKeyHex: "16-byte content key as 32 hex chars",
		credAccessKeyIdRequired: "Access key id is required",
		credAzureClientSecret: "Client secret is required",
		credAzureClientCertificate:
			"Enter a PEM certificate and its unencrypted private key",
		credS3ExternalId: "Enter the External ID from the IAM role trust policy",
		credS3Md5MetaTag:
			"Use letters, numbers, dots, underscores, or hyphens for the metadata key",
		credAccountKeyRequired: "Account key is required",
		credAccountNameRequired: "Account name is required",
		credBucketNameRequired: "Bucket name is required",
		credHmacAccessKeyRequired: "HMAC access key is required",
		credHmacSecretRequired: "HMAC secret is required",
		credHostRequired: "Host is required",
		credMslStreamId: "Stream ID must be a positive integer",
		credMslEventName: "Event name is required",
		credLabelRequired: "Label is required",
		credLoginRequired: "Login is required",
		credServiceAccountJson:
			"Must be a service-account key JSON (client_email, private_key)",
		credIamRoleArn:
			"Must be an IAM role ARN (arn:aws:iam::<account>:role/<name>)",
		credValidJson: "Must be valid JSON",
		credNamespaceRequired: "Namespace is required",
		credNexguardLicenseRequired: "NexGuard license is required",
		credPasswordRequired: "Password is required",
		credPasswordOrDecryptionKey:
			"Provide at least one of password / decryptionKey",
		credMslDigestBothOrNeither:
			"Provide both the Digest username and password, or neither — a half pair is rejected by Bitmovin at provisioning",
		credMslEdgeTooLong: "Edge base URL must be at most 512 characters",
		credMslEdgeInvalid:
			"Edge base URL must be an absolute https URL (https://host/path)",
		credMslEdgeScheme:
			"Edge base URL must use https — viewers load the stream over TLS only",
		credMslEdgeUserinfo:
			"Edge base URL must not embed credentials (user:pass@host) — every viewer receives this link",
		credMslEdgeQuery:
			"Edge base URL must not carry a query or fragment — supply the event root, not a signed playback URL",
		credMslEdgeTrailingSlash:
			"Edge base URL must not end with a slash — the app appends the manifest name itself",
		credMslEdgePrivateHost:
			"Edge base URL must name a public host — localhost and private or link-local addresses cannot be reached by viewers",
		credRegionRequired: "Region is required",
		credSecretAccessKeyRequired: "Secret access key is required",
		credUsernameRequired: "Username is required",
		scheduleFeederDerivedOnly:
			"Feeder rows are derived by the program schedule at creation — they cannot be armed manually",
		scheduleAirAtStartOnly: "Air-time deadlines only apply to START schedules",
		scheduleAirAtAfterFireAt: "Air time must be after the fire time",
		scheduleFireAtRequired: "Fire time is required unless auto-lead derives it",
		scheduleAutoLeadStartOnly: "Auto-lead only applies to START schedules",
		scheduleAutoLeadNeedsAirAt: "Auto-lead needs an air time to derive from",
		scheduleSlateContent: "Slate schedules need insertable content",
		scheduleSlateDuration: "Slate schedules need a duration",
		scheduleSlateAccount: "Slate schedules need the Bitmovin account",
		scheduleContentFieldsSlateOnly: "Content fields apply to SLATE_IN only",
		alertThresholdRequired: "Numeric alert rules need a threshold",
		alertThresholdNotAllowed:
			"Only BITRATE_BELOW and FPS_BELOW take a threshold",
		zTooSmallItemsOne: "Must have at least 1 item",
		zTooSmallItems: "Must have at least {minimum} items",
		zTooBigItemsOne: "Must have at most 1 item",
		zTooBigItems: "Must have at most {maximum} items",
		zRequired: "Required",
		zTooSmallChars: "Must be at least {minimum} characters",
		zTooBigChars: "Must be at most {maximum} characters",
		zTooSmallNumber: "Must be at least {minimum}",
		zTooBigNumber: "Must be at most {maximum}",
		zTooSmallExclusive: "Must be greater than {minimum}",
		zTooBigExclusive: "Must be less than {maximum}",
		zInvalidType: "Invalid value (expected {expected}, received {received})",
		// {detail} carries zod's own specific default ("Invalid UUID") — en
		// renders it byte-identical; ja frames it.
		zInvalidFormat: "{detail}",
	},
} as const;

/**
 * The shape every locale must satisfy: same keys, any strings.
 *
 * `satisfies Messages` on a locale catches a MISSING key (assignability) and a
 * misspelled one (excess-property check on an object literal), which is the pair
 * that matters — those are the two ways a translation silently goes absent.
 */
export type Messages = Widen<typeof en>;

type Widen<T> = {
	[K in keyof T]: T[K] extends string ? string : Widen<T[K]>;
};

/**
 * Dotted paths into the catalogue (`"nav.dashboard"`), computed rather than
 * hand-listed so a new key is usable immediately and a removed one breaks its
 * call sites.
 */
export type MessageKey = LeafPaths<typeof en>;

type LeafPaths<T, Prefix extends string = ""> = {
	[K in keyof T & string]: T[K] extends string
		? `${Prefix}${K}`
		: LeafPaths<T[K], `${Prefix}${K}.`>;
}[keyof T & string];
