import { DEFAULT_FEATURE_FLAGS } from "@bitovp/core";
import {
	Component,
	type ErrorInfo,
	lazy,
	type ReactNode,
	Suspense,
	useEffect,
	useLayoutEffect,
	useMemo,
	useState,
	useSyncExternalStore,
} from "react";
import { isStorageLivePreset } from "@/app/live/new/evaluation-presets";
import { parseLivePreset } from "@/app/live/new/live-presets";
import { AppShell } from "@/components/app-shell";
import { Providers } from "@/components/providers";
import { ThemeProvider } from "@/components/theme-provider";
import {
	FeatureFlagsProvider,
	useLocalGpuEnabled,
	useQcVmafEnabled,
} from "@/lib/feature-flags/context";
import { LocaleProvider, persistLocale, useT } from "@/lib/i18n/context";
import { messagesFor } from "@/lib/i18n/messages";
import { resolveTheme, THEME_COOKIE } from "@/lib/theme";
import { resolveVodFlow, VOD_FLOW_COOKIE } from "@/lib/vod-flow";
import {
	demoHref,
	replaceDemoBrowseUrl,
	useDemoNavigation,
} from "../shims/navigation";
import {
	localePath,
	SITE_METADATA,
	type SiteLocale,
	USER_GUIDE_URLS,
} from "../site-config";
import { DEMO_ORGANIZATION_ID } from "./fixtures";
import { DEMO_TEXT } from "./text";
import {
	DEMO_LIMITATION_EVENT,
	installDemoTransport,
	restartDemo,
} from "./transport";
import "./theme.css";
import "./demo.css";

const Dashboard = lazy(() =>
	import("@/app/dashboard-home").then((m) => ({ default: m.DashboardHome })),
);
const Jobs = lazy(() =>
	import("@/app/vod/jobs/jobs-client").then((m) => ({ default: m.JobsClient })),
);
const Job = lazy(() =>
	import("@/app/vod/jobs/[id]/job-detail").then((m) => ({
		default: m.JobDetail,
	})),
);
const VodWizard = lazy(() =>
	import("@/app/vod/new/wizard").then((m) => ({ default: m.VodWizard })),
);
const CopyVodJob = lazy(() =>
	import("@/app/vod/new/copy-job").then((m) => ({ default: m.CopyVodJob })),
);
const Channels = lazy(() =>
	import("@/app/live/channels-client").then((m) => ({
		default: m.ChannelsClient,
	})),
);
const Channel = lazy(() => import("./live-ops-screen"));
const Feeders = lazy(() =>
	import("@/app/live/feeders/feeders-client").then((m) => ({
		default: m.FeedersClient,
	})),
);
const Feeder = lazy(() =>
	import("@/app/live/feeders/[id]/feeder-detail").then((m) => ({
		default: m.FeederDetail,
	})),
);
const Library = lazy(() => import("./library-screen"));
const StorageScreens = lazy(() => import("./storage-screens"));
const LiveExtra = lazy(() => import("./live-extra-screen"));
const Admin = lazy(() => import("./admin-screens"));
const CompareOutputs = lazy(() =>
	import("@/app/vod/compare/output-compare-client").then((m) => ({
		default: m.OutputCompareClient,
	})),
);
const Experiments = lazy(() => import("./experiments-screen"));
const Samples = lazy(() => import("./samples-screen"));
const LiveWizard = lazy(() =>
	import("@/app/live/new/live-wizard").then((m) => ({ default: m.LiveWizard })),
);
const QualityReport = lazy(() =>
	import("@/app/qc/[id]/vmaf-report").then((m) => ({ default: m.VmafReport })),
);
const QualityLab = lazy(() =>
	import("@/app/qc/vmaf-lab-client").then((m) => ({
		default: m.VmafLabClient,
	})),
);
const QualityComparison = lazy(() =>
	import("@/app/qc/compare/compare-client").then((m) => ({
		default: m.CompareClient,
	})),
);
const Settings = lazy(() => import("./settings-screens"));
const FileQc = lazy(() => import("./file-qc-screen"));
const FileQcDetail = lazy(() =>
	import("@/app/qc/files/[id]/file-qc-detail-client").then((m) => ({
		default: m.FileQcDetailClient,
	})),
);
const FileQcProfiles = lazy(() =>
	import("@/app/qc/profiles/file-qc-profiles-client").then((m) => ({
		default: m.FileQcProfilesClient,
	})),
);

