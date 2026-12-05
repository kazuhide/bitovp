const HEADING_GAP = 12;
const ACTION_GAP = 8;

/** Predict the layout for preferred widths measured in CSS pixels. */
export function predictWizardToolbarRows({
	form,
	heading,
	primary,
	secondary,
}: {
	form: number;
	heading: number;
	primary: number;
	secondary?: number;
}): { headingInline: boolean; actionsInline: boolean } {
	const actionWidth =
		primary + (secondary === undefined ? 0 : secondary + ACTION_GAP);

	return {
		headingInline: heading + HEADING_GAP + actionWidth <= form,
		actionsInline: secondary === undefined || actionWidth <= form,
	};
}
