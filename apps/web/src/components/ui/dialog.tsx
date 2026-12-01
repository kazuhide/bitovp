"use client";

import { X } from "lucide-react";
import { Dialog as DialogPrimitive } from "radix-ui";
import type { ReactNode } from "react";
import { useT } from "@/lib/i18n/context";

type DialogProps = {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onCloseAutoFocus?: (event: Event) => void;
	title: string;
	description?: string;
	/** Wide layout for browsing UIs (storage picker). */
	wide?: boolean;
	/** Room for workspace editors; explicit sizes take precedence over wide. */
	size?: "default" | "wide" | "workspace";
	placement?: "center" | "right";
	children: ReactNode;
};

const widths = {
	default: "w-full max-w-lg",
	wide: "w-full max-w-4xl",
	workspace: "w-[calc(100vw-2rem)] max-w-[1600px]",
};

export function Dialog({
	open,
	onOpenChange,
	onCloseAutoFocus,
	title,
	description,
	wide = false,
	size,
	placement = "center",
	children,
}: DialogProps) {
	const { t } = useT();
	const frame =
		placement === "right"
			? "inset-y-0 right-0 w-full border-l p-4 sm:max-w-3xl sm:p-6"
			: `top-1/2 left-1/2 max-h-[85vh] ${widths[size ?? (wide ? "wide" : "default")]} -translate-x-1/2 -translate-y-1/2 rounded-lg border p-6`;
	return (
		<DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
			<DialogPrimitive.Portal>
				<DialogPrimitive.Overlay className="fixed inset-0 z-40 bg-black/60" />
				<DialogPrimitive.Content
					onCloseAutoFocus={onCloseAutoFocus}
					className={`fixed z-50 overflow-y-auto border-zinc-800 bg-zinc-950 shadow-xl ${frame}`}
				>
					<div className="flex items-start justify-between gap-4">
						{/*
						 * min-w-0 + wrap-anywhere (UI loop 2026-08-21, measured):
						 * callers interpolate filenames and manifest URLs into
						 * title/description; a slash/underscore path has no
						 * soft-wrap points, so without these the flex item's
						 * min-content floors at the full token and the whole
						 * dialog pans sideways — the close button measured 95px
						 * past the panel edge on a 129-char manifest URL.
						 */}
						<div className="min-w-0">
							<DialogPrimitive.Title className="wrap-anywhere font-semibold text-base text-zinc-50">
								{title}
							</DialogPrimitive.Title>
							{description ? (
								<DialogPrimitive.Description className="wrap-anywhere mt-1 text-xs text-zinc-400">
									{description}
								</DialogPrimitive.Description>
							) : (
								<DialogPrimitive.Description className="sr-only">
									{title}
								</DialogPrimitive.Description>
							)}
						</div>
						<DialogPrimitive.Close
							aria-label={t("ui.close")}
							className="rounded-md p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
						>
							<X aria-hidden className="h-4 w-4" />
						</DialogPrimitive.Close>
					</div>
					<div className="mt-4">{children}</div>
				</DialogPrimitive.Content>
			</DialogPrimitive.Portal>
		</DialogPrimitive.Root>
	);
}
