import { execFile, spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import type { Writable } from "node:stream";
import type { ReadProcessCommand } from "./orphan-pid";
import type {
	FeederProcess,
	FeederProcessEvents,
	ProcessRunner,
} from "./supervisor";

/**
 * The one real-process implementation of the ProcessRunner boundary
 * (everything else in the feeder is tested against fakes — CI has no
 * ffmpeg). Deliberately thin: line splitting via readline, no shell
 * (argv arrays only — push URLs never meet a shell parser), stdin ignored
 * (ffmpeg also gets -nostdin).
 */
export function createNodeProcessRunner(): ProcessRunner {
	return {
		spawn(bin, argv, events: FeederProcessEvents): FeederProcess {
			const child = spawn(bin, argv, {
				stdio: ["ignore", "pipe", "pipe"],
				shell: false,
			});
			if (child.stdout) {
				createInterface({ input: child.stdout }).on("line", (line) =>
					events.onStdoutLine(line),
				);
			}
			if (child.stderr) {
				createInterface({ input: child.stderr }).on("line", (line) =>
					events.onStderrLine(line),
				);
			}
			child.on("error", (err) => {
				// A failed signal can emit an error while the publisher is alive.
				events.onStderrLine(
					`[feeder] process operation failed: ${err.message}`,
				);
			});
			// Node emits close after exit or a failed spawn, after stdio drains.
			// Retain the publisher until that event, including after a kill error.
			child.once("close", (code, signal) => events.onExit(code, signal));
			return {
				pid: child.pid,
				kill(signal) {
					try {
						child.kill(signal);
					} catch (error) {
						events.onStderrLine(
							`[feeder] process signal failed: ${error instanceof Error ? error.message : String(error)}`,
						);
					}
				},
			};
		},

		run(bin, argv, options) {
			return new Promise((resolve, reject) => {
				// Node otherwise spawns first and only then delivers the preexisting abort.
				if (options?.signal?.aborted) {
					resolve({
						code: null,
						stdout: "",
						stderr: "The operation was aborted before launch",
					});
					return;
				}
				const abortKillAfterMs = options?.abortKillAfterMs;
				const heartbeat = options?.heartbeat;
				const extra = options?.extraOutput;
				if (heartbeat && extra?.fd === 3)
					throw new Error("FD 3 is reserved for the process heartbeat");
				const raw = extra || options?.onStdoutChunk || options?.onStderrChunk;
				const streamAbort = raw ? new AbortController() : undefined;
				const signal =
					streamAbort && options?.signal
						? AbortSignal.any([streamAbort.signal, options.signal])
						: (streamAbort?.signal ?? options?.signal);
				let streamError: Error | undefined;
				const failStream = () => {
					streamError ??= new Error("Could not read process output");
					streamAbort?.abort();
				};
				const consume =
					<T>(callback: (value: T) => void) =>
					(value: T) => {
						if (streamError) return;
						try {
							callback(value);
						} catch {
							failStream();
						}
					};
				if (
					heartbeat &&
					(!Number.isSafeInteger(heartbeat.intervalMs) ||
						heartbeat.intervalMs <= 0 ||
						heartbeat.intervalMs > 2 ** 31 - 1)
				)
					throw new RangeError(
						"heartbeat interval must be a positive timer-safe integer",
					);
				const readHeartbeat = () => {
					const message = heartbeat?.read();
					if (!message || !/^\d{1,20}\n$/.test(message))
						throw new Error("Invalid process heartbeat record");
					return message;
				};
				// Read before spawn: unavailable clocks never launch unsupervised work.
				const initialHeartbeat = heartbeat ? readHeartbeat() : undefined;
				if (
					abortKillAfterMs !== undefined &&
					(!Number.isInteger(abortKillAfterMs) ||
						abortKillAfterMs <= 0 ||
						abortKillAfterMs > 2 ** 31 - 1)
				) {
					throw new RangeError(
						"abortKillAfterMs must be a positive timer-safe integer",
					);
				}
				// Node emits AbortError when it sends SIGTERM, before the child
				// necessarily exits. Keep ownership until close so memory admission
				// cannot start a replacement while that child is still shutting down.
				const stdio: ("ignore" | "pipe")[] = ["ignore", "pipe", "pipe"];
				if (heartbeat || extra?.fd === 3) stdio.push("pipe");
				else if (extra?.fd === 4) stdio.push("ignore");
				if (extra?.fd === 4) stdio.push("pipe");
				const child = spawn(bin, argv, {
					stdio,
					cwd: options?.cwd,
					shell: false,
					...(signal ? { signal } : {}),
				});
				let stdout = "";
				let stderr = "";
				let settled = false;
				let aborted = false;
				let exited = false;
				let killScheduled = false;
				let killTimer: ReturnType<typeof setTimeout> | undefined;
				let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
				let heartbeatFailed = false;
				const heartbeatPipe = heartbeat
					? (child.stdio[3] as Writable | null)
					: null;
				const stopHeartbeat = () => {
					if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
					heartbeatTimer = undefined;
					heartbeatPipe?.destroy();
				};
				const clearKillTimer = () => {
					if (killTimer !== undefined) clearTimeout(killTimer);
					killTimer = undefined;
				};
				const onExit = () => {
					exited = true;
					clearKillTimer();
					stopHeartbeat();
				};
				const settle = (result: {
					code: number | null;
					stdout: string;
					stderr: string;
				}) => {
					if (!settled) {
						settled = true;
						clearKillTimer();
						stopHeartbeat();
						child.removeListener("exit", onExit);
						child.removeListener("error", onError);
						child.removeListener("close", onClose);
						if (streamError) reject(streamError);
						else resolve(result);
					}
				};
				const onError = (err: Error) => {
					if (
						child.pid !== undefined &&
						(err.name === "AbortError" ||
							(abortKillAfterMs !== undefined && signal?.aborted))
					) {
						aborted = true;
						stderr += err.message;
						if (
							abortKillAfterMs !== undefined &&
							!killScheduled &&
							!exited &&
							!settled
						) {
							killScheduled = true;
							killTimer = setTimeout(() => {
								killTimer = undefined;
								// killed records signal delivery, not physical exit. Never
								// signal an exited child while its stdio is still draining.
								if (
									settled ||
									exited ||
									child.exitCode !== null ||
									child.signalCode !== null
								)
									return;
								try {
									child.kill("SIGKILL");
								} catch (error) {
									stderr +=
										error instanceof Error ? error.message : String(error);
								}
							}, abortKillAfterMs);
						}
						return;
					}
					if (
						aborted &&
						abortKillAfterMs !== undefined &&
						child.pid !== undefined
					) {
						// Failure to deliver the hard kill does not release ownership.
						stderr += err.message;
						return;
					}
					if (raw) {
						failStream();
						// A signal error can leave the child alive. Keep the
						// reservation until its process and output pipes close.
						if (child.pid !== undefined) return;
					}
					settle({ code: null, stdout, stderr: `${stderr}${err.message}` });
				};
				const onClose = (code: number | null) =>
					settle({
						code: aborted || heartbeatFailed ? null : code,
						stdout,
						stderr,
					});
				if (options?.onStdoutChunk) {
					child.stdout?.on("data", consume(options.onStdoutChunk));
					child.stdout?.once("error", failStream);
				} else if (child.stdout && options?.onStdoutLine) {
					createInterface({ input: child.stdout }).on(
						"line",
						options.onStdoutLine,
					);
				} else {
					child.stdout?.on("data", (chunk: Buffer) => {
						stdout += chunk.toString("utf8");
					});
				}
				if (options?.onStderrChunk) {
					child.stderr?.on("data", consume(options.onStderrChunk));
					child.stderr?.once("error", failStream);
				} else {
					child.stderr?.on("data", (chunk: Buffer) => {
						stderr += chunk.toString("utf8");
					});
				}
				if (extra) {
					const pipe = child.stdio[extra.fd];
					pipe?.on("data", consume(extra.onChunk));
					pipe?.once("end", consume(extra.onEnd));
					pipe?.once("error", failStream);
				}
				child.on("error", onError);
				child.once("exit", onExit);
				child.once("close", onClose);
				if (heartbeat && heartbeatPipe && initialHeartbeat) {
					// A guardian may close its pipe while returning the child's exit
					// status. Do not turn that normal close into a late hard kill.
					heartbeatPipe.on("error", stopHeartbeat);
					heartbeatPipe.write(initialHeartbeat);
					heartbeatTimer = setInterval(() => {
						if (exited || settled) return;
						try {
							heartbeatPipe.write(readHeartbeat());
						} catch {
							heartbeatFailed = true;
							stderr += "process heartbeat failed";
							stopHeartbeat();
							try {
								child.kill("SIGKILL");
							} catch {
								/* Close retains ownership. */
							}
						}
					}, heartbeat.intervalMs);
				}
			});
		},
	};
}

/**
 * Reads a live pid's command line, for the orphan reclaim's pid-reuse guard.
 *
 * `/proc` FIRST, and that order is load-bearing rather than a preference: the
 * worker image is `node:24-bookworm-slim`, which ships no `procps` — there is
 * no `ps` binary in the container this runs in. `/proc/<pid>/cmdline` is
 * always there on Linux, holds the FULL argv (NUL-separated, never truncated),
 * and costs one read. The `ps -ww` fallback exists for host/dev use on macOS,
 * where /proc does not exist; `-ww` is mandatory there too, because a default
 * `ps` truncates to the terminal width and would cut the spool path — the very
 * part carrying the session id the match depends on.
 *
 * Returns null when the pid is gone or the command cannot be read: "no
 * information", which every caller must treat as "do not kill", never as
 * "not ours".
 *
 * SECRETS: the string contains the push URL, and an RTMP push URL carries the
 * stream key. It is matched in memory and dropped — never logged, never
 * persisted, never handed to anything that stores it.
 */
export function createNodeProcessCommandReader(): ReadProcessCommand {
	return async (pid: number): Promise<string | null> => {
		try {
			const raw = await readFile(`/proc/${pid}/cmdline`, "utf8");
			const argv = raw.split("\0").filter((part) => part.length > 0);
			if (argv.length > 0) {
				return argv.join(" ");
			}
		} catch {
			// No /proc (macOS dev host) or the pid is gone — try ps, which
			// distinguishes those two for us by failing on a dead pid.
		}
		return await new Promise<string | null>((resolve) => {
			execFile(
				"ps",
				["-ww", "-p", String(pid), "-o", "command="],
				{ maxBuffer: 1024 * 1024 },
				(err, stdout) => {
					if (err) {
						resolve(null);
						return;
					}
					const line = stdout.trim();
					resolve(line.length > 0 ? line : null);
				},
			);
		});
	};
}
