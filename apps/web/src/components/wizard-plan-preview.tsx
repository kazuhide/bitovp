"use client";

import type { CompiledOperation, PlanIssue } from "@bitovp/core";
import { type ReactNode, type Ref, useEffect, useRef } from "react";
import { CopyButton } from "@/components/copy-button";
import { OpPayloadPopover } from "@/components/op-payload-popover";
import { Badge } from "@/components/ui/badge";
import { useT } from "@/lib/i18n/context";
import { cn } from "@/lib/utils";

const tabLabels = {
	yaml: "wizard.templateYaml",
	json: "wizard.planJson",
	ops: "ui.operations",
} as const;

type PreviewTab = keyof typeof tabLabels;

export function WizardPlanIssues({
	issues,
	formatIssue,
}: {
	issues: readonly PlanIssue[];
	formatIssue: (issue: PlanIssue) => string;
}) {
	if (issues.length === 0) return null;
	return (
		<ul aria-live="polite" className="space-y-1">
			{issues.map((issue, index) => (
				<li
					key={`${issue.code}:${issue.path}:${index}`}
					role="alert"
					className={
						issue.level === "error"
							? "wrap-anywhere text-red-400 text-xs"
							: "wrap-anywhere text-amber-400 text-xs"
					}
				>
					[{issue.code}] {formatIssue(issue)}
				</li>
			))}
		</ul>
	);
}

export type WizardNextInput = {
	label: string;
	stepLabel: string;
	sameStep: boolean;
	onSelect: () => void;
	summary?: ReactNode;
};

function NextInput({ next }: { next: WizardNextInput }) {
	const { t } = useT();
	return (
		<div className="min-w-0 space-y-3 border-zinc-800 border-t pt-3 text-sm">
			{next.summary}
			<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
				<span className="text-xs text-zinc-400">{t("wizardGuide.next")}</span>
				<span className="min-w-0 flex-1 wrap-anywhere text-zinc-200">
					{next.label}
				</span>
				<button
					type="button"
					onClick={next.onSelect}
					className="rounded font-medium text-emerald-400 text-xs underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-4"
				>
					{next.sameStep
						? t("wizardGuide.go")
						: t("wizardGuide.open", { step: next.stepLabel })}
				</button>
			</div>
		</div>
	);
}

