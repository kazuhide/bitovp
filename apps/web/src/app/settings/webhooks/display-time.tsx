const formatter = new Intl.DateTimeFormat(undefined, {
	month: "2-digit",
	day: "2-digit",
	year: "numeric",
	hour: "2-digit",
	minute: "2-digit",
	second: "2-digit",
	fractionalSecondDigits: 3,
	hourCycle: "h23",
});

export function DeliveryTime({ at }: { at: string | null | undefined }) {
	if (!at || !Number.isFinite(Date.parse(at))) return <>—</>;
	return (
		<time dateTime={at} className="tabular-nums">
			{formatter.format(new Date(at))}
		</time>
	);
}
