"use client";
import { FileUp, X } from "lucide-react";
import { useId, useMemo, useRef } from "react";
import { Button } from "@/components/ui/button";
import { InfoHint } from "@/components/ui/info-hint";
import { SelectNative } from "@/components/ui/input";
import { qcTranslationLanguages } from "@/lib/file-qc-translation";
import { useT } from "@/lib/i18n/context";
import { LocalTranslationButton } from "./local-translation";
import { subtitleCopy } from "./subtitle-copy";
import type { TextLimits } from "./subtitle-diagnostics";
import { subtitleAccept } from "./subtitle-formats";
import type { SpeechFile } from "./use-subtitle-speech";

export function SubtitleSelect<T extends string | number>({
	label,
	hint,
	value,
	choices,
	change,
}: {
	label: string;
	hint: string;
	value: T;
	choices: readonly { key: T; text: string }[];
	change: (item: T) => void;
}) {
	const id = useId();
	return (
		<div className="min-w-0 text-xs text-zinc-300">
			<div className="mb-1 flex items-center gap-1">
				<label htmlFor={id}>{label}</label>
				<InfoHint text={hint} labelFor={label} />
			</div>
			<SelectNative
				id={id}
				value={value}
				className="h-8 py-0 text-sm tabular-nums"
				onChange={(event) => {
					const choice = choices.find(
						(item) => String(item.key) === event.target.value,
					);
					if (choice) change(choice.key);
				}}
			>
				{choices.map(({ key, text }) => (
					<option key={key} value={key}>
						{text}
					</option>
				))}
			</SelectNative>
		</div>
	);
}

const values = (numbers: number[]) =>
	numbers.map((key) => ({ key, text: String(key) }));

export function TextSettings({
	limits,
	change,
}: {
	limits: TextLimits;
	change: (value: TextLimits) => void;
}) {
	const copy = subtitleCopy(useT().locale);
	return (
		<div className="@container mt-2">
			<div className="grid @md:grid-cols-2 gap-2">
				<SubtitleSelect
					label={copy.minGapMs}
					hint={copy.gapHint}
					value={limits.minGapMs}
					choices={values([
						0, 40, 50, 67, 80, 83, 84, 100, 125, 150, 200, 250, 500,
					])}
					change={(minGapMs) => change({ ...limits, minGapMs })}
				/>
				<SubtitleSelect
					label={copy.maxHoldMs}
					hint={copy.holdHint}
					value={limits.maxHoldMs}
					choices={values([
						3000, 4000, 5000, 6000, 7000, 8000, 9000, 10000, 12000, 15000,
					])}
					change={(maxHoldMs) => change({ ...limits, maxHoldMs })}
				/>
			</div>
		</div>
	);
}

function Picker({
	title,
	hint,
	input,
	media = false,
}: {
	title: string;
	hint: string;
	input: SpeechFile["audio"] | SpeechFile["speech"];
	media?: boolean;
}) {
	const copy = subtitleCopy(useT().locale);
	const field = useRef<HTMLInputElement>(null);
	const open = useRef<HTMLButtonElement>(null);
	return (
		<div className="min-w-0 text-xs text-zinc-300">
			<div className="flex flex-wrap items-center gap-1">
				<input
					type="file"
					hidden
					ref={field}
					aria-label={title}
					accept={
						media
							? "audio/*,video/*,.wav,.m4a,.mp4,.mp3,.webm,.ogg,.flac"
							: `${subtitleAccept},.json,application/json`
					}
					onChange={(event) => {
						const file = event.target.files?.[0];
						event.target.value = "";
						if (file) input.choose(file);
					}}
				/>
				<Button
					ref={open}
					type="button"
					size="sm"
					variant="secondary"
					onClick={() => field.current?.click()}
				>
					<FileUp size={14} aria-hidden />
					{title}
				</Button>
				<InfoHint text={hint} labelFor={title} />
				{input.status !== "none" ? (
					<Button
						size="icon"
						type="button"
						variant="ghost"
						aria-label={`${copy.remove} ${title}`}
						onClick={() => {
							input.choose(null);
							open.current?.focus();
						}}
					>
						<X size={14} aria-hidden />
					</Button>
				) : null}
			</div>
			{input.name ? (
				<bdi className="wrap-anywhere mt-1 block">{input.name}</bdi>
			) : null}
			{input.status === "pending" ? (
				<span role="status" className="text-sky-300">
					{copy.pending} {media ? `${input.progress}%` : null}
				</span>
			) : null}
			{input.status === "failed" ? (
				<p role="alert" className="mt-1 text-amber-300">
					{media ? copy.audioFailed : copy.invalid}
				</p>
			) : null}
		</div>
	);
}

