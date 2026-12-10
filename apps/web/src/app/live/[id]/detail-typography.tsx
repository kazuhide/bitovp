import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

export function DetailSummary({
	className,
	...props
}: ComponentProps<"summary">) {
	return (
		<summary
			data-live-disclosure-heading="detail"
			data-live-text="detail-title"
			className={cn(
				"max-w-full cursor-pointer wrap-anywhere rounded-sm font-medium text-xs text-zinc-300 hover:text-zinc-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-500",
				className,
			)}
			{...props}
		/>
	);
}

export function DetailTitle({
	as: Heading = "h4",
	className,
	...props
}: ComponentProps<"h4"> & { as?: "h3" | "h4" | "h5" }) {
	return (
		<Heading
			data-live-text="detail-title"
			className={cn(
				"min-w-0 wrap-anywhere font-medium text-xs text-zinc-200",
				className,
			)}
			{...props}
		/>
	);
}
