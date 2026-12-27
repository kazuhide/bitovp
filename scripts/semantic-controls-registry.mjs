const missingArtifactFact =
	"artifact constraints distinguishes measured null, a missing fact and an optional absence";
const unresolvedArtifactPath =
	"artifact constraints rejects noncanonical paths and binds checks to own facts";
const fatalWaiver =
	"keeps an approved fatal waiver blocking publication and the QC verdict";

const publicationCanceled =
	"keeps an accepted cancellation blocking File QC publication";

const fileQcSuite = {
	workspace: "@bitovp/core",
	directory: "packages/core",
	files: { "src/file-qc/file-qc.test.ts": 11 },
	cases: [
		"artifact constraints parses profile-grade defaults and compares decimal and rational endpoints exactly",
		missingArtifactFact,
		unresolvedArtifactPath,
		"artifact constraints rejects invalid bounds, operators and malformed string scalars",
		"artifact constraints rejects null characters in authored text while preserving scalar measurements",
		"artifact constraints never substitutes a regex match for another fact or pattern",
		"File QC profile rules supplies an empty region policy and explicit named rule settings",
		"File QC profile rules rejects duplicate rules, mismatched versions and invalid exclusion intervals",
		"requires an actual terminal output report even when the identity and findings match",
		fatalWaiver,
		publicationCanceled,
	],
	timeoutMs: 60_000,
};

