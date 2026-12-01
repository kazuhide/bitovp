"use client";

import { MPEG_AUDIO_CHANNEL_LAYOUTS } from "@bitovp/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useId, useRef, useState } from "react";
import { ColorConfigEditor } from "@/app/vod/new/rendition-editors";
import { Collapsible } from "@/app/vod/new/wizard-fields";
import { Button } from "@/components/ui/button";
import { Input, SelectNative, Textarea } from "@/components/ui/input";
import { ApiError, apiFetch } from "@/lib/api";
import type { SessionDto } from "@/lib/auth/dto";
import { SESSION_QUERY_KEY, useSession } from "@/lib/auth/use-session";
import {
	CREATE_SESSION_HEADER,
	canonicalCreateRequestJson,
} from "@/lib/creation-submission-contract";
import { useT } from "@/lib/i18n/context";
import {
	type CreateNativeCodec,
	createNativeCodecSchema,
	dtsXBitrates,
	dtsXManualLoudnessModes,
	h262InterlaceModes,
	h262Levels,
	h262Profile,
	type NativeCodecList,
	type NativeCodecReceipt,
	nativeCodecEncodingModes,
	nativeCodecKind,
	nativeCodecKinds,
	nativeCodecLabels,
	nativeCodecPixelFormats,
	nativeCodecTuningLimits,
	vorbisChannelLayouts,
	vp8ArnrTypes,
	vp8NoiseSensitivityModes,
	vp8Qualities,
} from "@/lib/native-codec-configurations";
import { draftIdentity } from "@/lib/wizard-draft";
import { NativeEncodingHeader, NativeLoadFailure } from "../native-encoding-ui";

const copy = {
	en: {
		account: "Bitmovin account",
		pickAccount: "Select account",
		name: "Name",
		codec: "Codec",
		bitrate: "Bitrate (bps)",
		targetBitrate: "Target bitrate (bps)",
		rateControl: "Rate control",
		crf: "Constant rate factor (CRF)",
		sarNumerator: "Pixel aspect ratio numerator",
		sarDenominator: "Pixel aspect ratio denominator",
		profile: "Profile",
		sampleRate: "Sampling rate (Hz)",
		frameRate: "Frame rate (fps)",
		width: "Width (px)",
		height: "Height (px)",
		qScale: "Quality scale",
		channelLayout: "Channel layout",
		mode: "DTS mode",
		ottLoudnessMode: "OTT loudness mode",
		detectLoudness: "Detect loudness",
		inputLoudness: "Specify input loudness",
		targetLoudness: "Set target loudness",
		lkfsValue: "Loudness (LKFS)",
		syncInterval: "Sync interval",
		encodingMode: "Encoding mode",
		pixelFormat: "Pixel format",
		noiseSensitivity: "Noise sensitivity",
		arnrType: "Alt-ref noise reduction type",
		expressAudio: "Express Audio",
		digitalSurround: "Digital Surround",
		automatic: "Automatic",
		encoderDefault: "Encoder default",
		create: "Create configuration",
		check: "Check provider",
		resume: "Resume creation",
		remove: "Remove",
		retryRemove: "Retry removal",
		cancel: "Cancel",
		confirm: "Confirm provider ID",
		noRows: "No configurations created here.",
		scopeChanged: "Earlier account scope",
		failed: "Action failed. Refresh the account and check the receipt.",
		removedSubmission:
			"The previous configuration was removed. Submit again to create it.",
		invalid: "Check the configuration fields.",
		unavailable: "Could not load codec configurations.",
		previous: "Previous",
		next: "Next",
		CREATING: "Creation pending",
		ACTIVE: "Active",
		DELETING: "Removal pending",
		REMOVED: "Removed",
		REJECTED: "Provider rejected creation",
	},
	ja: {
		account: "Bitmovin アカウント",
		pickAccount: "アカウントを選択",
		name: "名前",
		codec: "コーデック",
		bitrate: "ビットレート（bps）",
		targetBitrate: "目標ビットレート（bps）",
		rateControl: "レート制御",
		crf: "固定品質（CRF）",
		sarNumerator: "ピクセルアスペクト比の分子",
		sarDenominator: "ピクセルアスペクト比の分母",
		profile: "プロファイル",
		sampleRate: "サンプリング周波数（Hz）",
		frameRate: "フレームレート（fps）",
		width: "幅（px）",
		height: "高さ（px）",
		qScale: "品質スケール",
		channelLayout: "チャンネル構成",
		mode: "DTS モード",
		ottLoudnessMode: "OTT ラウドネスモード",
		detectLoudness: "ラウドネスを自動測定",
		inputLoudness: "入力ラウドネスを指定",
		targetLoudness: "目標ラウドネスを指定",
		lkfsValue: "ラウドネス（LKFS）",
		syncInterval: "同期間隔",
		encodingMode: "エンコーディングモード",
		pixelFormat: "ピクセルフォーマット",
		noiseSensitivity: "ノイズ感度",
		arnrType: "代替参照フレームのノイズ低減方式",
		expressAudio: "エクスプレスオーディオ",
		digitalSurround: "デジタルサラウンド",
		automatic: "自動",
		encoderDefault: "エンコーダー既定値",
		create: "構成を作成",
		check: "Bitmovin の状態を確認",
		resume: "作成を再開",
		remove: "削除",
		retryRemove: "削除を再試行",
		cancel: "キャンセル",
		confirm: "削除する構成の ID",
		noRows: "この画面で作成した構成はありません。",
		scopeChanged: "以前のアカウント設定",
		failed: "操作に失敗しました。アカウントと操作記録を確認してください。",
		removedSubmission:
			"前回の構成は削除済みです。作成するにはもう一度送信してください。",
		invalid: "構成の入力値を確認してください。",
		unavailable: "コーデック構成を読み込めませんでした。",
		previous: "前へ",
		next: "次へ",
		CREATING: "作成結果待ち",
		ACTIVE: "使用可能",
		DELETING: "削除結果待ち",
		REMOVED: "削除済み",
		REJECTED: "Bitmovin が作成を拒否",
	},
} as const;

