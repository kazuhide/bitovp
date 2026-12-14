import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");

/** Build only from an explicit fixture command. The adapter stays out of the
 * normal Docker context and the product FFmpeg remains at its original path. */
export function fixtureDockerfile(directory, source = "Dockerfile", nativeTools = false) {
	if (source !== "Dockerfile" && source !== "Dockerfile.web")
		throw new Error("Unsupported fixture Dockerfile");
	const output = resolve(directory, `${source}.fixtures`);
	let original = readFileSync(resolve(root, source), "utf8");
	if (source === "Dockerfile.web" && nativeTools) {
		// In CI both services can consume the same verified export directly.
		// Only the source paths differ in a native export and a worker image.
		const tools = "COPY --from=worker-tools /usr/local/bin/ffmpeg /usr/local/bin/ffprobe ";
		const licenses = "COPY --from=worker-tools /usr/local/share/licenses/ ";
		if (!original.includes(tools) || !original.includes(licenses))
			throw new Error("Unexpected Web media context");
		original = original
			.replace(tools, "COPY --from=worker-tools /bin/ffmpeg /bin/ffprobe ")
			.replace(licenses, "COPY --from=worker-tools /share/licenses/ ");
	}
	const adapter = readFileSync(resolve(import.meta.dirname, "ffmpeg.py"), "utf8");
	if (/^PY$/m.test(adapter)) throw new Error("Unexpected heredoc delimiter");
	const overlay = `
# Headless media fixtures only. Preserve the product command and binary.
USER root
RUN apt-get update \\
    && apt-get install -y --no-install-recommends ffmpeg python3 \\
    && rm -rf /var/lib/apt/lists/* \\
    && mkdir -p /opt/fixture/bin \\
    && test -x /usr/local/bin/ffmpeg \\
    && ln -s /usr/local/bin/ffmpeg /opt/fixture/bin/ffmpeg-lgpl
COPY --chmod=0755 <<'PY' /opt/fixture/bin/ffmpeg
${adapter.trimEnd()}
PY
LABEL stream.bitovp.test-only="headless-avc"
ENV PATH="/opt/fixture/bin:\${PATH}" FFMPEG_PATH=/opt/fixture/bin/ffmpeg
USER node
`;
	writeFileSync(output, original + overlay, { mode: 0o600, flag: "wx" });
	return output;
}
