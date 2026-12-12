import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

export type InstalledDatabase = { id: string; postgresContainer: string };
export const sqlText = (value: string) => `'${value.replaceAll("'", "''")}'`;
export const sqlJson = (value: unknown) => sqlText(JSON.stringify(value));

/** Execute only in a service owned by this dedicated installed GUI fixture. */
export function installedFixtureExec(
	fixtureId: string,
	containerId: string,
	service: "postgres" | "fixture-media",
) {
	assert.match(fixtureId, /^[a-f0-9]{32}$/);
	assert.match(containerId, /^[a-f0-9]{64}$/);
	const docker = (args: string[]) =>
		execFileSync("docker", ["--host", "unix:///var/run/docker.sock", ...args], {
			encoding: "utf8",
			timeout: 20_000,
		}).trim();
	const labels = JSON.parse(
		docker(["inspect", "--format", "{{json .Config.Labels}}", containerId]),
	);
	assert.equal(labels?.["io.bitovp.gui-smoke"], fixtureId);
	assert.equal(
		labels?.["com.docker.compose.project"],
		`bitovp-gui-${fixtureId}`,
	);
	assert.equal(labels?.["com.docker.compose.service"], service);
	return (args: string[]) => docker(["exec", containerId, ...args]);
}

/** Admin fixture writes are allowed only inside the dedicated installed GUI database. */
export function installedPostgres(fixture: InstalledDatabase) {
	const exec = installedFixtureExec(
		fixture.id,
		fixture.postgresContainer,
		"postgres",
	);
	return (statement: string) =>
		exec([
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