type Account = { id: string; label: string };
const pageSize = 25;
function AudioChannelLayoutField({
	label,
	layouts,
}: {
	label: (typeof copy)[keyof typeof copy];
	layouts: readonly string[];
}) {
	const id = useId();
	return (
		<label htmlFor={id} className="grid gap-1 text-sm">
			{label.channelLayout}
			<SelectNative id={id} name="channelLayout">
				<option value="">{label.encoderDefault}</option>
				{layouts.map((layout) => (
					<option key={layout} value={layout}>
						{layout === "NONE" ? label.automatic : layout}
					</option>
				))}
			</SelectNative>
		</label>
	);
}

const audio = new Set(["dts", "mp2", "mp3", "vorbis"]);
const video = new Set(["h262", "mjpeg", "vp8"]);
const descriptionLabels = ["Description", "説明"] as const;
const aspectRatios = {
	"4:3": { numerator: 4, denominator: 3 },
	"16:9": { numerator: 16, denominator: 9 },
	"1:1": { numerator: 1, denominator: 1 },
} as const;
const H262_ADVANCED_NUMBERS = [
	["minBitrate", "Minimum bitrate (bps)", "最小ビットレート（bps）"],
	["maxBitrate", "Maximum bitrate (bps)", "最大ビットレート（bps）"],
	["bufsize", "Buffer size (bits)", "バッファーサイズ（bit）"],
	["gopSize", "GOP size (frames)", "GOP サイズ（フレーム）"],
	["bframes", "B-frames", "B フレーム数", nativeCodecTuningLimits.bframes],
] as const;
const VP8_ADVANCED_NUMBERS = [
	[
		"minGop",
		"Minimum GOP length (frames)",
		"最小 GOP 長（フレーム）",
		nativeCodecTuningLimits.gopFrames,
	],
	[
		"maxGop",
		"Maximum GOP length (frames)",
		"最大 GOP 長（フレーム）",
		nativeCodecTuningLimits.gopFrames,
	],
	[
		"lagInFrames",
		"Lookahead (frames)",
		"先読み（フレーム）",
		nativeCodecTuningLimits.lagInFrames,
	],
	[
		"maxIntraRate",
		"Maximum intra-frame bitrate (%)",
		"I フレームの最大ビットレート（%）",
		{ min: 0 },
	],
	["qpMin", "Minimum quantizer", "最小量子化値", nativeCodecTuningLimits.qpMin],
	["qpMax", "Maximum quantizer", "最大量子化値", nativeCodecTuningLimits.qpMax],
	[
		"minKeyframeInterval",
		"Minimum keyframe interval (s)",
		"最小キーフレーム間隔（秒）",
		{ min: 0, step: "any" },
	],
	[
		"maxKeyframeInterval",
		"Maximum keyframe interval (s)",
		"最大キーフレーム間隔（秒）",
		{ min: 0, step: "any" },
	],
	[
		"rateOvershootPct",
		"Target bitrate overshoot (%)",
		"目標ビットレートの上振れ（%）",
		nativeCodecTuningLimits.rateOvershootPct,
	],
	[
		"rateUndershootPct",
		"Target bitrate undershoot (%)",
		"目標ビットレートの下振れ（%）",
		nativeCodecTuningLimits.rateUndershootPct,
	],
	[
		"arnrMaxFrames",
		"Alt-ref noise reduction frames",
		"代替参照フレームのノイズ低減に使う最大フレーム数",
		nativeCodecTuningLimits.arnrMaxFrames,
	],
	[
		"arnrStrength",
		"Alt-ref noise reduction strength",
		"代替参照フレームのノイズ低減強度",
		nativeCodecTuningLimits.arnrStrength,
	],
	[
		"sharpness",
		"Loop filter sharpness",
		"ループフィルターのシャープネス",
		nativeCodecTuningLimits.sharpness,
	],
	[
		"staticThresh",
		"Static threshold",
		"静止ブロックのしきい値",
		nativeCodecTuningLimits.staticThresh,
	],
] as const;
const VP8_PICTURE_TUNING = new Set([
	"arnrMaxFrames",
	"arnrStrength",
	"sharpness",
	"staticThresh",
]);
const submissionPrefix = (identity: string) =>
	`bitovp.native-codec:${identity}:`;