const targets = Object.keys(qcTranslationLanguages);

function Translation({ file }: { file: SpeechFile }) {
	const { locale } = useT();
	const copy = subtitleCopy(locale);
	const names = useMemo(
		() => new Intl.DisplayNames(locale, { type: "language" }),
		[locale],
	);
	const data = file.speech.data;
	const selector = (
		<SubtitleSelect
			label={copy.language}
			hint={copy.languageHint}
			value={file.language}
			choices={targets.map((key) => ({ key, text: names.of(key) ?? key }))}
			change={file.setLanguage}
		/>
	);
	const segments = useMemo(
		() => data?.cues.map(({ number, text }) => ({ number, text })) ?? [],
		[data],
	);
	return (
		<>
			<Picker
				input={file.reference}
				title={copy.reference}
				hint={copy.referenceHint}
			/>
			{file.report?.status.reference === "mismatch" ? (
				<p role="alert" className="text-amber-300 text-xs">
					{copy.mismatch}
				</p>
			) : null}
			{file.jobId && data && file.reference.status === "none" ? (
				file.report?.model ? (
					<>
						{selector}
						<div className="flex flex-wrap items-center gap-2 text-xs text-zinc-300">
							<bdi className="wrap-anywhere">{file.report.model}</bdi>
							<Button
								variant="secondary"
								size="sm"
								type="button"
								onClick={() => file.setModelResult(null)}
							>
								{copy.removeModel}
							</Button>
						</div>
					</>
				) : (
					<LocalTranslationButton
						key={file.language}
						jobId={file.jobId}
						segments={segments}
						targetLanguage={file.language}
						onResult={file.setModelResult}
					>
						{selector}
					</LocalTranslationButton>
				)
			) : null}
		</>
	);
}

export function SpeechSettings({ file }: { file: SpeechFile }) {
	const copy = subtitleCopy(useT().locale);
	return (
		<div className="@container">
			<div className="grid @2xl:grid-cols-3 @md:grid-cols-2 items-end gap-x-3 gap-y-2">
				<Picker
					input={file.speech}
					title={copy.transcript}
					hint={copy.transcriptHint}
				/>
				<Picker
					input={file.audio}
					title={copy.audio}
					hint={copy.audioHint}
					media
				/>
				{file.speech.data ? (
					<SubtitleSelect
						label={copy.comparison}
						hint={copy.comparisonHint}
						choices={
							[
								{ key: "same", text: copy.same },
								{ key: "translation", text: copy.translation },
							] as const
						}
						value={file.selected}
						change={file.chooseMode}
					/>
				) : null}
				{file.selected === "translation" ? (
					file.speech.data?.cues.every((item) => item.translation) &&
					file.reference.status === "none" &&
					!file.report?.model ? (
						<details className="col-span-full">
							<summary className="cursor-pointer py-1 text-xs text-zinc-200 focus-visible:outline-2 focus-visible:outline-emerald-300">
								{copy.reference} · {copy.embedded}
							</summary>
							<div className="grid @2xl:grid-cols-3 @md:grid-cols-2 items-end gap-x-3 gap-y-2">
								<Translation file={file} />
							</div>
						</details>
					) : (
						<Translation file={file} />
					)
				) : null}
			</div>
		</div>
	);
}

export function TimingLimits({ file }: { file: SpeechFile }) {
	const copy = subtitleCopy(useT().locale);
	return (
		<>
			{(["startMs", "endMs"] as const).map((key) => (
				<SubtitleSelect
					key={key}
					label={copy[key]}
					hint={copy.limitsHint}
					value={file.limits[key]}
					choices={values([
						0, 40, 80, 100, 150, 200, 250, 300, 400, 500, 600, 750, 1000, 1500,
						2000, 3000,
					])}
					change={(amount) => file.setLimits({ ...file.limits, [key]: amount })}
				/>
			))}
		</>
	);
}