export function WizardPlanPreview<Tab extends PreviewTab>({
	kind,
	tabs,
	tab,
	onTabChange,
	document,
	emptyDocument,
	operations,
	blocked,
	diagnostics,
	nextInput,
	docked,
	hideHeading,
	previewRef,
}: {
	kind: "vod" | "live";
	tabs: readonly { id: Tab; disabled?: boolean; title?: string }[];
	tab: Tab;
	onTabChange: (tab: Tab) => void;
	document: string | null;
	emptyDocument?: string;
	operations?: readonly CompiledOperation[];
	blocked: boolean;
	diagnostics?: ReactNode;
	nextInput?: WizardNextInput;
	docked?: boolean;
	hideHeading?: boolean;
	previewRef?: Ref<HTMLElement>;
}) {
	const { t } = useT();
	const header = useRef<HTMLDivElement>(null);
	const guide = nextInput;
	const testIdPrefix = kind === "vod" ? "plan" : "live-plan";

	useEffect(() => {
		const preview = header.current?.parentElement;
		const wizard = preview?.closest("aside")?.parentElement;
		const page = wizard?.closest("main");
		if (!docked || !preview || !wizard || !page) return;
		let organization: Element | null = null;

		// Extend the document beneath the floated organization menu while
		// preserving the width of the form and the preview toolbar.
		const fitDocument = () => {
			const menuElement = page.querySelector("[data-organization-menu]");
			if (menuElement !== organization) {
				if (organization) observer?.unobserve(organization);
				organization = menuElement;
				if (organization) observer?.observe(organization);
			}
			const previewDocument = preview.querySelector("[data-plan-document]");
			let gutter = 0;
			if (
				organization &&
				previewDocument &&
				getComputedStyle(organization).float === "right"
			) {
				const menu = organization.getBoundingClientRect();
				if (previewDocument.getBoundingClientRect().top >= menu.bottom)
					gutter = Math.max(
						0,
						menu.right - wizard.getBoundingClientRect().right,
					);
			}
			preview.style.setProperty("--wizard-preview-gutter", `${gutter}px`);
		};

		const observer =
			typeof ResizeObserver === "undefined"
				? undefined
				: new ResizeObserver(fitDocument);
		observer?.observe(wizard);
		observer?.observe(preview);
		fitDocument();
		return () => observer?.disconnect();
	}, [docked]);

	const documentLayout = docked
		? "max-h-[calc(100dvh-8rem)] w-[calc(100%_+_var(--wizard-preview-gutter,0px))]"
		: "max-h-[min(52vh,36rem)]";
	const documentClass = `${documentLayout} min-h-0 min-w-0 overflow-auto rounded-md border border-zinc-800 bg-zinc-900 p-3`;

	return (
		<section
			ref={previewRef}
			tabIndex={previewRef ? -1 : undefined}
			data-testid={`${kind}-plan-preview`}
			className={cn(
				"flex min-w-0 flex-col gap-3",
				docked && "max-h-[calc(100dvh-6rem)]",
			)}
		>
			<div ref={header} className="flex shrink-0 flex-wrap items-center gap-2">
				{hideHeading ? null : (
					<h2 className="font-medium text-sm text-zinc-200">
						{t("wizard.planPreview")}
					</h2>
				)}
				{guide || !operations ? (
					<Badge>{t("wizardGuide.editing")}</Badge>
				) : blocked ? (
					<Badge tone="error">{t("wizard.blocked")}</Badge>
				) : (
					<Badge tone="ok">
						{t("wizardX.operationsCount", { count: operations.length })}
					</Badge>
				)}
				<div className="flex flex-wrap items-center gap-1 sm:ml-auto [&>button]:whitespace-nowrap">
					{tabs.map(({ id, disabled, title }) => (
						<button
							key={id}
							type="button"
							disabled={disabled}
							title={title}
							aria-pressed={tab === id}
							className={`rounded px-2 py-1 text-xs ${
								tab === id
									? "bg-zinc-800 text-zinc-100"
									: "text-zinc-500 hover:text-zinc-300"
							}`}
							onClick={() => onTabChange(id)}
						>
							{t(tabLabels[id])}
						</button>
					))}
					{document ? (
						<CopyButton value={document} label={t("wizard.copyPreview")} />
					) : null}
				</div>
			</div>
			{guide ? (
				<NextInput next={guide} />
			) : docked && diagnostics ? (
				<section
					aria-label={t("wizard.planValidation")}
					// biome-ignore lint/a11y/noNoninteractiveTabindex: Give keyboard users access to the independently scrolling diagnostics.
					tabIndex={0}
					className="max-h-[min(24dvh,12rem)] shrink-0 overflow-auto empty:hidden focus-visible:outline-2 focus-visible:outline-emerald-500 focus-visible:outline-offset-[-2px]"
				>
					{diagnostics}
				</section>
			) : (
				diagnostics
			)}
			{tab === "ops" ? (
				<div
					data-testid={`${testIdPrefix}-ops`}
					data-plan-document
					className={documentClass}
				>
					{operations?.length ? (
						<ol className="space-y-1">
							{operations.map((op, index) => (
								<li
									key={op.step}
									className="flex flex-wrap items-baseline gap-2 text-[11px] leading-relaxed"
								>
									<span className="w-6 shrink-0 text-right font-mono text-zinc-600">
										{index + 1}
									</span>
									<span className="min-w-0 wrap-anywhere font-mono text-zinc-300">
										{op.step}
									</span>
									<span className="ml-auto min-w-0 wrap-anywhere text-zinc-400">
										{kind === "vod" ? <OpPayloadPopover op={op} /> : op.kind}
									</span>
								</li>
							))}
						</ol>
					) : (
						<p className="text-[11px] text-zinc-500">
							{t(
								operations
									? "ui.fixValidationErrorsToCompile"
									: "ui.completeTheRequiredFields",
							)}
						</p>
					)}
				</div>
			) : (
				<pre
					data-testid={`${testIdPrefix}-${tab}`}
					data-plan-document
					className={`${documentClass} text-[11px] text-zinc-300 leading-relaxed`}
				>
					{document ?? emptyDocument ?? t("ui.completeTheRequiredFields")}
				</pre>
			)}
		</section>
	);
}
