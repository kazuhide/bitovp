import "server-only";
import { type Locale, type Messages, messagesFor } from ".";

export type Domain =
	| "live"
	| "settings"
	| "presets"
	| "vod"
	| "library"
	| "qc"
	| "storage";

// Assign a namespace once even when screens share it. New namespaces are
// available to the shell until their callers are grouped below. The import
// graph test checks route transitions as well as full document loads.
const groups: { domains: Domain[]; namespaces: (keyof Messages)[] }[] = [
	{
		domains: ["library", "live", "presets", "qc", "settings", "storage", "vod"],
		namespaces: ["fileQc", "prose"],
	},
	{
		domains: ["library", "live", "presets", "settings", "storage", "vod"],
		namespaces: ["storage"],
	},
	{
		domains: ["library", "live", "presets", "settings", "vod"],
		namespaces: ["schedule"],
	},
	{
		domains: ["library", "live", "qc", "settings", "vod"],
		namespaces: ["jobDetail"],
	},
	{
		domains: ["library", "live", "qc", "vod"],
		namespaces: ["library", "playback"],
	},
	{ domains: ["library", "qc", "vod"], namespaces: ["editing"] },
	{ domains: ["library", "settings"], namespaces: ["clipDiagnostics"] },
	{
		domains: ["live"],
		namespaces: [
			"autoShutdownUpdate",
			"captureVmaf",
			"contentInsertion",
			"dns",
			"dvr",
			"esam",
			"estimate",
			"feederError",
			"heartbeat",
			"heartbeatLog",
			"ingest",
			"lifecycle",
			"liveAnnounce",
			"liveArchive",
			"liveDvb",
			"liveHelp",
			"liveLayer",
			"liveNav",
			"liveOutputs",
			"liveProtection",
			"liveToVod",
			"mediaDifference",
			"moqAnalytics",
			"moqEncoder",
			"moqPlayback",
			"moqReadiness",
			"nextAction",
			"providerDiagnostics",
			"pushLog",
			"rtmpUpdate",
			"runs",
		],
	},
	{
		domains: ["live", "presets"],
		namespaces: ["feeder", "liveEvaluation", "liveRendition"],
	},
	{
		domains: ["live", "presets", "settings", "vod"],
		namespaces: ["liveKeys", "liveSend"],
	},
	{
		domains: ["live", "presets", "qc", "settings", "vod"],
		namespaces: ["liveWizard", "wizard"],
	},
	{
		domains: ["live", "presets", "vod"],
		namespaces: ["liveMirror", "templates"],
	},
	{ domains: ["live", "qc", "settings", "vod"], namespaces: ["settings"] },
	{
		domains: ["live", "qc", "vod"],
		namespaces: ["manifestDetail", "transportStream"],
	},
	{ domains: ["live", "settings"], namespaces: ["alerts"] },
	{
		domains: ["live", "settings", "vod"],
		namespaces: ["fields", "providerResources", "zerr"],
	},
	{ domains: ["presets", "qc", "vod"], namespaces: ["banding"] },
	{ domains: ["presets", "vod"], namespaces: ["presetGallery"] },
	{
		domains: ["qc", "settings", "vod"],
		namespaces: ["settingsForms", "settingsX", "vodFlow"],
	},
	{ domains: ["qc", "vod"], namespaces: ["vodSupplements"] },
	{
		domains: ["settings"],
		namespaces: [
			"apiCoverage",
			"branding",
			"encodingNative",
			"encodingStatistics",
			"heartbeatWebhook",
			"ingress",
			"notif",
			"operationAnalytics",
			"rateCard",
			"settingsBuild",
			"settingsCatalog",
			"startup",
			"tokens",
			"users",
			"vmafSettings",
			"vmafSetup",
			"watch",
			"webhookReg",
		],
	},
	{
		domains: ["vod"],
		namespaces: ["encodingActions", "jobs", "timedId3", "vodTimeline"],
	},
];
const scopes = new Map(
	groups.flatMap(({ domains, namespaces }) =>
		namespaces.map((name) => [name, domains] as const),
	),
);

export function domainMessages(
	locale: Locale,
	domain: Domain | "shared",
): Partial<Messages> {
	const catalogue = messagesFor(locale);
	return Object.fromEntries(
		Object.entries(catalogue).filter(([name]) => {
			const owners = scopes.get(name as keyof Messages);
			return domain === "shared" ? !owners : owners?.includes(domain);
		}),
	);
}
