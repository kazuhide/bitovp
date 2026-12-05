const HEADING_GAP = 12;
const ACTION_GAP = 8;

/** Predict the layout for preferred widths and gaps measured in CSS pixels. */
export function predictWizardToolbarRows({
	form,
	heading,
	primary,
	secondary,
	headingGap = HEADING_GAP,
	actionGap = ACTION_GAP,
}: {
	form: number;
	heading: number;
	primary: number;
	secondary?: number;
	headingGap?: number;
	actionGap?: number;
}): { headingInline: boolean; actionsInline: boolean } {
	const actionWidth =
		primary + (secondary === undefined ? 0 : secondary + actionGap);

	return {
		headingInline: heading + headingGap + actionWidth <= form,
		actionsInline: secondary === undefined || actionWidth <= form,
	};
}