async function submissionKey(identity: string, body: CreateNativeCodec) {
	const bytes = new TextEncoder().encode(canonicalCreateRequestJson(body));
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
	const storageKey =
		submissionPrefix(identity) +
		Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
	const key = sessionStorage.getItem(storageKey) ?? crypto.randomUUID();
	sessionStorage.setItem(storageKey, key);
	return key;
}

function clearPendingCreation(identity: string, receiptId: string) {
	const prefix = submissionPrefix(identity);
	for (let index = sessionStorage.length - 1; index >= 0; index--) {
		const key = sessionStorage.key(index);
		// The create journal uses the idempotency key as its receipt ID.
		if (key?.startsWith(prefix) && sessionStorage.getItem(key) === receiptId)
			sessionStorage.removeItem(key);
	}
}

function codecAdminIdentity(session?: SessionDto) {
	const actor = draftIdentity(session);
	return actor &&
		(session?.role === "ADMIN" ||
			session?.mode === "password" ||
			session?.mode === "none")
		? JSON.stringify(actor)
		: null;
}

export function NativeCodecClient() {
	const client = useQueryClient();
	const session = useSession();
	const identity = codecAdminIdentity(session.data);
	const canDispatch =
		identity !== null &&
		session.status === "success" &&
		session.fetchStatus === "idle" &&
		client.getQueryState(SESSION_QUERY_KEY)?.isInvalidated === false;
	const admitted = useRef<string | null>(null);
	if (canDispatch) admitted.current = identity;
	// Keep the admitted editor mounted during verification. A change of
	// identity remounts all account and form state.
	const editorIdentity = admitted.current === identity ? identity : null;
	return (
		<CodecEditor
			key={editorIdentity ?? "signed-out"}
			identity={editorIdentity}
			canDispatch={canDispatch}
		/>
	);
}

