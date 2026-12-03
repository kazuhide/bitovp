import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

export type InstalledDatabase = { id: string; postgresContainer: string };
export const sqlText = (value: string) => `'${value.replaceAll("'", "''")}'`;
export const sqlJson = (value: unknown) => sqlText(JSON.stringify(value));

/** Admin fixture writes are allowed only inside the dedicated installed GUI database. */
export function installedPostgres(fixture: InstalledDatabase) {
	assert.match(fixture.id, /^[a-f0-9]{32}$/);
	assert.match(fixture.postgresContainer, /^[a-f0-9]{64}$/);
	const docker = (args: string[]) =>
		execFileSync("docker", ["--host", "unix:///var/run/docker.sock", ...args], {
			encoding: "utf8",
			timeout: 20_000,
		}).trim();
	const labels = JSON.parse(
		docker([
			"inspect",
			"--format",
			"{{json .Config.Labels}}",
			fixture.postgresContainer,
		]),
	);
	assert.equal(labels?.["io.bitovp.gui-smoke"], fixture.id);
	assert.equal(
		labels?.["com.docker.compose.project"],
		`bitovp-gui-${fixture.id}`,
	);
	assert.equal(labels?.["com.docker.compose.service"], "postgres");
	return (statement: string) =>
		docker([
			"exec",
			fixture.postgresContainer,
			"psql",
			"--username",
			"bitovp",
			"--dbname",
			"bitovp",
			"--set",
			"ON_ERROR_STOP=1",
			"--tuples-only",
			"--no-align",
			"--command",
			statement,
		]);
}
