import { renderToStaticMarkup } from "react-dom/server";
import { localePath, type SiteLocale } from "../site-config";
import { SiteFooter, SiteHeader } from "../site-layout";
import { type GuideChapter, headingPhrases } from "./content";
import { type GuideChapterId, guidePath } from "./routes";

const labels = {
	en: {
		title: "User guide",
		home: "Home",
		skip: "Skip to content",
		chapters: "Chapters",
		contents: "On this page",
		previous: "Previous chapter",
		next: "Next chapter",
		intro:
			"Instructions for configuring and running VOD and Live encodings, checking output, and managing the application.",
		start:
			"Start with installation and first-run setup: create an administrator, connect Bitmovin and storage, then run your first encoding. If the app is already installed, the same chapter explains where to continue.",
		startLink: "Installation and first run",
		groups: [
			{ first: 1, title: "Getting started" },
			{ first: 4, title: "VOD encoding" },
			{ first: 7, title: "Live encoding" },
			{ first: 11, title: "Quality and usage" },
			{ first: 13, title: "Content and administration" },
			{ first: 17, title: "Troubleshooting and reference" },
		],
	},
	ja: {
		title: "ユーザーガイド",
		home: "ホーム",
		skip: "本文へ移動",
		chapters: "章の目次",
		contents: "この章の項目",
		previous: "前の章",
		next: "次の章",
		intro:
			"VOD と Live のエンコード設定、ジョブの実行、出力の確認、アプリの管理について説明します。",
		start:
			"初めて使う方は「導入と初回設定」を開いてください。インストール、管理者の作成、Bitmovin とストレージへの接続、最初のエンコードの順に説明します。導入済みの環境に接続する手順もこの章にあります。",
		startLink: "導入と初回設定",
		groups: [
			{ first: 1, title: "導入と基本操作" },
			{ first: 4, title: "VOD エンコード" },
			{ first: 7, title: "Live・疑似ライブ" },
			{ first: 11, title: "品質管理と利用状況" },
			{ first: 13, title: "コンテンツ・自動化" },
			{ first: 15, title: "管理設定・トラブル解決" },
		],
	},
};

const BODY_SLOT = '<div class="guide-prose" id="guide-content"></div>';

function ChapterLinks({
	chapters,
	locale,
	current,
	label,
}: {
	chapters: GuideChapter[];
	locale: SiteLocale;
	current?: GuideChapterId;
	label?: string;
}) {
	return (
		<ol start={chapters[0]?.number} aria-label={label}>
			{chapters.map((chapter) => (
				<li key={chapter.id}>
					<a
						href={guidePath(locale, chapter.id)}
						aria-current={current === chapter.id ? "page" : undefined}
					>
						{chapter.title}
					</a>
				</li>
			))}
		</ol>
	);
}

function SectionLinks({
	chapter,
	locale,
}: {
	chapter: GuideChapter;
	locale: SiteLocale;
}) {
	return (
		<ul>
			{chapter.headings
				.filter((heading) => heading.level === 2)
				.map((heading) => (
					<li key={heading.id}>
						<a href={`#${heading.id}`}>
							{locale === "ja"
								? headingPhrases(heading.title).map((part, i) => (
										<span key={`${heading.id}-${i}`}>{part}</span>
									))
								: heading.title}
						</a>
					</li>
				))}
		</ul>
	);
}