function CodecEditor({
	identity,
	canDispatch,
}: {
	identity: string | null;
	canDispatch: boolean;
}) {
	const { locale, t } = useT();
	const label = locale === "ja" ? copy.ja : copy.en;
	const title = t("encodingNative.codecConfigurations");
	const client = useQueryClient();
	const formId = useId();
	const [account, setAccount] = useState("");
	const [offset, setOffset] = useState(0);
	const [codec, setCodec] = useState<NativeCodecReceipt["codec"]>("mp3");
	const [name, setName] = useState("");
	const [vp8CrfMode, setVp8CrfMode] = useState(false);
	const [hasDisplayAspectRatio, setHasDisplayAspectRatio] = useState(false);
	const [colorConfig, setColorConfig] =
		useState<
			NonNullable<Extract<CreateNativeCodec, { codec: "h262" }>["colorConfig"]>
		>();
	const [confirm, setConfirm] = useState<string | null>(null);
	const [confirmedId, setConfirmedId] = useState("");
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState<string>();
	const [error, setError] = useState<string>();
	const inFlight = useRef(false);
	const accounts = useQuery({
		queryKey: ["native-codec-accounts", identity],
		queryFn: ({ signal }) =>
			apiFetch<Account[]>("/api/bitmovin-accounts", { signal }),
		enabled: canDispatch,
	});
	const rows = useQuery({
		queryKey: ["native-codec-configurations", identity, account, offset],
		queryFn: ({ signal }) =>
			apiFetch<NativeCodecList>(
				`/api/encoding-native/codecs?bitmovinAccountId=${encodeURIComponent(account)}&offset=${offset}`,
				{ signal },
			),
		enabled:
			canDispatch &&
			accounts.isSuccess &&
			accounts.data.some(({ id }) => id === account),
	});
	const actionDisabled = !canDispatch || busy || rows.isFetching;
	const useCrf = codec === "vp8" && vp8CrfMode;

	function headersForCurrentSession() {
		const current = client.getQueryState<SessionDto>(SESSION_QUERY_KEY);
		if (
			!identity ||
			current?.status !== "success" ||
			current.fetchStatus !== "idle" ||
			current.isInvalidated ||
			codecAdminIdentity(current.data) !== identity
		)
			throw new Error("Codec configuration session changed.");
		return { [CREATE_SESSION_HEADER]: identity };
	}

	async function run(action: () => Promise<NativeCodecReceipt>) {
		if (inFlight.current) return;
		inFlight.current = true;
		setBusy(true);
		setNotice(undefined);
		setError(undefined);
		try {
			const receipt = await action();
			if (identity && receipt.state !== "CREATING")
				clearPendingCreation(identity, receipt.id);
			setNotice(label[receipt.state]);
			setConfirm(null);
		} catch (error) {
			setError(
				error instanceof ApiError && error.status === 410
					? label.removedSubmission
					: label.failed,
			);
		} finally {
			setBusy(false);
			inFlight.current = false;
			await client.invalidateQueries({
				queryKey: ["native-codec-configurations", identity, account],
			});
		}
	}

	function create(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (!identity || !rows.data || actionDisabled) return;
		const form = new FormData(event.currentTarget);
		const ratio = form.get("displayAspectRatio");
		form.delete("displayAspectRatio");
		const displayAspectRatio =
			typeof ratio === "string" && Object.hasOwn(aspectRatios, ratio)
				? aspectRatios[ratio as keyof typeof aspectRatios]
				: undefined;
		const color =
			colorConfig &&
			Object.values(colorConfig).some((value) => value !== undefined)
				? colorConfig
				: undefined;
		const supportsPicture = codec === "h262" || codec === "vp8";
		const entries = [...form.entries()].filter(([, value]) => value !== "");
		const accepted = createNativeCodecSchema.safeParse({
			...Object.fromEntries(
				entries.map(([key, value]) => [
					key,
					[
						"mode",
						"channelLayout",
						"profile",
						"description",
						"interlaceMode",
						"level",
						"quality",
						"ottLoudnessMode",
						"encodingMode",
						"pixelFormat",
						"arnrType",
						"noiseSensitivity",
					].includes(key)
						? value
						: Number(value),
				]),
			),
			name,
			codec,
			...(supportsPicture && { colorConfig: color, displayAspectRatio }),
			bitmovinAccountId: account,
			scopeVersion: rows.data.scopeVersion,
		});
		if (!accepted.success) {
			setError(label.invalid);
			return;
		}
		const body = accepted.data;
		void run(async () => {
			const key = await submissionKey(identity, body);
			const result = await apiFetch<NativeCodecReceipt>(
				"/api/encoding-native/codecs",
				{
					method: "POST",
					body: JSON.stringify(body),
					headers: {
						...headersForCurrentSession(),
						"Idempotency-Key": key,
					},
				},
			).catch((error: unknown) => {
				if (error instanceof ApiError && error.status === 410)
					clearPendingCreation(identity, key);
				throw error;
			});
			if (result.state === "ACTIVE") setName("");
			return result;
		});
	}

	function check(row: NativeCodecReceipt) {
		if (!rows.data || actionDisabled || !row.canAct) return;
		const target = {
			id: row.id,
			bitmovinAccountId: account,
			scopeVersion: rows.data.scopeVersion,
			...(row.state === "CREATING" && row.canResumeCreate && { resume: true }),
		};
		void run(() =>
			apiFetch<NativeCodecReceipt>("/api/encoding-native/codecs", {
				method: "PATCH",
				headers: headersForCurrentSession(),
				body: JSON.stringify(target),
			}),
		);
	}

	function remove(row: NativeCodecReceipt) {
		if (
			!rows.data ||
			actionDisabled ||
			!row.canAct ||
			!row.providerId ||
			confirmedId !== row.providerId
		)
			return;
		const target = {
			id: row.id,
			bitmovinAccountId: account,
			scopeVersion: rows.data.scopeVersion,
			confirmProviderId: row.providerId,
		};
		void run(() =>
			apiFetch<NativeCodecReceipt>("/api/encoding-native/codecs", {
				method: "DELETE",
				headers: headersForCurrentSession(),
				body: JSON.stringify(target),
			}),
		);
	}

	return (
		<section className="min-w-0 max-w-5xl space-y-5">
			<NativeEncodingHeader
				title={title}
				help={t("encodingNative.codecConfigurationHelp")}
			/>
			{identity && (
				<label
					htmlFor={`${formId}-account`}
					className="grid max-w-sm gap-1 text-sm"
				>
					{label.account}
					<SelectNative
						id={`${formId}-account`}
						value={account}
						disabled={busy || !canDispatch}
						onChange={(event) => {
							setAccount(event.target.value);
							setOffset(0);
							setNotice(undefined);
							setError(undefined);
							setConfirm(null);
						}}
					>
						<option value="">{label.pickAccount}</option>
						{accounts.data?.map(({ id, label }) => (
							<option key={id} value={id}>
								{label}
							</option>
						))}
					</SelectNative>
				</label>
			)}
			{accounts.isError && (
				<NativeLoadFailure
					message={t("errorDefinitions.accountsFailed")}
					error={accounts.error}
					pending={accounts.isFetching}
					reload={() => void accounts.refetch()}
				/>
			)}
			{rows.isError && (
				<NativeLoadFailure
					message={label.unavailable}
					error={rows.error}
					pending={rows.isFetching}
					reload={() => void rows.refetch()}
				/>
			)}
			{notice && <p role="status">{notice}</p>}
			{error && (
				<p role="alert" className="text-red-300">
					{error}
				</p>
			)}
			{identity && rows.data && (
				<>
					<form
						className="rounded-lg border border-zinc-800 bg-zinc-900/40 p-4"
						onSubmit={create}
					>
						<fieldset
							disabled={actionDisabled}
							className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3"
						>
							<label htmlFor={`${formId}-name`} className="grid gap-1 text-sm">
								{label.name}
								<Input
									id={`${formId}-name`}
									value={name}
									onChange={(event) => setName(event.target.value)}
									required
									maxLength={80}
								/>
							</label>
							<label htmlFor={`${formId}-codec`} className="grid gap-1 text-sm">
								{label.codec}
								<SelectNative
									id={`${formId}-codec`}
									value={codec}
									onChange={(event) => {
										setCodec(nativeCodecKind.parse(event.target.value));
										setColorConfig(undefined);
										setVp8CrfMode(false);
										setHasDisplayAspectRatio(false);
									}}
								>
									{nativeCodecKinds.map((value) => (
										<option key={value} value={value}>
											{nativeCodecLabels[value]}
										</option>
									))}
								</SelectNative>
							</label>
							{(audio.has(codec) || codec === "vp8" || codec === "h262") && (
								<NumberField
									key={useCrf ? "crf" : "bitrate"}
									name={useCrf ? "crf" : "bitrate"}
									label={
										useCrf
											? label.crf
											: codec === "h262"
												? label.targetBitrate
												: label.bitrate
									}
									{...(useCrf ? nativeCodecTuningLimits.crf : {})}
									required
								/>
							)}
							{codec === "h262" && (
								<label
									htmlFor={`${formId}-profile`}
									className="grid gap-1 text-sm"
								>
									{label.profile}
									<SelectNative
										id={`${formId}-profile`}
										name="profile"
										required
									>
										<option value={h262Profile}>MPEG-2 4:2:2</option>
									</SelectNative>
								</label>
							)}
							{audio.has(codec) && (
								<NumberField name="rate" label={label.sampleRate} />
							)}
							{(codec === "mp2" || codec === "mp3") && (
								<AudioChannelLayoutField
									key={codec}
									label={label}
									layouts={MPEG_AUDIO_CHANNEL_LAYOUTS}
								/>
							)}
							{codec === "dts" && (
								<label
									htmlFor={`${formId}-mode`}
									className="grid gap-1 text-sm"
								>
									{label.mode}
									<SelectNative id={`${formId}-mode`} name="mode">
										<option value="">{label.encoderDefault}</option>
										<option value="EXPRESS_AUDIO">{label.expressAudio}</option>
										<option value="DIGITAL_SURROUND">
											{label.digitalSurround}
										</option>
									</SelectNative>
								</label>
							)}
							{codec === "dtsx" && (
								<>
									<label
										htmlFor={`${formId}-bitrate`}
										className="grid gap-1 text-sm"
									>
										{label.bitrate}
										<SelectNative id={`${formId}-bitrate`} name="bitrate">
											{dtsXBitrates.map((value) => (
												<option key={value} value={value}>
													{value}
												</option>
											))}
										</SelectNative>
									</label>
									<label
										htmlFor={`${formId}-channelLayout`}
										className="grid gap-1 text-sm"
									>
										{label.channelLayout}
										<SelectNative
											id={`${formId}-channelLayout`}
											name="channelLayout"
										>
											<option>5.1</option>
											<option>5.1.4</option>
										</SelectNative>
									</label>
								</>
							)}
							{video.has(codec) && (
								<>
									<NumberField name="width" label={label.width} />
									<NumberField name="height" label={label.height} />
									<NumberField
										name="rate"
										label={label.frameRate}
										required={codec === "mjpeg"}
										step="any"
									/>
								</>
							)}
							{codec === "mjpeg" && (
								<NumberField name="qScale" label={label.qScale} required />
							)}
							<div className="sm:col-span-2 lg:col-span-3">
								<Collapsible
									summary={locale === "ja" ? "詳細設定" : "Advanced options"}
								>
									{codec === "vorbis" && (
										<AudioChannelLayoutField
											label={label}
											layouts={vorbisChannelLayouts}
										/>
									)}
									<label
										htmlFor={`${formId}-description`}
										className="grid gap-1 text-sm"
									>
										{descriptionLabels[locale === "ja" ? 1 : 0]}
										<Textarea
											id={`${formId}-description`}
											name="description"
											rows={2}
											maxLength={1000}
										/>
									</label>
									{codec === "dtsx" && <DtsXAdvancedFields label={label} />}
									{codec === "mjpeg" && (
										<OptionSelect
											key={codec}
											name="pixelFormat"
											label={label.pixelFormat}
											options={nativeCodecPixelFormats[codec]}
											automatic={label.encoderDefault}
										/>
									)}
									{codec === "h262" || codec === "vp8" ? (
										<>
											<div key={codec} className="grid gap-3 sm:grid-cols-2">
												<h3 className="font-medium text-sm text-zinc-200 sm:col-span-2">
													{locale === "ja"
														? "レート制御と GOP"
														: "Rate control and GOP"}
												</h3>
												<OptionSelect
													name="encodingMode"
													label={label.encodingMode}
													options={nativeCodecEncodingModes}
													automatic={label.encoderDefault}
												/>
												{codec === "vp8" && (
													<label
														htmlFor={`${formId}-rateControl`}
														className="grid gap-1 text-sm"
													>
														{label.rateControl}
														<SelectNative
															id={`${formId}-rateControl`}
															value={vp8CrfMode ? "crf" : "bitrate"}
															onChange={(event) =>
																setVp8CrfMode(
																	event.currentTarget.value === "crf",
																)
															}
														>
															<option value="bitrate">
																{label.targetBitrate}
															</option>
															<option value="crf">{label.crf}</option>
														</SelectNative>
													</label>
												)}
												{(codec === "h262"
													? H262_ADVANCED_NUMBERS
													: VP8_ADVANCED_NUMBERS.filter(
															([name]) => !VP8_PICTURE_TUNING.has(name),
														)
												).map(([key, en, ja, inputProps]) => (
													<NumberField
														key={key}
														name={key}
														label={locale === "ja" ? ja : en}
														{...inputProps}
													/>
												))}
												{codec === "h262" ? (
													<>
														<OptionSelect
															name="interlaceMode"
															label={
																locale === "ja"
																	? "インターレース"
																	: "Interlacing"
															}
															options={h262InterlaceModes}
															automatic={label.encoderDefault}
														/>
														<OptionSelect
															name="level"
															label={locale === "ja" ? "レベル" : "Level"}
															options={h262Levels}
															automatic={label.encoderDefault}
														/>
													</>
												) : (
													<>
														<OptionSelect
															name="quality"
															label={
																locale === "ja" ? "画質設定" : "Quality preset"
															}
															options={vp8Qualities}
															automatic={label.encoderDefault}
														/>
														<h3 className="mt-2 border-t border-zinc-800 pt-3 font-medium text-sm text-zinc-200 sm:col-span-2">
															{locale === "ja"
																? "ノイズ低減と画質調整"
																: "Noise reduction and picture tuning"}
														</h3>
														{VP8_ADVANCED_NUMBERS.filter(([name]) =>
															VP8_PICTURE_TUNING.has(name),
														).map(([key, en, ja, inputProps]) => (
															<NumberField
																key={key}
																name={key}
																label={locale === "ja" ? ja : en}
																{...inputProps}
															/>
														))}
														<OptionSelect
															name="arnrType"
															label={label.arnrType}
															options={vp8ArnrTypes}
															automatic={label.encoderDefault}
														/>
														<OptionSelect
															name="noiseSensitivity"
															label={label.noiseSensitivity}
															options={vp8NoiseSensitivityModes}
															automatic={label.encoderDefault}
														/>
													</>
												)}
												<h3 className="mt-2 border-t border-zinc-800 pt-3 font-medium text-sm text-zinc-200 sm:col-span-2">
													{locale === "ja" ? "映像形式" : "Picture format"}
												</h3>
												<OptionSelect
													name="pixelFormat"
													label={label.pixelFormat}
													options={nativeCodecPixelFormats[codec]}
													automatic={label.encoderDefault}
												/>
												<OptionSelect
													name="displayAspectRatio"
													label={
														locale === "ja"
															? "表示アスペクト比"
															: "Display aspect ratio"
													}
													options={Object.keys(aspectRatios)}
													automatic={label.encoderDefault}
													onChange={(value) =>
														setHasDisplayAspectRatio(value !== "")
													}
												/>
												{!hasDisplayAspectRatio && (
													<>
														<NumberField
															name="sampleAspectRatioNumerator"
															label={label.sarNumerator}
															{...nativeCodecTuningLimits.sampleAspectRatio}
														/>
														<NumberField
															name="sampleAspectRatioDenominator"
															label={label.sarDenominator}
															{...nativeCodecTuningLimits.sampleAspectRatio}
														/>
													</>
												)}
											</div>
											<ColorConfigEditor
												idBase={`${formId}-color`}
												value={colorConfig}
												onChange={setColorConfig}
											/>
										</>
									) : null}
								</Collapsible>
							</div>
							<div>
								<Button type="submit">{label.create}</Button>
							</div>
						</fieldset>
					</form>
					{rows.data.rows.length === 0 && (
						<p className="text-zinc-400">{label.noRows}</p>
					)}
					<ul
						aria-label={title}
						className="divide-y divide-zinc-800 rounded-md border border-zinc-800"
					>
						{rows.data.rows.map((row) => (
							<li key={row.id} className="space-y-3 p-3">
								<div className="flex flex-wrap items-center justify-between gap-3">
									<div className="min-w-0 text-sm">
										<div className="wrap-anywhere font-medium">{row.name}</div>
										<div className="text-zinc-400">
											{nativeCodecLabels[row.codec]} · {label[row.state]}
											{!row.canAct && ` · ${label.scopeChanged}`}
										</div>
										{row.providerId && (
											<code className="break-all">{row.providerId}</code>
										)}
									</div>
									{row.canAct && (
										<div className="flex flex-wrap gap-2">
											{(row.state === "CREATING" ||
												row.state === "DELETING") && (
												<Button
													size="sm"
													type="button"
													variant="secondary"
													disabled={actionDisabled}
													onClick={() => check(row)}
												>
													{row.state === "CREATING" && row.canResumeCreate
														? label.resume
														: label.check}
												</Button>
											)}
											{(row.state === "ACTIVE" || row.canRetryDelete) && (
												<Button
													size="sm"
													type="button"
													variant="secondary"
													disabled={actionDisabled}
													onClick={() => {
														setConfirm(row.id);
														setConfirmedId("");
													}}
												>
													{row.canRetryDelete
														? label.retryRemove
														: label.remove}
												</Button>
											)}
										</div>
									)}
								</div>
								{confirm === row.id && row.canAct && (
									<div className="flex flex-wrap items-end gap-2">
										<label
											htmlFor={`${formId}-confirm`}
											className="grid gap-1 text-sm"
										>
											{label.confirm}
											<Input
												id={`${formId}-confirm`}
												value={confirmedId}
												onChange={(event) => setConfirmedId(event.target.value)}
											/>
										</label>
										<Button
											size="sm"
											type="button"
											variant="destructive"
											disabled={
												actionDisabled || confirmedId !== row.providerId
											}
											onClick={() => remove(row)}
										>
											{label.remove}
										</Button>
										<Button
											size="sm"
											type="button"
											variant="ghost"
											onClick={() => setConfirm(null)}
										>
											{label.cancel}
										</Button>
									</div>
								)}
							</li>
						))}
					</ul>
					{(offset > 0 || rows.data.hasMore) && (
						<div className="flex gap-2">
							<Button
								type="button"
								variant="secondary"
								disabled={!canDispatch || busy || offset === 0}
								onClick={() => setOffset(offset - pageSize)}
							>
								{label.previous}
							</Button>
							<Button
								type="button"
								variant="secondary"
								disabled={!canDispatch || busy || !rows.data.hasMore}
								onClick={() => setOffset(offset + pageSize)}
							>
								{label.next}
							</Button>
						</div>
					)}
				</>
			)}
		</section>
	);
}

