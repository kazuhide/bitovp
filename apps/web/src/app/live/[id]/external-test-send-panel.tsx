"use client";

import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { HelpOverlay } from "@/components/ui/help-overlay";
import { SelectNative, Textarea } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";
import type { SendOption } from "./current-send-target";
import { Disclosure } from "./disclosure";
import { GuardedCopy } from "./guarded-copy";
import {
	type Shell,
	type Signal,
	sendDestination,
	type Target,
	testSendCommand,
} from "./test-send-commands";

export type Assistance = {
	options: SendOption[];
	signal: Signal | null;
	cpuOnly: boolean;
	fixed: boolean;
	connected: boolean;
	current: () => boolean;
};

function Command({
	value,
	label,
	current,
}: {
	value: string;
	label: string;
	current: () => boolean;
}) {
	return (
		<div className="space-y-2">
			<Textarea
				aria-label={label}
				className="min-h-24 font-mono text-xs"
				value={value}
				readOnly
				spellCheck={false}
				onFocus={(e) => e.currentTarget.select()}
			/>
			<GuardedCopy key={value} value={value} label={label} current={current} />
		</div>
	);
}

function TestSignal({
	target,
	signal,
	current,
}: {
	target: Target;
	signal: Signal;
	current: () => boolean;
}) {
	const { t } = useT();
	const uid = useId();
	const [shell, setShell] = useState<Shell | "">("");
	const [pattern, setPattern] = useState(signal.pattern);
	const [seconds, setSeconds] = useState(signal.seconds);
	const command =
		shell && testSendCommand(target, { ...signal, pattern, seconds }, shell);
	return (
		<div className="space-y-3">
			<div className="grid min-w-0 gap-2 sm:grid-cols-2 lg:grid-cols-3">
				<Field
					label={t("liveSend.shell")}
					help={t("liveSend.software")}
					htmlFor={`${uid}-shell`}
				>
					<SelectNative
						id={`${uid}-shell`}
						value={shell}
						onChange={(e) => setShell(e.target.value as Shell)}
					>
						<option value="">{t("liveSend.chooseShell")}</option>
						<option value="bash">{t("liveSend.bash")}</option>
						<option value="zsh">{t("liveSend.zsh")}</option>
						<option value="powershell">{t("liveSend.ps")}</option>
						<option value="powershell71">{t("liveSend.ps71")}</option>
						<option value="cmd">{t("liveSend.commandPrompt")}</option>
					</SelectNative>
				</Field>
				<Field
					label={t("liveSend.pattern")}
					help={
						<>
							<p>
								{t("liveSend.spec", {
									width: signal.width,
									height: signal.height,
									fps: signal.fps,
									kbps: signal.videoKbps,
								})}
							</p>
							{pattern === "testsrc" ? <p>{t("liveSend.clock")}</p> : null}
						</>
					}
					htmlFor={`${uid}-pattern`}
				>
					<SelectNative
						id={`${uid}-pattern`}
						value={pattern}
						onChange={(e) => setPattern(e.target.value as Signal["pattern"])}
					>
						<option value="testsrc2">{t("liveSend.moving")}</option>
						<option value="testsrc">{t("liveSend.elapsed")}</option>
						<option value="smptebars">{t("liveSend.bars")}</option>
					</SelectNative>
				</Field>
				<Field label={t("liveSend.duration")} htmlFor={`${uid}-duration`}>
					<SelectNative
						id={`${uid}-duration`}
						value={seconds}
						onChange={(e) =>
							setSeconds(Number(e.target.value) as Signal["seconds"])
						}
					>
						{[120, 300, 720].map((n) => (
							<option key={n} value={n}>
								{t("liveSend.seconds", { n })}
							</option>
						))}
					</SelectNative>
				</Field>
			</div>
			<p className="text-amber-200">{t("liveSend.end", { n: seconds })}</p>
			{command &&
				(command.state === "ready" ? (
					<>
						{command.needs !== "none" ? (
							<p>
								{t(
									command.needs === "passphrase"
										? "liveSend.phraseTemplate"
										: "liveSend.keyTemplate",
								)}
							</p>
						) : null}
						<Command
							value={command.ffmpegTemplate}
							label={t(
								command.needs === "none"
									? "liveSend.copyCommand"
									: "liveSend.copyTemplate",
							)}
							current={current}
						/>
						{command.terminalCommand ? (
							<>
								<p>{t("liveSend.prompt")}</p>
								<p className="text-xs text-amber-200">
									{t("liveSend.terminalWarning")}
								</p>
								<Command
									value={command.terminalCommand}
									label={t("liveSend.copyPrompt")}
									current={current}
								/>
							</>
						) : null}
					</>
				) : (
					<p role="status">{t(command.reasonKey)}</p>
				))}
		</div>
	);
}

