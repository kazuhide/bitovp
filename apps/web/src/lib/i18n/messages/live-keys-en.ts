export const liveKeys = {
	separateRelay:
		"The retry was rejected. Create a separate channel at the relay root (/) with a different name or schedule. Clear this option to check the previous submission.",
	retryRelay: "Retry at the relay root",
	retryRelayHint:
		"A retry requires the same settings and will use the relay root (/) without the previous prefix.",
	legacyPrefix:
		"Enter the previous prefix to check the result. This check will not start a broadcast.",
	matchPrevious: "Match the previous channel name, output prefix and schedule.",
	removedReceipt:
		"The previous channel was deleted. Change the channel name or other settings to create a new one.",
	fixedRoot:
		"Each run publishes at the relay root (/). Use a separate publishing point for each simultaneous broadcast.",
	checkReceipt: "Check previous submission",
	pendingReceipt:
		"The previous submission is unconfirmed. Retry with the same settings and reserved keys.",
	recommended: "Fixed RTMPS · recommended",
	automatic:
		"After setup, open the channel to get a new key for this run. Update OBS each time.",
	dual: "Use two reserved keys",
	distinct: "Use a different key for each sender.",
	account: "Select an account in the first step to use a reserved key.",
	choose: "Choose a reserved key",
	search: "Search this page by name or ID",
	previous: "Previous page",
	next: "Next page",
	none: "No reserved keys on this page.",
	noMatch: "No matches on this page.",
	used: "In use",
	unknown: "Unconfirmed",
	selected: "Selected for another input",
	free: "Available",
	failed: "Unable to load reserved keys.",
	"new": "Reserve a new key",
	name: "Key name",
	stays:
		"The reservation stays in this account after you stop streaming or leave this form.",
	create: "Reserve",
	check: "Check the key list in the original account before trying again.",
	manage: "Configure your sender in Stream Keys",
	review: "Check the reserved keys",
	confirm: "Use these reservations for this channel",
	keep: "Keep these reservation IDs in the template",
	fresh:
		"By default the saved template will generate a new key on every start. The open channel stays unchanged.",
	unavailable:
		"Check the account and select available keys. Each input needs its own key.",
	checking: "Checking key availability…",
	invalid: "Check the plan before saving this template.",
	waiting: "Waiting for account access.",
	advanced: "Advanced input settings",
} as const;
