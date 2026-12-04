import { readFileSync } from "node:fs";

const revisionPattern = /^[a-f0-9]{40}$/;

export function resolveWebStartupRevision(
	file: string | URL,
	configured: string | undefined,
): string | undefined {
	let packaged: string | undefined;
	try {
		packaged = readFileSync(file, "utf8").trim();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	// Git expands this placeholder only in the distributed source archive.
	if (packaged === "$Format:%H$") packaged = undefined;
	if (packaged !== undefined && !revisionPattern.test(packaged))
		throw new Error("Invalid packaged Web source revision");
	const fixed =
		configured === "unknown" || configured === "" ? undefined : configured;
	if (fixed !== undefined && !revisionPattern.test(fixed))
		throw new Error("Invalid configured Web source revision");
	if (packaged && fixed && packaged !== fixed)
		throw new Error(
			"Configured Web source revision disagrees with the package",
		);
	return packaged ?? fixed;
}