function Instructions({
	target,
	signal,
	current,
}: {
	target: Target;
	signal: Signal | null;
	current: () => boolean;
}) {
	const { t } = useT();
	const destination = sendDestination(target);
	if (!destination) return <p role="status">{t("liveSend.invalid")}</p>;
	return (
		<>
			<p>{t("liveSend.obsService")}</p>
			{target.kind === "srt" ? (
				<>
					<p>{t("liveSend.obsSrt")}</p>
					{destination.needs === "passphrase" ? (
						<p className="text-amber-200">{t("liveSend.obsPhrase")}</p>
					) : null}
					<Command
						value={destination.url}
						label={t(
							destination.needs === "none"
								? "liveSend.copySrt"
								: "liveSend.copySrtTemplate",
						)}
						current={current}
					/>
				</>
			) : (
				<p>
					{t(
						target.kind === "rtmps-static"
							? "liveSend.obsStatic"
							: "liveSend.obsRtmp",
					)}
				</p>
			)}
			<Disclosure
				id="test-send-ffmpeg"
				label={t("liveSend.ffmpeg")}
				closeLabel={t("liveSend.hideFfmpeg")}
			>
				{signal ? (
					<TestSignal target={target} signal={signal} current={current} />
				) : (
					<p>{t("liveSend.signalUnknown")}</p>
				)}
			</Disclosure>
			<div className="flex flex-wrap items-center gap-2 border-zinc-800 border-t pt-2 text-zinc-300">
				<p className="min-w-0 flex-1 basis-56">{t("liveSend.stop")}</p>
				<Button
					type="button"
					variant="secondary"
					size="sm"
					onClick={() => document.getElementById("sec-actions")?.focus()}
				>
					{t("liveSend.stopActions")}
				</Button>
			</div>
		</>
	);
}

/** This component has no credential, full plan, key ID or API dependency. */
export function ExternalTestSendPanel({
	options,
	signal,
	cpuOnly,
	fixed,
	connected,
	current,
}: Assistance) {
	const { t } = useT();
	const id = useId();
	const [index, setIndex] = useState(0);
	const option = options[index];
	const push = options.some((o) => o.state === "ready");
	const ready = option?.state === "ready";
	if (!option) return null;
	const commonWait =
		!ready &&
		options.every(
			(o) => o.state !== "ready" && o.reasonKey === option.reasonKey,
		);
	return (
		<div className="space-y-2 text-sm text-zinc-300">
			{push && cpuOnly ? <p>{t("liveSend.cpu")}</p> : null}
			{push && connected ? (
				<p className="text-emerald-300">{t("liveSend.receiving")}</p>
			) : null}
			{!ready && commonWait ? <p role="status">{t(option.reasonKey)}</p> : null}
			{push || fixed || !commonWait ? (
				<Disclosure
					id="external-send"
					label={t("liveSend.open")}
					closeLabel={t("liveSend.close")}
				>
					<div className="space-y-2">
						{options.length > 1 ? (
							<Field
								label={t("liveSend.point")}
								htmlFor={id}
								help={t("liveSend.separate")}
							>
								<SelectNative
									id={id}
									value={index}
									onChange={(e) => setIndex(Number(e.target.value))}
								>
									{options.map((_, i) => (
										<option key={i} value={i}>
											{t("liveSend.pointN", { n: i + 1 })}
										</option>
									))}
								</SelectNative>
							</Field>
						) : null}
						{ready ? (
							<div className="flex items-center gap-1">
								<h4 className="font-medium text-zinc-100">
									{t("liveSend.obs")}
								</h4>
								<HelpOverlay labelFor={t("liveSend.obs")}>
									{t("liveSend.check")}
								</HelpOverlay>
							</div>
						) : null}
						{ready ? (
							<Instructions
								key={index}
								target={option.target}
								signal={signal}
								current={current}
							/>
						) : fixed ? (
							<p>{t("liveSend.preflight")}</p>
						) : (
							<p>{t(option.reasonKey)}</p>
						)}
					</div>
				</Disclosure>
			) : null}
		</div>
	);
}
