"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import {
	enterOperationListDetail,
	type OperationList,
	type OperationListReturn,
	operationListLinkId,
	operationListPath,
	recordOperationListReturn,
} from "@/lib/operation-list-return";
import {
	operationsListPath,
	parseOperationsFilter,
} from "@/lib/operations-filter";
import { useDocumentOrganization } from "./providers";

export function OperationListBack({
	list,
	row,
	label,
}: {
	list: OperationList;
	row: string;
	label: string;
}) {
	const organizationId = useDocumentOrganization();
	const [returnUrl, setReturnUrl] = useState<string>();
	useEffect(() => {
		const prior = enterOperationListDetail(list, organizationId, row);
		const scope =
			list === "vod" && prior?.filters.scope
				? parseOperationsFilter(new URLSearchParams(prior.filters.scope))
				: undefined;
		setReturnUrl(
			scope && operationsListPath(scope) === "/vod/jobs"
				? `/vod/jobs?${new URLSearchParams(scope)}`
				: undefined,
		);
	}, [list, organizationId, row]);
	return (
		<Link
			href={returnUrl ?? operationListPath(list)}
			onNavigate={() => recordOperationListReturn(list, organizationId, row)}
			className="inline-flex items-center gap-1 text-sm text-zinc-400 hover:text-emerald-400"
		>
			<span aria-hidden="true">←</span>
			{label}
		</Link>
	);
}

/** Restore the actual row after React and the pagination cache have rendered it. */
export function useRestoreOperationListRow(
	state: OperationListReturn | undefined,
	clear: (state: undefined) => void,
	pageCount: number,
	{
		fetchNextPage,
		hasNextPage,
		isFetching,
		isError,
	}: {
		fetchNextPage: () => Promise<unknown>;
		hasNextPage: boolean;
		isFetching: boolean;
		isError: boolean;
	},
) {
	useEffect(() => {
		if (!state) return;
		// Repopulate the prior result set before focusing its row. The row can
		// already be present on page one even though later pages are still missing.
		if (!isError && pageCount < state.pages) {
			if (isFetching) return;
			if (hasNextPage) {
				void fetchNextPage();
				return;
			}
		}
		const id = operationListLinkId(state.list, state.row);
		if (document.getElementById(id)) {
			const frame = requestAnimationFrame(() => {
				const link = document.getElementById(id);
				if (!link) return;
				link.focus({ preventScroll: true });
				const top = Math.min(state.top, window.innerHeight - link.offsetHeight);
				window.scrollBy(0, link.getBoundingClientRect().top - Math.max(top, 0));
				clear(undefined);
			});
			return () => cancelAnimationFrame(frame);
		}
		if (!isFetching) clear(undefined);
	}, [
		state,
		clear,
		pageCount,
		fetchNextPage,
		hasNextPage,
		isFetching,
		isError,
	]);
}