function preference(name: string) {
	return document.cookie
		.split(";")
		.map((part) => part.trim())
		.find((part) => part.startsWith(`${name}=`))
		?.slice(name.length + 1);
}

function DemoScope() {
	const { locale } = useT();
	const text = DEMO_TEXT[locale];
	return (
		<section className="mx-auto max-w-3xl space-y-5 py-8">
			<h1 className="font-semibold text-2xl text-zinc-100">
				{text.scopeTitle}
			</h1>
			<p className="text-sm text-zinc-400">{text.scopeBody}</p>
			<ul className="space-y-3 text-emerald-400 underline">
				<li>
					<a href="#/demo">{text.dashboardLink}</a>
				</li>
				<li>
					<a href="#/demo/vod/jobs">{text.jobsLink}</a>
				</li>
				<li>
					<a href="#/demo/vod/new">{text.newJobLink}</a>
				</li>
				<li>
					<a href="#/demo/live">{text.channelsLink}</a>
				</li>
				<li>
					<a href="#/demo/live/new">{text.newChannelLink}</a>
				</li>
				<li>
					<a href="#/demo/live/feeders">{text.feedersLink}</a>
				</li>
				<li>
					<a href="#/demo/library">{text.libraryLink}</a>
				</li>
				<li>
					<a href="#/demo/qc/files">{text.fileQcLink}</a>
				</li>
				<li>
					<a href="#/demo/qc">{text.qualityLink}</a>
				</li>
			</ul>
			<a
				href={USER_GUIDE_URLS[locale]}
				className="inline-block text-sm text-emerald-400 underline"
			>
				{text.guideLink}
			</a>
		</section>
	);
}