export function renderGuidePage(
	locale: SiteLocale,
	chapters: GuideChapter[],
	id?: GuideChapterId,
) {
	const copy = labels[locale];
	const chapter = id
		? chapters.find((candidate) => candidate.id === id)
		: undefined;
	if (id && !chapter) throw new Error(`Unknown guide chapter: ${id}`);
	const directoryOnly = locale === "ja" && !chapter;
	const index = chapter ? chapters.indexOf(chapter) : -1;
	const previous = chapters[index - 1];
	const next = chapters[index + 1];
	const groups = copy.groups.map(({ first, title }, i) => {
		const end = copy.groups[i + 1]?.first ?? chapters.length + 1;
		return { title, items: chapters.slice(first - 1, end - 1) };
	});
	const chapterLinks =
		locale === "ja" ? (
			groups.map(({ title, items }) => (
				<div className="guide-chapter-group" key={title}>
					<p>{title}</p>
					<ChapterLinks
						chapters={items}
						locale={locale}
						current={id}
						label={title}
					/>
				</div>
			))
		) : (
			<ChapterLinks chapters={chapters} locale={locale} current={id} />
		);
	const html = renderToStaticMarkup(
		<div className="site-landing site-guide" lang={locale}>
			<a className="landing-skip" href="#guide-main">
				{copy.skip}
			</a>
			<SiteHeader locale={locale} guideChapter={id ?? null} />
			<div
				className={
					directoryOnly
						? "landing-container guide-layout guide-index"
						: "landing-container guide-layout"
				}
			>
				{!directoryOnly && (
					<aside className="guide-sidebar">
						<nav aria-label={copy.chapters}>
							<a className="guide-index-link" href={guidePath(locale)}>
								{copy.title}
							</a>
							{chapterLinks}
						</nav>
					</aside>
				)}
				<main id="guide-main" className="guide-main" tabIndex={-1}>
					<nav
						aria-label={locale === "ja" ? "現在の位置" : "Breadcrumb"}
						className="guide-breadcrumb"
					>
						<ol>
							<li>
								<a href={localePath(locale)}>{copy.home}</a>
							</li>
							<li>
								{chapter ? (
									<a href={guidePath(locale)}>{copy.title}</a>
								) : (
									<span aria-current="page">{copy.title}</span>
								)}
							</li>
							{chapter ? (
								<li>
									<span aria-current="page">{chapter.title}</span>
								</li>
							) : null}
						</ol>
					</nav>
					{!directoryOnly && (
						<details className="guide-mobile-chapters">
							<summary>{copy.chapters}</summary>
							<nav aria-label={copy.chapters}>{chapterLinks}</nav>
						</details>
					)}
					<header className="guide-title">
						{chapter ? (
							<p>
								{locale === "ja"
									? `第${chapter.number}章`
									: `Chapter ${chapter.number}`}
							</p>
						) : null}
						<h1>{chapter?.title ?? copy.title}</h1>
						{!chapter ? (
							<>
								<p>{copy.intro}</p>
								<p>{copy.start}</p>
								<a
									className="landing-button guide-start-link"
									href={guidePath(locale, "getting-started")}
								>
									{copy.startLink}
								</a>
							</>
						) : null}
					</header>
					{chapter ? (
						<>
							<details className="guide-inline-toc">
								<summary>{copy.contents}</summary>
								<nav aria-label={copy.contents}>
									<SectionLinks chapter={chapter} locale={locale} />
								</nav>
							</details>
							<div className="guide-prose" id="guide-content" />
							<nav
								className="guide-pagination"
								aria-label={locale === "ja" ? "前後の章" : "Chapter navigation"}
							>
								{previous ? (
									<a href={guidePath(locale, previous.id)}>
										<span>{copy.previous}</span>
										{previous.title}
									</a>
								) : (
									<span />
								)}
								{next ? (
									<a href={guidePath(locale, next.id)}>
										<span>{copy.next}</span>
										{next.title}
									</a>
								) : (
									<span />
								)}
							</nav>
						</>
					) : (
						<div className="guide-directory">
							{groups.map(({ title, items }, i) => (
								<section key={title} aria-labelledby={`group-${i}`}>
									<h2 id={`group-${i}`}>{title}</h2>
									<ChapterLinks chapters={items} locale={locale} />
								</section>
							))}
						</div>
					)}
				</main>
				{chapter ? (
					<aside className="guide-page-toc">
						<nav aria-label={copy.contents}>
							<h2>{copy.contents}</h2>
							<SectionLinks chapter={chapter} locale={locale} />
						</nav>
					</aside>
				) : null}
			</div>
			<SiteFooter locale={locale} />
		</div>,
	);
	if (!chapter) return html;
	if (!html.includes(BODY_SLOT))
		throw new Error("The static guide content slot is missing");
	// Only build-time Markdown output is inserted; raw HTML is disabled in its parser.
	return html.replace(
		BODY_SLOT,
		() => `<div class="guide-prose" id="guide-content">${chapter.html}</div>`,
	);
}
