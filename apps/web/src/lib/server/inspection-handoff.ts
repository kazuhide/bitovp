import "server-only";
import { handOffInspection } from "@bitovp/core";
import {
	INSPECTION_SELECT,
	type StorageInspectionRow,
} from "@/app/storage/inspect-shared";
import type { ServerContext } from "./context";
import { getStorageInspectQueue } from "./queue";

export function enqueueStorageInspection(
	ctx: ServerContext,
	row: StorageInspectionRow,
) {
	return handOffStorageRow(row, () =>
		ctx.prisma.storageInspection.findUnique({
			where: { id: row.id },
			select: INSPECTION_SELECT,
		}),
	);
}

export function handOffStorageRow<T extends { id: string; status: string }>(
	row: T,
	read: () => Promise<T | null>,
) {
	return handOffInspection(
		row,
		() =>
			getStorageInspectQueue().add(
				"storage-inspect",
				{ storageInspectionId: row.id },
				{ jobId: row.id, removeOnComplete: 1000, removeOnFail: 1000 },
			),
		read,
	);
}