function DtsXAdvancedFields({
	label,
}: {
	label: (typeof copy)[keyof typeof copy];
}) {
	const [mode, setMode] = useState("");
	return (
		<div className="grid gap-3 sm:grid-cols-2">
			<OptionSelect
				name="ottLoudnessMode"
				label={label.ottLoudnessMode}
				options={dtsXManualLoudnessModes}
				automatic={label.detectLoudness}
				optionLabels={{
					DTSX_OTT_LOUDNESS_INPUT: label.inputLoudness,
					DTSX_OTT_LOUDNESS_TARGET: label.targetLoudness,
				}}
				onChange={setMode}
			/>
			{mode && (
				<NumberField
					key={mode}
					name="lkfsValue"
					label={label.lkfsValue}
					{...nativeCodecTuningLimits.lkfsValue}
					step="any"
					required
				/>
			)}
			<NumberField
				name="syncInterval"
				label={label.syncInterval}
				{...nativeCodecTuningLimits.syncInterval}
			/>
		</div>
	);
}

function NumberField({
	name,
	label,
	required,
	step = "1",
	min = step === "any" ? 0 : 1,
	max,
}: {
	name: string;
	label: string;
	required?: boolean;
	step?: string;
	min?: number;
	max?: number;
}) {
	const id = useId();
	return (
		<label htmlFor={id} className="grid gap-1 text-sm">
			{label}
			<Input
				id={id}
				type="number"
				name={name}
				min={min}
				max={max}
				step={step}
				required={required}
			/>
		</label>
	);
}

function OptionSelect({
	name,
	label,
	options,
	automatic,
	optionLabels,
	onChange,
}: {
	name: string;
	label: string;
	options: readonly string[];
	automatic: string;
	optionLabels?: Readonly<Record<string, string>>;
	onChange?: (value: string) => void;
}) {
	const id = useId();
	return (
		<label htmlFor={id} className="grid gap-1 text-sm">
			{label}
			<SelectNative
				id={id}
				name={name}
				onChange={(event) => onChange?.(event.currentTarget.value)}
			>
				<option value="">{automatic}</option>
				{options.map((option) => (
					<option key={option} value={option}>
						{optionLabels?.[option] ?? option}
					</option>
				))}
			</SelectNative>
		</label>
	);
}