function Screen({ route }: { route: string }) {
	const { locale } = useT();
	const text = DEMO_TEXT[locale];
	const url = new URL(route, "https://demo.invalid");
	const path = url.pathname;
	const gpu = useLocalGpuEnabled();
	const qcEnabled = useQcVmafEnabled();
	const [preferredFlow] = useState(() =>
		path === "/vod/new" ? preference(VOD_FLOW_COOKIE) : undefined,
	);
	if (path === "/" || /^\/verification(?:\/[^/]+)?$/.test(path))
		return <Dashboard />;
	if (path === "/vod/jobs") return <Jobs />;
	if (
		path === "/storage" ||
		path === "/vod/intake" ||
		(path === "/vod/new" && url.searchParams.has("demoSource"))
	)
		return <StorageScreens url={url} />;
	if (path === "/vod/compare") return <CompareOutputs />;
	if (path === "/encoding-experiments") return <Experiments />;
	if (path === "/vod/new") {
		const from = url.searchParams.get("from");
		const presetName = url.searchParams.get("preset") ?? undefined;
		// As in the app: the URL decides, then the flow last chosen in this browser.
		const flow = !["preset", "deliveryPreset", "userPreset", "editPreset"].some(
			(key) => url.searchParams.has(key),
		)
			? resolveVodFlow(url.searchParams.get("flow"), preferredFlow)
			: undefined;
		return from ? (
			<CopyVodJob source={from} submitLabel={text.createJob} />
		) : (
			<VodWizard
				flow={flow}
				replaceFlowHref={(href) =>
					replaceDemoBrowseUrl(demoHref(href), window.history.state)
				}
				presetName={presetName}
				userPresetId={url.searchParams.get("userPreset") ?? undefined}
				deliveryPresetId={url.searchParams.get("deliveryPreset") ?? undefined}
				editPresetId={url.searchParams.get("editPreset") ?? undefined}
				submitLabel={text.createJob}
			/>
		);
	}
	const job = /^\/vod\/jobs\/([^/]+)$/.exec(path);
	if (job?.[1]) return <Job id={job[1]} />;
	if (path === "/presets" || path === "/templates")
		return <Samples url={url} />;
	if (
		/^\/live\/(?:analyses(?:\/[^/]+)?|[^/]+\/runs\/[^/]+\/(?:metrics|moq))$/.test(
			path,
		)
	)
		return <LiveExtra url={url} />;
	if (path === "/live") return <Channels />;
	if (path === "/live/feeders") return <Feeders />;
	const feeder = /^\/live\/feeders\/([^/]+)$/.exec(path);
	if (feeder?.[1]) return <Feeder id={feeder[1]} />;
	if (path === "/live/new") {
		const preset =
			!url.searchParams.has("from") &&
			url.searchParams.get("mode") !== "aisa-preview" &&
			url.searchParams.getAll("preset").length === 1
				? parseLivePreset(url.searchParams.get("preset"))
				: undefined;
		return (
			<LiveWizard
				demo
				key={route}
				initialPreset={preset}
				replacePresetHrefAction={(href) =>
					replaceDemoBrowseUrl(demoHref(href), window.history.state)
				}
				initialOutputPrefix={
					isStorageLivePreset(preset) ? "live/sample" : undefined
				}
				initialRelayPrefix={
					preset === "mediapackage-v1" ? "live/sample" : undefined
				}
				duplicateFrom={url.searchParams.get("from") ?? undefined}
				submitLabel={text.createChannel}
			/>
		);
	}
	const channel = /^\/live\/([^/]+)$/.exec(path);
	if (channel?.[1])
		return <Channel id={channel[1]} search={url.searchParams} />;
	if (!qcEnabled && (path === "/qc" || path.startsWith("/qc/"))) {
		return (
			<section className="mx-auto max-w-3xl space-y-3 py-8">
				<h1 className="font-semibold text-2xl text-zinc-100">
					{locale === "ja" ? "QC / VMAF は無効です" : "QC / VMAF is disabled"}
				</h1>
				<a
					className="text-emerald-400 underline"
					href="#/demo/settings/features"
				>
					{locale === "ja" ? "機能設定を開く" : "Open feature settings"}
				</a>
			</section>
		);
	}
	if (path === "/qc") return <QualityLab key={String(gpu)} />;
	if (path === "/qc/files") return <FileQc />;
	if (path === "/qc/profiles") return <FileQcProfiles />;
	const file = /^\/qc\/files\/([^/]+)$/.exec(path);
	if (file?.[1]) return <FileQcDetail id={file[1]} />;
	if (path === "/qc/compare") return <QualityComparison />;
	const report = /^\/qc\/([^/]+)$/.exec(path);
	if (report?.[1]) return <QualityReport id={report[1]} />;
	if (
		[
			"/settings/watch-folders",
			"/settings/live",
			"/settings/webhooks",
		].includes(path)
	)
		return <Settings url={url} />;
	if (path === "/settings" || path.startsWith("/settings/"))
		return <Admin url={url} />;
	if (path === "/library" || path.startsWith("/library/"))
		return <Library url={url} />;
	return <DemoScope />;
}

class ScreenBoundary extends Component<
	{ children: ReactNode; locale: SiteLocale },
	{ failed: boolean }
> {
	state = { failed: false };
	static getDerivedStateFromError() {
		return { failed: true };
	}
	componentDidCatch(error: Error, info: ErrorInfo) {
		console.error(error, info);
	}
	render() {
		const text = DEMO_TEXT[this.props.locale];
		return this.state.failed ? (
			<div role="alert" className="space-y-3 py-8">
				<p>{text.screenError}</p>
				<a className="text-emerald-400 underline" href="#/demo">
					{text.returnDashboard}
				</a>
			</div>
		) : (
			this.props.children
		);
	}
}