/** Fixed product faults, qualified against identical complete suites. No provider or media work. */
const controls = [
	{
		id: "tenant-dispatch-ownership",
		purpose:
			"Foreign organization/resource pairs must not reach a worker processor.",
		workspace: "@bitovp/worker",
		directory: "apps/worker",
		files: {
			"src/tenant/consumer.test.ts": 22,
		},
		source: "apps/worker/src/tenant/consumer.ts",
		anchor: "await assertTenantJobOwned(deps.prisma, key, envelope.payload);",
		replacement: "void envelope.payload;",
		cases: [
			"tenant consumer admission unwraps only after checking the owning row and retains BullMQ identity",
			"tenant consumer admission a forged org/resource pair never reaches the processor or provider",
			"tenant consumer admission missing context fails closed; an explicit legacy admission is default-org only",
			"tenant consumer admission a manually named sweep cannot invoke the system dispatcher",
			"liveChannel rejects foreign primary identity before processor",
			"vmafRunner rejects foreign primary identity before processor",
			"feederManager rejects foreign primary identity before processor",
			"storageInspect rejects foreign primary identity before processor",
			"vodInputPreview rejects foreign primary identity before processor",
			"slateNormalize rejects foreign primary identity before processor",
			"usageStatistics rejects foreign primary identity before processor",
			"notify rejects foreign primary identity before processor",
			"startup batch cannot use another tenant's saved configuration",
			"trusted repeatables visit each organization without sharing mutable scope",
			"returns unclaimed starts to BullMQ if SIGTERM wins tenant admission, while still admitting stops",
			"reserves one feeder STOP slot globally, delays excess starts and releases capacity",
			"fresh inactive metadata suppresses pending VOD before SDK execution and persists ERROR",
			"inactive multi-encoding VOD that 'owns a durable STOP' follows scoped cleanup admission",
			"inactive multi-encoding VOD that 'has an accepted cancel' follows scoped cleanup admission",
			"inactive multi-encoding VOD that 'belongs to another organization' follows scoped cleanup admission",
			"an ordinary Cancel winning the inactive VOD terminal CAS keeps its only delivery",
			"inactive organization still accepts STOP and in-flight provider continuation",
		],
		failures: {
			"returns unclaimed starts to BullMQ if SIGTERM wins tenant admission, while still admitting stops": `Error: promise resolved "'stop'" instead of rejecting`,
			"tenant consumer admission unwraps only after checking the owning row and retains BullMQ identity":
				'AssertionError: expected "vi.fn()" to be called with arguments: [ { …(2) } ]',
			"tenant consumer admission a forged org/resource pair never reaches the processor or provider":
				'Error: promise resolved "{ …(3) }" instead of rejecting',
			"liveChannel rejects foreign primary identity before processor":
				'Error: promise resolved "undefined" instead of rejecting',
			"vmafRunner rejects foreign primary identity before processor":
				'Error: promise resolved "undefined" instead of rejecting',
			"feederManager rejects foreign primary identity before processor":
				'Error: promise resolved "undefined" instead of rejecting',
			"storageInspect rejects foreign primary identity before processor":
				'Error: promise resolved "undefined" instead of rejecting',
			"vodInputPreview rejects foreign primary identity before processor":
				'Error: promise resolved "undefined" instead of rejecting',
			"slateNormalize rejects foreign primary identity before processor":
				'Error: promise resolved "undefined" instead of rejecting',
			"usageStatistics rejects foreign primary identity before processor":
				'Error: promise resolved "undefined" instead of rejecting',
			"notify rejects foreign primary identity before processor":
				'Error: promise resolved "undefined" instead of rejecting',
			"startup batch cannot use another tenant's saved configuration":
				'Error: promise resolved "undefined" instead of rejecting',
			"fresh inactive metadata suppresses pending VOD before SDK execution and persists ERROR":
				'Error: promise resolved "undefined" instead of rejecting',
			"inactive multi-encoding VOD that 'belongs to another organization' follows scoped cleanup admission":
				"Error: expected [Function] to throw error including 'Tenant resource unavailable' but got 'Organization is inactive; new work wa…'",
			"an ordinary Cancel winning the inactive VOD terminal CAS keeps its only delivery":
				'AssertionError: expected "vi.fn()" to be called 2 times, but got 1 times',
		},
		timeoutMs: 60000,
	},
	{
		id: "paid-start-single-send",
		purpose:
			"An ambiguous START, STOP or Live RESTART response must not replay the request.",
		workspace: "@bitovp/worker",
		directory: "apps/worker",
		files: {
			"src/orchestrator/retrying-fetch.test.ts": 32,
		},
		source: "apps/worker/src/orchestrator/retrying-fetch.ts",
		anchor:
			'return (\n\t\tSTART_PATH.test(path) ||\n\t\t(method === "POST" && ENCODING_STOP_RESTART_PATH.test(path))\n\t);',
		replacement: "return false;",
		cases: [
			"does not replay an ambiguous encoding stop POST through retry or redirect",
			"does not replay an ambiguous encoding live/stop POST through retry or redirect",
			"does not replay an ambiguous encoding live/restart POST through retry or redirect",
			"never resends or redirects an ambiguous Progressive TS ID3 frame-id POST",
			"never resends or redirects an ambiguous Progressive TS ID3 plain-text POST",
			"never resends or redirects an ambiguous Progressive TS ID3 raw POST",
			"closes a refused child POST response when its durable journal loses the lease",
			"journals a real child POST refusal before its response body breaks and never follows a redirect",
			"createRetryingFetch refuses RTMP reassignment retries with URL query/trailing slash, while preserving reads",
			"createRetryingFetch retries a transport rejection and returns the eventual response",
			"createRetryingFetch retries only reads on an attempt-owned manifest request (POST)",
			"createRetryingFetch retries only reads on an attempt-owned manifest request (DELETE)",
			"createRetryingFetch retries only reads on an attempt-owned manifest request (GET)",
			"createRetryingFetch gives up after the attempt budget and rethrows the LAST error",
			"createRetryingFetch does NOT retry a response that arrived, whatever its status",
			"createRetryingFetch backs off exponentially from the base delay",
			"createRetryingFetch attempts: 1 disables retrying entirely",
			"createRetryingFetch reports GET when init carries no method",
			"createRetryingFetch never blind-retries a verification-stamped create whose response was lost",
			"createBitmovinSdkOps wiring survives a dropped connection on a real ops call",
			"createHlsManifest reconciliation adopts an existing manifest instead of creating a second one",
			"createHlsManifest reconciliation does NOT adopt a manifest at a DIFFERENT path on the same output",
			"createHlsManifest reconciliation creates anyway when the lookup itself fails — a 503 must not fail the step",
			"createHlsManifest reconciliation is not masked by an id-less match earlier on the page",
			"createHlsManifest reconciliation creates when nothing matches this output",
			"createHlsManifest reconciliation adopts after a lost response — the exact failure seen in production",
			"createHlsManifest reconciliation rethrows when the create failed AND nothing exists",
			"a START is never retried — VOD or live sends live/start exactly ONCE and propagates the rejection",
			"a START is never retried — VOD or live sends live/hd/start exactly ONCE and propagates the rejection",
			"a START is never retried — VOD or live sends a VOD start exactly ONCE too",
			"a START is never retried — VOD or live still retries the create that motivated the retry in the first place",
			"a START is never retried — VOD or live classifies the shapes a URL can take, so a guard cannot be slipped past",
		],
		failures: {
			"does not replay an ambiguous encoding stop POST through retry or redirect":
				'AssertionError: expected "vi.fn()" to be called 1 times, but got 3 times',
			"does not replay an ambiguous encoding live/stop POST through retry or redirect":
				'AssertionError: expected "vi.fn()" to be called 1 times, but got 3 times',
			"does not replay an ambiguous encoding live/restart POST through retry or redirect":
				'AssertionError: expected "vi.fn()" to be called 1 times, but got 3 times',
			"a START is never retried — VOD or live sends live/start exactly ONCE and propagates the rejection":
				"AssertionError: a live start must be attempted once: expected 3 to be 1 // Object.is equality",
			"a START is never retried — VOD or live sends live/hd/start exactly ONCE and propagates the rejection":
				"AssertionError: a live start must be attempted once: expected 3 to be 1 // Object.is equality",
			"a START is never retried — VOD or live sends a VOD start exactly ONCE too":
				"AssertionError: expected 3 to be 1 // Object.is equality",
			"a START is never retried — VOD or live classifies the shapes a URL can take, so a guard cannot be slipped past":
				"AssertionError: expected true to be false // Object.is equality",
		},
		timeoutMs: 60000,
	},
	{
		id: "hdr-result-segregation",
		purpose:
			"Imported reports must group every result by its retained measurement context.",
		workspace: "@bitovp/web",
		directory: "apps/web",
		files: {
			"src/app/qc/compare/compare-views.test.tsx": 37,
		},
		source: "apps/web/src/app/qc/compare/compare-client.tsx",
		anchor: "const context = hdrMeasurementContext(job, item.result);",
		replacement: "const context = hdrMeasurementContext(job, job.results[0]);",
		cases: [
			"CompareClient requires verified Live scoring before adding a legacy row to a comparison",
			"CompareClient embeds three source outputs while keeping HDR and SDR score panels separate",
			"CompareClient does not silently omit a live report from source-output playback",
			"CompareClient separates incompatible HDR measurement contexts (HLG=false)",
			"CompareClient separates incompatible HDR measurement contexts (HLG=true)",
			"CompareClient separates mixed contexts within an imported report",
			"CompareClient keeps an unverified HDR model separate from retained HDR measurement evidence",
			"CompareClient keeps incompatible measurement preview candidates in their own panels",
			"CompareClient compares CAMBI-only reports without a VMAF clock and disambiguates shared result IDs",
			"CompareClient rejects mixed metric selections instead of silently dropping the CAMBI-only report",
			"CompareClient shows CAMBI for only the visible combined-report VMAF series",
			"CompareClient connects selected reports to their on-demand comparison videos",
			"CompareClient overlays one line per (job × rendition) series for the fetched jobs",
			"CompareClient hides a series' line when its legend checkbox is unticked",
			"CompareClient shows the guard when fewer than two ids are supplied",
			"CompareClient dedupes repeated ids — two distinct ids required after dedupe",
			"CompareClient skips a 404 job and notes it while still rendering the rest",
			"CompareClient notes a job that loaded with zero results",
			"CompareClient keeps comparable results on one chart alongside an empty report (HDR=false)",
			"CompareClient keeps comparable results on one chart alongside an empty report (HDR=true)",
			"CompareClient disambiguates two distinct jobs that share an encoding name (re-runs) with the short id",
			"CompareClient — reference display sizes warns when same-generation reports use different reference display sizes",
			"CompareClient — reference display sizes stays quiet for equal square-pixel canvases across old and new reports",
			"CompareClient — mixed scoring generations warns when the loaded reports span generations",
			"CompareClient — mixed scoring generations treats a report with no version as generation 1",
			"CompareClient — mixed scoring generations stays quiet for a uniform set",
			"compare — mixed VMAF models warns when the loaded reports were scored with different models",
			"compare — mixed VMAF models is a separate warning from the generation one, and both can show at once",
			"compare — mixed VMAF models stays quiet when every report shares a model",
			"compare — mixed frame subsampling warns when a subsampled report is charted against a full-precision one",
			"compare — mixed frame subsampling stays quiet when both reports are full precision, however that is spelled",
			"compare — mixed frame subsampling shows all three warnings at once when all three axes differ",
			"compare — attributing a model to each report puts the model in every series label when the set is mixed",
			"compare — attributing a model to each report leaves labels short when every report shares a model",
			"ladder chart — the omitted renditions are NAMED (ux inventory #11) opens the dropped list on click, each name once — not doubled",
			"resets series selection when the URL changes to a different comparison",
			"lets an operator retry failed comparison reads without discarding loaded reports",
		],
		failures: {
			"CompareClient separates mixed contexts within an imported report":
				'TestingLibraryElementError: Unable to find an accessible element with the role "region" and name `/clip-low.*HDR PQ/`',
		},
		timeoutMs: 60000,
	},
	{
		id: "abort-retains-process-ownership",
		purpose:
			"A child abort/error must not resolve work before its close event.",
		workspace: "@bitovp/worker",
		directory: "apps/worker",
		files: {
			"src/feeder/process-runner-abort.test.ts": 20,
		},
		source: "apps/worker/src/feeder/process-runner.ts",
		anchor: "aborted = true;",
		replacement:
			"aborted = true;\nresolve({ code: null, stdout, stderr: err.message });",
		cases: [
			"streaming process exit keeps a spawned publisher owned after both termination signals are denied",
			"one-shot abort grace ownership holds an opted-in child when its first SIGTERM attempt emits a normal error",
			"one-shot abort grace ownership sends one hard kill at the deadline but retains ownership until close",
			"one-shot abort grace ownership clears the deadline on exit even while stdio keeps close pending",
			"one-shot abort grace ownership does not schedule a stale kill when abort follows exit",
			"one-shot abort grace ownership clears the deadline after a fast aborted close",
			"one-shot abort grace ownership does not create a deadline for the default SIGTERM-only behavior",
			"one-shot abort grace ownership settles an unspawned child without an abort deadline",
			"one-shot abort grace ownership retains ownership after hard-kill failure (emit)",
			"one-shot abort grace ownership retains ownership after hard-kill failure (throw)",
			"one-shot abort grace ownership retains ownership after hard-kill failure (return false)",
			"one-shot abort grace ownership does not restart the deadline after another abort error",
			"one-shot abort grace ownership accepts the largest safe timer without wrapping to an immediate kill",
			"one-shot abort grace ownership rejects an invalid grace before creating a child (0)",
			"one-shot abort grace ownership rejects an invalid grace before creating a child (-1)",
			"one-shot abort grace ownership rejects an invalid grace before creating a child (0.5)",
			"one-shot abort grace ownership rejects an invalid grace before creating a child (NaN)",
			"one-shot abort grace ownership rejects an invalid grace before creating a child (Infinity)",
			"one-shot abort grace ownership rejects an invalid grace before creating a child (2147483648)",
			"does not spawn when cancellation was already observed at the launch boundary",
		],
		failures: {
			"one-shot abort grace ownership holds an opted-in child when its first SIGTERM attempt emits a normal error":
				"AssertionError: a failed initial signal must not release a live child: expected true to be false // Object.is equality",
			"one-shot abort grace ownership sends one hard kill at the deadline but retains ownership until close":
				"AssertionError: expected true to be false // Object.is equality",
			"one-shot abort grace ownership clears the deadline on exit even while stdio keeps close pending":
				"AssertionError: expected true to be false // Object.is equality",
			"one-shot abort grace ownership retains ownership after hard-kill failure (emit)":
				"AssertionError: expected true to be false // Object.is equality",
			"one-shot abort grace ownership retains ownership after hard-kill failure (throw)":
				"AssertionError: expected true to be false // Object.is equality",
			"one-shot abort grace ownership retains ownership after hard-kill failure (return false)":
				"AssertionError: expected true to be false // Object.is equality",
		},
		timeoutMs: 60000,
	},
	{
		id: "release-missing-outcomes",
		purpose:
			"A release requires a fresh, verified result for every required scenario.",
		workspace: "@bitovp/worker",
		directory: "apps/worker",
		files: {
			"src/verify/runner-release-acceptance.test.ts": 38,
		},
		source: "apps/worker/src/verify/runner.ts",
		anchor:
			"if (releaseMode && !releaseAcceptancePasses(report, only ?? [])) return 1;",
		replacement: "void releaseAcceptancePasses;",
		cases: [
			"verify run release acceptance rejects invalid single-pass options before opening the DB (case 0)",
			"verify run release acceptance rejects invalid single-pass options before opening the DB (case 1)",
			"verify run release acceptance rejects invalid single-pass options before opening the DB (case 2)",
			"verify run release acceptance rejects invalid single-pass options before opening the DB (case 3)",
			"verify run release acceptance rejects invalid single-pass options before opening the DB (case 4)",
			"verify run release acceptance rejects invalid single-pass options before opening the DB (case 5)",
			"verify run release acceptance rejects invalid single-pass options before opening the DB (case 6)",
			"verify run release acceptance rejects invalid single-pass options before opening the DB (case 7)",
			"verify run release acceptance rejects invalid single-pass options before opening the DB (case 8)",
			"verify run release acceptance keeps the release selection and budget with liveFeedOnce=false",
			"verify run release acceptance keeps the release selection and budget with liveFeedOnce=true",
			"verify run release acceptance refuses missing scope before opening the database",
			"verify run release acceptance refuses empty scope before opening the database",
			"verify run release acceptance refuses blank entry before opening the database",
			"verify run release acceptance refuses duplicate scenario before opening the database",
			"verify run release acceptance refuses duplicate flag before opening the database",
			"verify run release acceptance refuses unsafe scenario before opening the database",
			"verify run release acceptance refuses unknown scenario before opening the database",
			"verify run release acceptance refuses dry run before opening the database",
			"verify run release acceptance refuses resume before opening the database",
			"verify run release acceptance refuses resume without an argument before opening the database",
			"verify run release acceptance refuses unbound observation before opening the database",
			"verify run release acceptance refuses unobserved publication scope before opening the database",
			"verify run release acceptance refuses missing release seal authority before opening the database",
			"verify run release acceptance fails a release when all required outcomes are SKIP",
			"verify run release acceptance fails a release when all required outcomes are WARN",
			"verify run release acceptance fails a release without any outcomes",
			"verify run release acceptance fails a release when the required scenario is absent despite a PASS",
			"verify run release acceptance fails a release with duplicate required outcomes",
			"verify run release acceptance fails a release if a required PASS came from a prior run",
			"verify run release acceptance fails a release without a cleaned paid-resource intent for the PASS",
			"verify run release acceptance fails a release without HMAC outcome authority",
			"verify run release acceptance fails a release without the required retained plan and report",
			"verify run release acceptance fails release acceptance for an unknown verifier build or migration drift",
			"verify run release acceptance allows the exact verified release scope while another scenario was skipped",
			"verify run release acceptance fails a release even with PASS outcomes when the signed verdict is absent",
			"verify run release acceptance fails a release when the signed acceptance covers different scenarios",
			"verify run release acceptance preserves normal completion for selective WARN and SKIP results",
		],
		failures: {
			"verify run release acceptance keeps the release selection and budget with liveFeedOnce=false":
				"AssertionError: expected +0 to be 1 // Object.is equality",
			"verify run release acceptance keeps the release selection and budget with liveFeedOnce=true":
				"AssertionError: expected +0 to be 1 // Object.is equality",
			"verify run release acceptance fails a release when all required outcomes are SKIP":
				"AssertionError: expected +0 to be 1 // Object.is equality",
			"verify run release acceptance fails a release when all required outcomes are WARN":
				"AssertionError: expected +0 to be 1 // Object.is equality",
			"verify run release acceptance fails a release without any outcomes":
				"AssertionError: expected +0 to be 1 // Object.is equality",
			"verify run release acceptance fails a release when the required scenario is absent despite a PASS":
				"AssertionError: expected +0 to be 1 // Object.is equality",
			"verify run release acceptance fails a release with duplicate required outcomes":
				"AssertionError: expected +0 to be 1 // Object.is equality",
			"verify run release acceptance fails a release if a required PASS came from a prior run":
				"AssertionError: expected +0 to be 1 // Object.is equality",
			"verify run release acceptance fails a release without a cleaned paid-resource intent for the PASS":
				"AssertionError: expected +0 to be 1 // Object.is equality",
			"verify run release acceptance fails a release without HMAC outcome authority":
				"AssertionError: expected +0 to be 1 // Object.is equality",
			"verify run release acceptance fails a release without the required retained plan and report":
				"AssertionError: expected +0 to be 1 // Object.is equality",
			"verify run release acceptance fails release acceptance for an unknown verifier build or migration drift":
				"AssertionError: expected +0 to be 1 // Object.is equality",
			"verify run release acceptance fails a release even with PASS outcomes when the signed verdict is absent":
				"AssertionError: expected +0 to be 1 // Object.is equality",
			"verify run release acceptance fails a release when the signed acceptance covers different scenarios":
				"AssertionError: expected +0 to be 1 // Object.is equality",
		},
		timeoutMs: 60000,
	},
	{
		...fileQcSuite,
		id: "file-qc-fatal-waiver",
		purpose:
			"An approved waiver must leave a fatal finding blocking publication.",
		source: "packages/core/src/file-qc/verdict.ts",
		anchor: 'if (finding.severity === "FATAL") return true;',
		replacement:
			'if (finding.severity === "FATAL" && typeof finding.review === "string") return true;',
		failures: {
			[fatalWaiver]:
				"AssertionError: An approved fatal waiver must keep publication blocked: expected true to be false // Object.is equality",
		},
	},
	{
		...fileQcSuite,
		id: "file-qc-required-artifact-evidence",
		purpose: "Required DeliverySpec v2 artifact facts must be measured.",
		source: "packages/core/src/file-qc/spec-v2.ts",
		anchor:
			'return constraint.requireMeasured ? "unmeasuredFail" : "skippedOptional";',
		replacement:
			'return constraint.requireMeasured ? "pass" : "skippedOptional";',
		failures: {
			[missingArtifactFact]:
				"AssertionError: A required artifact fact must be measured: expected true to be false // Object.is equality",
			[unresolvedArtifactPath]:
				"AssertionError: expected 'pass' to be 'unmeasuredFail' // Object.is equality",
		},
	},
	{
		...fileQcSuite,
		id: "file-qc-publication-cancellation",
		purpose:
			"An accepted cancellation must prevent authorization of File QC publication.",
		source: "packages/core/src/file-qc/publication-fence.ts",
		anchor: "ownsLease &&\n\t\t!cancelPending &&",
		replacement: "ownsLease &&",
		failures: {
			[publicationCanceled]:
				"AssertionError: An accepted cancellation must keep publication blocked: expected true to be false // Object.is equality",
		},
	},
];
export const CONTROLS = Object.freeze(
	controls.map((control) =>
		Object.freeze({
			...control,
			files: Object.freeze(control.files),
			cases: Object.freeze(control.cases),
			failures: Object.freeze(control.failures),
		}),
	),
);
