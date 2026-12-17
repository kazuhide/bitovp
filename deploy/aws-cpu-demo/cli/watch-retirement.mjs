import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// MaximumEventAgeInSeconds + forwarder timeout + three minutes for delivery
// and SQS count propagation. Both timestamps come from S3, never a workstation.
const retirementMs = (21600 + 120 + 180) * 1000;
const digest = (value) => createHash("sha256").update(value).digest("hex");
function check(ok, message) {
	if (!ok) throw new Error(message);
}

export function watchRetirement(aws, stackId, output, recoverEdit) {
	const {
		TenantCode: tenant,
		WatchForwarderLambdaArn: arn,
		WatchFailureQueueUrl: queue,
		ArtifactBucket: bucket,
	} = output;
	const identity =
		/^arn:aws:cloudformation:ap-northeast-1:(\d{12}):stack\/bitovp-((?:dev|t)\d{2,6})\/([a-f0-9-]{36})$/.exec(
			stackId,
		);
	check(
		identity &&
			identity[2] === tenant &&
			arn ===
				`arn:aws:lambda:ap-northeast-1:${identity[1]}:function:bitovp-${tenant}-watch` &&
			queue?.endsWith(`/${identity[1]}/bitovp-${tenant}-watch-failures`) &&
			bucket,
		"Missing or inconsistent Watch stack identity",
	);
	const scope = digest(JSON.stringify([stackId, arn, queue]));
	const key = [
		"--bucket",
		bucket,
		"--key",
		`bitovp/${tenant}/watch-retirement/${identity[3]}`,
		"--expected-bucket-owner",
		identity[1],
	];
	function load() {
		let head;
		try {
			head = aws("s3api", "head-object", key);
		} catch (error) {
			// Without s3:ListBucket, missing objects also return 403. Never overwrite
			// an unreadable marker: the first write requires If-None-Match.
			if (["403", "404", "NoSuchKey"].includes(error.awsCode))
				return { state: "unknown" };
			throw error;
		}
		const { state, since, binding } = head.Metadata ?? {};
		const modified = Date.parse(head.LastModified);
		check(
			binding === scope &&
				head.ETag &&
				Number.isFinite(modified) &&
				["editing", "open", "detached", "deleting"].includes(state),
			"Invalid Watch retirement record",
		);
		const start = since === undefined ? modified : Number(since);
		check(
			Number.isSafeInteger(start) && start > 0 && start <= modified,
			"Invalid Watch retirement date",
		);
		return {
			state,
			etag: head.ETag,
			modified,
			...(["detached", "deleting"].includes(state) ? { start } : {}),
		};
	}
	function save(previous, state, start) {
		const dir = mkdtempSync(join(tmpdir(), "bitovp-watch-state-"));
		try {
			// Metadata alone does not change the ETag. Give every CAS a unique body.
			const file = join(dir, "nonce");
			writeFileSync(file, randomUUID(), { mode: 0o600 });
			const result = aws("s3api", "put-object", [
				...key,
				"--body",
				file,
				"--server-side-encryption",
				"AES256",
				"--metadata",
				JSON.stringify({
					binding: scope,
					state,
					...(start ? { since: String(start) } : {}),
				}),
				...(previous.etag
					? ["--if-match", previous.etag]
					: ["--if-none-match", "*"]),
			]);
			const fresh = load();
			check(
				result.ETag && result.ETag === fresh.etag && fresh.state === state,
				"Concurrent Watch update. Check status before retrying.",
			);
			return fresh;
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
	function noPermissions() {
		try {
			const result = aws("lambda", "get-policy", ["--function-name", arn]);
			const policy = JSON.parse(result.Policy);
			return Array.isArray(policy.Statement) && policy.Statement.length === 0;
		} catch (error) {
			if (error.awsCode === "ResourceNotFoundException") return true;
			throw error;
		}
	}
	function describe(marker = load()) {
		return {
			state: marker.state,
			...(marker.start
				? {
						deleteAfter: new Date(marker.start + retirementMs).toISOString(),
					}
				: {}),
		};
	}
	// A crashed editor is never silently assumed dead. Recovery takes the
	// exact observed ETag and resets the entire retirement interval.
	function edit(detach, operation) {
		const previous = load();
		check(previous.state !== "deleting", "Watch stack is being deleted");
		if (previous.state === "editing") {
			const token = digest(previous.etag).slice(0, 16);
			check(
				recoverEdit === token,
				`Watch edit in progress. ONLY after verifying the editor has exited, retry with WATCH_EDIT_RECOVERY=${token}.`,
			);
		}
		const held = save(previous, "editing");
		let detached = false;
		let updated;
		try {
			operation();
			detached = detach && noPermissions();
		} finally {
			updated = save(held, detached ? "detached" : "open");
		}
		return describe(updated);
	}
	function ready() {
		const marker = load();
		check(
			marker.state !== "editing",
			"Watch edit in progress. Finish watch-detach-bucket before deleting.",
		);
		if (!noPermissions()) {
			if (marker.start) save(marker, "open");
			throw new Error(
				`External permissions remain. Run scripts/aws-demo.sh watch-detach-bucket ${tenant} <bucket> first.`,
			);
		}
		// Start a conservative window for older or manually detached stacks.
		// Touching the marker with If-Match also supplies a fresh server clock.
		const proof = save(
			marker,
			marker.state === "deleting" ? "deleting" : "detached",
			marker.start,
		);
		check(
			proof.modified >= proof.start + retirementMs,
			`Watch deliveries may still be pending. Keep the queue and retry stack-delete after ${describe(proof).deleteAfter}.`,
		);
		return proof;
	}
	function seal(proof) {
		if (!noPermissions()) {
			save(proof, "open");
			throw new Error("External Watch permissions changed during shutdown");
		}
		// Prevent all subsequent CLI attachments, including during CloudFormation
		// deletion. Even a complete attach/detach between the two scans changes ETag.
		save(proof, "deleting", proof.start);
	}
	return { describe, edit, ready, seal };
}