export default function DemoApp({ locale }: { locale: SiteLocale }) {
	const { route, revision } = useDemoNavigation();
	const [theme] = useState(() => resolveTheme(preference(THEME_COOKIE)));
	const text = DEMO_TEXT[locale];
	const messages = useMemo(() => {
		const app = messagesFor(locale);
		return {
			...app,
			startup: {
				...app.startup,
				explainer:
					locale === "ja"
						? "デモでは起動プローブのサンプルだけをリージョン別に集計します。"
						: "The demo groups sample probe times by region. Regular broadcasts are excluded.",
				empty:
					locale === "ja"
						? "起動プローブを実行すると、ここに集計結果が表示されます。"
						: "Run a startup probe to see results here.",
				probeDestinationExplainer:
					locale === "ja"
						? "サンプルの保存先を指定します。実際のストレージには接続しません。"
						: "Select a sample destination. The demo never connects to storage.",
				verifyingDelete: locale === "ja" ? "確認中…" : "Checking…",
				deleteVerified:
					locale === "ja"
						? "サンプルの出力先を保存しました。"
						: "Sample destination saved.",
				runProbesExplainer:
					locale === "ja"
						? "各プローブの起動時間は一律14秒の例です。エンコーダーは起動せず、料金は発生しません。"
						: "Each simulated probe uses a 14-second startup time. No charges apply and no encoder starts.",
				worstCaseLine:
					locale === "ja"
						? "実環境で全件が打ち切り期限に達した場合の試算は {count} 本 × {perProbe} 分で計 {minutes} 分です。"
						: "Illustrative runtime if every probe reaches the cutoff in a real environment is {count} × {perProbe} min, or {minutes} min in total.",
				acknowledgeWorstCase:
					locale === "ja"
						? "試算の内容を確認しました。"
						: "I understand the example.",
			},
			watch: {
				...app.watch,
				awsCharge:
					locale === "ja"
						? "承認した設定でデモジョブを作成します。料金は発生しません。"
						: "Resume with the approved settings. Demo jobs are free.",
				reArmCost:
					locale === "ja"
						? "{bucket}/{key} を {preset} で再度シミュレートします。"
						: "Simulate {bucket}/{key} again with {preset}.",
			},
			settings: {
				...app.settings,
				leaveTheValueBlankAndBitmovin:
					locale === "ja"
						? "値は空欄でお試しください。架空のキーを発行します。"
						: "Leave the value blank to generate a demo key.",
			},
			settingsForms: {
				...app.settingsForms,
				leaveTheValueBlankAndBitmovinGenerates:
					locale === "ja"
						? "デモ用の架空のキーです。割り当てを解除してから削除できます。"
						: "These are simulated keys. Unassign a key before deleting it.",
				mustBeGloballyUniqueAndUnguessableBlank:
					locale === "ja"
						? "実際のキーは入力しないでください。"
						: "Do not enter a real key.",
			},
			qc: { ...app.qc, comparisonUnknown: text.sampleConditions },
		};
	}, [locale, text]);
	const [notice, setNotice] = useState("");
	const runtime = installDemoTransport();
	const flags = useSyncExternalStore(
		runtime.subscribe,
		runtime.flags,
		runtime.flags,
	);
	useLayoutEffect(() => {
		// The URL selects the static document and its GUI language, including on refresh.
		try {
			persistLocale(locale);
		} catch {
			/* The URL remains authoritative when preference cookies are unavailable. */
		}
		document.documentElement.dataset.theme = theme;
		document.documentElement.lang = locale;
		document.title = DEMO_TEXT[locale].title;
		return () => {
			document.documentElement.dataset.theme = "paper";
			document.documentElement.lang = locale;
			document.title = SITE_METADATA[locale].title;
		};
	}, [locale, theme]);
	useEffect(() => {
		window.scrollTo(0, 0);
		setNotice("");
	}, [revision]);
	useEffect(() => {
		const limitation = (event: Event) => {
			if (event instanceof CustomEvent && typeof event.detail === "string")
				setNotice(locale === "ja" ? DEMO_TEXT.ja.limitation : event.detail);
		};
		window.addEventListener(DEMO_LIMITATION_EVENT, limitation);
		return () => window.removeEventListener(DEMO_LIMITATION_EVENT, limitation);
	}, [locale]);
	useEffect(() => {
		const download = async (event: MouseEvent) => {
			const anchor =
				event.target instanceof Element ? event.target.closest("a") : null;
			if (!anchor) return;
			const url = new URL(anchor.href, window.location.href);
			if (url.protocol !== "blob:" && url.origin !== window.location.origin) {
				event.preventDefault();
				setNotice(text.externalLink);
				return;
			}
			if (
				url.origin === window.location.origin &&
				/^\/(?:settings|vod|storage|qc|live|library|presets|templates|encoding-experiments)(?:\/|$)/.test(
					url.pathname,
				)
			) {
				event.preventDefault();
				window.location.hash = demoHref(url.pathname + url.search);
				return;
			}
			if (
				url.origin === window.location.origin &&
				url.pathname === window.location.pathname &&
				url.hash.startsWith("#") &&
				!url.hash.startsWith("#/demo")
			) {
				const target = document.getElementById(url.hash.slice(1));
				if (target) {
					event.preventDefault();
					target.scrollIntoView();
					target.focus({ preventScroll: true });
					return;
				}
			}
			if (
				url.origin !== window.location.origin ||
				!url.pathname.startsWith("/api/")
			)
				return;
			event.preventDefault();
			try {
				const response = await fetch(url.href);
				if (!response.ok) throw new Error(DEMO_TEXT[locale].downloadError);
				const objectUrl = URL.createObjectURL(await response.blob());
				const link = document.createElement("a");
				link.href = objectUrl;
				link.download =
					url.searchParams.get("format") === "csv"
						? "demo-report.csv"
						: "demo-report.json";
				link.click();
				setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
			} catch {
				setNotice(DEMO_TEXT[locale].downloadError);
			}
		};
		document.addEventListener("click", download);
		document.addEventListener("auxclick", download);
		return () => {
			document.removeEventListener("click", download);
			document.removeEventListener("auxclick", download);
		};
	}, [locale, text]);
	return (
		<LocaleProvider locale={locale} messages={messages}>
			<FeatureFlagsProvider
				flags={{ ...DEFAULT_FEATURE_FLAGS, qcVmaf: flags.qcVmaf }}
				localGpuEnabled={flags.gpu}
				encodingExperiments
			>
				<ThemeProvider initialTheme={theme}>
					<Providers organizationId={DEMO_ORGANIZATION_ID}>
						<div className="demo-workspace min-h-screen bg-zinc-950 text-zinc-200 antialiased">
							<div className="demo-banner">
								<p>
									<strong>{text.bannerTitle}</strong> {text.bannerBody}
								</p>
								<div className="demo-banner-actions">
									<fieldset className="demo-mode">
										<legend className="sr-only">{text.mode}</legend>
										{[true, false].map((gpu) => (
											<label key={String(gpu)}>
												<input
													className="sr-only"
													type="radio"
													name="demo-mode"
													value={gpu ? "gpu" : "cpu"}
													checked={flags.gpu === gpu}
													onChange={() => runtime.setFlags({ gpu })}
												/>
												<span>{gpu ? text.gpu : text.cpu}</span>
											</label>
										))}
									</fieldset>
									<details>
										<summary>{text.limitsLabel}</summary>
										<p className="demo-limits">{text.limitsBody}</p>
									</details>
									<button type="button" onClick={restartDemo}>
										{text.reset}
									</button>
									<a href={localePath(locale)}>{text.about}</a>
								</div>
							</div>
							{notice ? (
								<p role="status" className="demo-notice">
									{notice}
								</p>
							) : null}
							<AppShell>
								<ScreenBoundary key={revision} locale={locale}>
									<Suspense
										fallback={
											<p role="status" className="py-8">
												{text.loading}
											</p>
										}
									>
										<Screen route={route} />
									</Suspense>
								</ScreenBoundary>
							</AppShell>
						</div>
					</Providers>
				</ThemeProvider>
			</FeatureFlagsProvider>
		</LocaleProvider>
	);
}
