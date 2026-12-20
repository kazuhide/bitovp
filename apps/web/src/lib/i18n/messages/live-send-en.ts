export const liveSend = {
	account: "Check the channel and account.",
	bars: "Color bars",
	bash: "Linux with Bash",
	caller:
		"Bitmovin connects to your sender. Set up an SRT listener on the sender.",
	check:
		"Start streaming in OBS. Check that input bytes increase, then check output and playback separately.",
	checking: "Checking the stream key for this run…",
	chooseShell: "Select your shell",
	clock:
		"The timer shows elapsed time since the signal started. Synchronize clocks separately to measure latency.",
	close: "Close sending instructions",
	cmd: "Use OBS or PowerShell. These commands do not support Command Prompt.",
	commandPrompt: "Command Prompt (cmd.exe)",
	confirmManual:
		"I checked both IDs for this account and run. I will test them as A and B.",
	confirmed: "Key assignment confirmed at {at}.",
	conflict:
		"This key is already in use or duplicated. Check the assignment in key management.",
	copyCommand: "Copy test command",
	copyFailed: "Copy failed. Select the text and copy it manually.",
	copyId: "Copy ID",
	copyKey: "Copy stream key",
	copyPrompt: "Copy command with a hidden prompt",
	copySrt: "Copy SRT server for OBS",
	copySrtTemplate: "Copy SRT server template for OBS",
	copyTemplate: "Copy command template",
	cpu: "In this environment, send video from OBS or FFmpeg.",
	denied: "You need operator access to check this key.",
	duration: "Signal duration",
	elapsed: "Elapsed timer",
	end: "The test signal ends after {n} seconds.",
	expired:
		"The destination could not be verified. Check the current run again.",
	ffmpeg: "FFmpeg test signal",
	hide: "Hide stream key",
	hideFfmpeg: "Close test signal instructions",
	hls: "Bitmovin pulls from the configured HLS source. Check the source playlist.",
	invalid:
		"Check the input IP address, application name, port and latency before sending.",
	issued: "Key for this run",
	keyLength: "Confirm the SRT encryption key length before sending.",
	keyTemplate:
		"The template contains <STREAM_KEY>. Use the prompt below to enter the key on your computer.",
	limited: "Too many requests. Wait before checking again.",
	management: "Check the account and keys in key management",
	manual:
		"The assignment is unclear. Check the account and encoding in key management.",
	moving: "Moving pattern",
	noIp: "Waiting for the IP address for this run.",
	notSelected: "This candidate is unchecked. Check the selected points above.",
	obs: "OBS Studio (recommended)",
	obsPhrase:
		"Replace <PASSPHRASE> locally in OBS with the passphrase for this input. Avoid shared devices because OBS saves these settings.",
	obsRtmp:
		"Use the server and matching key in the input fields above. Enter them separately. RTMP sends them without encryption.",
	obsService:
		"In OBS, open Settings → Stream and choose Custom as the service.",
	obsSrt:
		"Enter the address below as the server. Leave the stream key blank. OBS connects as the caller.",
	obsStatic:
		"Use the shared RTMPS server above. Enter the assigned stream key for each input in the separate key field. Keep your existing OBS setup only if its reserved key ID matches.",
	open: "Open destination and sending instructions",
	pattern: "Test pattern",
	pendingKey: "Waiting for key assignment. Recheck as needed.",
	phraseTemplate:
		"The template contains <PASSPHRASE>. Use the prompt below to enter this input’s passphrase on your computer.",
	point: "Input to test",
	pointN: "Input {n}",
	preflight:
		"In OBS, open Settings → Stream → Custom. Set the shared RTMPS server above. Wait for key assignment before sending.",
	prepare: "Waiting for this run’s key assignment.",
	prompt:
		"Paste this block in the selected shell, then enter one line at the prompt. Use letters A–Z or a–z, digits, dots, underscores and hyphens. For other characters use OBS. Keep the original value intact.",
	ps: "Windows PowerShell 5.1 or PowerShell 7.0",
	ps71: "PowerShell 7.1 or newer",
	receiving: "Input is connected. Check that input bytes are increasing.",
	refresh: "Recheck assignment",
	reserved: "Reserved key",
	revealCurrent: "Show stream key",
	revealFailed:
		"Unable to verify the key. Check the account and assignment again.",
	seconds: "{n} seconds",
	separate:
		"Use a separate sender for each input. Check which candidate is active before sending.",
	shell: "Terminal shell",
	signalUnknown:
		"Check the video dimensions, frame rate and bitrate. This test signal requires a whole-number frame rate.",
	software:
		"Check that your local installation supports lavfi, libx264, AAC, the transport and the output format.",
	spec: "Test only · {width}×{height} at {fps} fps (default 30), {kbps} kbps, AAC stereo 48 kHz at 128 kbps. Use a different source for quality comparisons.",
	stop: "The channel keeps running after you stop sending. Stop streaming in OBS or press Ctrl+C in the terminal, then stop the channel and confirm it has stopped.",
	stopActions: "Go to stop controls",
	stopped: "The destination for this run is unavailable.",
	terminalWarning:
		"Process lists and terminal diagnostics can show the destination. Avoid shared computers and remove keys from any logs you keep.",
	ttl: "Hidden after 60 seconds. Your clipboard is unchanged.",
	unavailable: "Unable to confirm the assignment. Check again.",
	unconfirmed: "Waiting for confirmation that this encoder is running.",
	unmappedInput: "Input {letter}",
	unmapped:
		"These two keys cannot be matched to primary and backup by list order. Test as inputs A and B. To test each role, assign two distinct reserved keys.",
	wait: "Waiting for the channel to start.",
	zixi: "Check your configured Zixi sender.",
	zsh: "macOS with zsh",
} as const;
