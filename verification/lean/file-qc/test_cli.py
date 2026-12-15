"""Run the versioned File QC fixtures against the compiled Lean executable."""

import json
import subprocess
import unittest
from pathlib import Path

from fixtures_artifact import artifact_cases
from fixtures_regions import region_cases
from fixtures_signals import signal_cases

ROOT = Path(__file__).resolve().parent
ORACLE = ROOT / ".lake/build/bin/bitovp-file-qc-oracle"


def request(operation, data):
    return dict(schemaVersion=1, operation=operation, input=data)


def invoke(data):
    return subprocess.run(
        [str(ORACLE)], input=data, capture_output=True, text=True, timeout=15, check=False
    )


def finding(severity, *, rule="AUDIO_SILENCE", review="OPEN", ignored=False):
    return dict(id="finding", ruleId=rule, severity=severity, ignoredByRegion=ignored, review=review)


def identity(**changes):
    target = dict(
        orgId="organization",
        credentialId="credential",
        namespaceId="store",
        bucket="bucket",
        key="output.mov",
        objectVersion="version",
        sha256="1" * 64,
        profileDigest="2" * 64,
        algorithmVersion="q1",
    )
    return target | changes


def completed(report_id, target, findings):
    return dict(reportId=report_id, target=target, direction="OUTPUT", findings=findings)


APPROVAL = dict(actor="operator", reason="Reviewed against the source")
WAIVED = dict(WAIVED=dict(approval=APPROVAL))
BLANK_WAIVER = dict(WAIVED=dict(approval=APPROVAL | dict(reason=" \u3000\t")))
BLANK_ACTOR = dict(WAIVED=dict(approval=APPROVAL | dict(actor="\u00a0\u2028")))


def verdict_cases():
    def verdict(findings, rules=(), enabled=True):
        return dict(findings=findings, remediableRules=list(rules), remediationEnabled=enabled)

    reviews = [
        ("open", "OPEN", False),
        ("confirmed", "CONFIRMED", False),
        ("dismissed", "FALSE_POSITIVE", True),
        ("waived", WAIVED, True),
        ("blank reason", BLANK_WAIVER, False),
        ("blank actor", BLANK_ACTOR, False),
    ]
    active_outcomes = dict(INFO="PASS", WARN="PASS_WITH_WARNINGS", ERROR="FAIL", FATAL="FAIL")
    for severity, active in active_outcomes.items():
        for name, review, dismissed in reviews:
            for ignored in (False, True):
                expected = "PASS" if ignored or (dismissed and severity != "FATAL") else active
                yield (
                    f"{severity}, {name}, ignored={ignored}",
                    "verdict",
                    verdict([finding(severity, review=review, ignored=ignored)]),
                    expected,
                )

    silence = finding("ERROR")
    black = finding("ERROR", rule="VIDEO_BLACK_FRAME")
    fatal = finding("FATAL", review=WAIVED)
    rules = ["AUDIO_SILENCE", "VIDEO_BLACK_FRAME"]
    for name, data, expected in [
        ("empty findings", verdict([]), "PASS"),
        ("all errors covered", verdict([silence, black], rules), "NEEDS_REMEDIATION"),
        ("incomplete remediation coverage", verdict([silence, black], rules[:1]), "FAIL"),
        ("remediation disabled", verdict([silence, black], rules, False), "FAIL"),
        ("fatal alongside covered errors", verdict([silence, black, fatal], rules), "FAIL"),
        ("only waived errors", verdict([silence | dict(review=WAIVED)], rules), "PASS"),
        ("only warnings", verdict([finding("WARN")], rules), "PASS_WITH_WARNINGS"),
    ]:
        yield name, "verdict", data, expected


def publish_cases():
    target = identity()
    report = completed("measured-report", target, [])
    override = dict(reportId=report["reportId"], approval=APPROVAL)
    data = dict(mode="BLOCK_PUBLISH", expected=target, report=report, override=None)
    cases = [
        ("exact completed report", data, True),
        ("intake cannot certify output", data | dict(report=report | dict(direction="INTAKE")), False),
        ("waiting for report", data | dict(report=None), False),
        ("override before completed report", data | dict(report=None, override=override), False),
        ("mark only", data | dict(mode="MARK_ONLY", report=None), True),
        ("blank report ID", data | dict(report=report | dict(reportId="\u3000")), False),
        ("warnings", data | dict(report=report | dict(findings=[finding("WARN")])), True),
        ("error", data | dict(report=report | dict(findings=[finding("ERROR")])), False),
        ("blank waiver", data | dict(report=report | dict(findings=[finding("ERROR", review=BLANK_WAIVER)])), False),
        ("valid waiver", data | dict(report=report | dict(findings=[finding("ERROR", review=WAIVED)])), True),
    ]
    with_error = data | dict(report=report | dict(findings=[finding("ERROR")]))
    cases.extend([
        ("audited override", with_error | dict(override=override), True),
        ("override for another report", with_error | dict(override=override | dict(reportId="old-report")), False),
        ("blank override reason", with_error | dict(override=override | dict(approval=BLANK_WAIVER["WAIVED"]["approval"])), False),
        ("one frame missing", data | dict(report=report | dict(findings=[finding("ERROR", rule="OUTPUT_DURATION_FRAME_DELTA")])), False),
    ])
    for name, review in [("waived", WAIVED), ("dismissed", "FALSE_POSITIVE"), ("open", "OPEN")]:
        failed = report | dict(findings=[finding("FATAL", review=review)])
        cases.append((f"fatal {name} with override", data | dict(report=failed, override=override), False))
    for key in target:
        replacement = "9" * 64 if key in {"sha256", "profileDigest"} else "different"
        different = report | dict(target=target | {key: replacement})
        cases.append((f"mismatched {key}", data | dict(report=different, override=override), False))
    for key, value in [("objectVersion", ""), ("sha256", "g" * 64), ("profileDigest", "9" * 63)]:
        invalid = target | {key: value}
        cases.append((f"malformed {key}", data | dict(expected=invalid, report=report | dict(target=invalid)), False))
    for name, payload, accepted in cases:
        yield name, "publish", payload, accepted


def remediation_cases():
    target = identity()
    address = dict(namespaceId=target["namespaceId"], bucket=target["bucket"], key=target["key"])
    destination = dict(orgId=target["orgId"], credentialId=target["credentialId"], object=address)
    source = destination | dict(object=address | dict(key="original.mov"))
    step = dict(source=source, destination=destination, validationDirection="OUTPUT", attempt=0, maxAttempts=2)
    post_qc = completed("remediated-report", target, [])
    data = dict(step=step, output=target, postQc=post_qc)
    variants = [
        ("pass", {}, 1, True),
        ("final allowed attempt", dict(step=step | dict(attempt=1)), 2, True),
        ("exhausted", dict(step=step | dict(attempt=2)), None, False),
        ("retry disabled", dict(step=step | dict(maxAttempts=0)), None, False),
        ("same object", dict(step=step | dict(source=destination)), None, False),
        ("same object with credential alias", dict(step=step | dict(source=destination | dict(credentialId="alias"))), None, False),
        ("unresolved storage namespace", dict(step=step | dict(source=source | dict(object=address | dict(namespaceId="")))), None, False),
        ("foreign destination org", dict(step=step | dict(destination=destination | dict(orgId="other"))), None, False),
        ("output not stored", dict(output=None), 1, False),
        ("valid intake remediation", dict(step=step | dict(validationDirection="INTAKE"),
                                         postQc=post_qc | dict(direction="INTAKE")), 1, True),
        ("wrong validation direction", dict(postQc=post_qc | dict(direction="INTAKE")), 1, False),
        ("post QC pending", dict(postQc=None), 1, False),
        ("different certificate hash", dict(postQc=post_qc | dict(target=identity(sha256="3" * 64))), 1, False),
        ("different certificate version", dict(postQc=post_qc | dict(target=identity(objectVersion="old"))), 1, False),
    ]
    for key in ["orgId", "credentialId", "namespaceId", "bucket", "key"]:
        other = identity(**{key: "other"})
        variants.append((f"matching certificate for wrong destination {key}",
                         dict(output=other, postQc=post_qc | dict(target=other)), 1, False))
    for severity, review in [("FATAL", WAIVED), ("ERROR", WAIVED), ("ERROR", "FALSE_POSITIVE"), ("WARN", "OPEN")]:
        variants.append((f"validation {severity} {review}",
                         dict(postQc=post_qc | dict(findings=[finding(severity, review=review)])), 1, False))
    for name, changes, next_attempt, passes in variants:
        yield name, "remediation", data | changes, dict(nextAttempt=next_attempt, outputPasses=passes)


def remediation_capacity_cases():
    fresh = dict(attempts=1, recoveryAttempts=0, dstSha256=None)
    recovery = dict(attempts=1, recoveryAttempts=3, dstSha256="a" * 64)
    readback = recovery | dict(recoveryAttempts=2)
    idle = fresh | dict(attempts=0)
    data = dict(current=fresh, maxAttempts=1, canceled=False, hasValidation=False,
                error="FILE_QC_SCRATCH_FULL", waitForCapacity=fresh)
    recovering = data | dict(current=recovery, maxAttempts=2, waitForCapacity=recovery,
                             error="FILE_QC_RESOURCE_HEADROOM_UNAVAILABLE")
    no_attempt = dict(claim=None, nextRenderAttempt=None, refund=None)
    yield "return the last render reservation", "remediationCapacity", data, no_attempt | dict(
        refund=dict(attempts=0, recoveryAttempts=0))
    yield "return the last recovery reservation", "remediationCapacity", recovering, no_attempt | dict(
        nextRenderAttempt=2, refund=dict(attempts=1, recoveryAttempts=2))
    yield "read-only recovery at the render limit", "remediationCapacity", recovering | dict(
        current=readback, maxAttempts=1, waitForCapacity=readback), no_attempt | dict(
            claim=dict(attempts=1, recoveryAttempts=3))
    yield "changed destination digest", "remediationCapacity", recovering | dict(
        waitForCapacity=recovery | dict(dstSha256="b" * 64)), no_attempt | dict(nextRenderAttempt=2)
    yield "reserve the first render from zero", "remediationCapacity", data | dict(
        current=idle, waitForCapacity=idle), no_attempt | dict(
            claim=dict(attempts=1, recoveryAttempts=0), nextRenderAttempt=1)
    for count in [-1, 4]:
        for destination in [None, recovery["dstSha256"]]:
            invalid = readback | dict(recoveryAttempts=count, dstSha256=destination)
            request = recovering | dict(current=invalid, waitForCapacity=invalid)
            yield (f"reject corrupt recovery count {count} with destination {destination is not None}",
                   "remediationCapacity", request, no_attempt)
    for name, changes in [
        ("canceled reservation", dict(canceled=True)),
        ("linked validation report", dict(hasValidation=True)),
        ("no pre-render wait receipt", dict(waitForCapacity=None)),
        ("outdated attempt count", dict(waitForCapacity=fresh | dict(attempts=0))),
        ("failed upload", dict(error="REMEDIATION_UPLOAD_UNCONFIRMED")),
    ]:
        yield name, "remediationCapacity", data | changes, no_attempt


def profile_cases():
    stages = {
        "STANDARD_FULL_GUARD": (("FULL", "REQUIRED", "OFF"), ("TARGETED", "IF_AUDIO_CHANGED", "BY_POLICY")),
        "FULL_SIGNAL_REVIEW": (("FULL", "REQUIRED", "OFF"), ("FULL", "REQUIRED", "BY_POLICY")),
        "OUTPUT_FOCUSED": (("STRUCTURE_ONLY", "OFF", "OFF"), ("TARGETED", "REQUIRED", "REQUIRED")),
        "STRICT_DUAL_FULL": (("FULL", "REQUIRED", "OFF"), ("FULL", "REQUIRED", "REQUIRED")),
    }
    for profile, checks in stages.items():
        for direction, (scan, loudness, perceptual) in zip(["INTAKE", "OUTPUT"], checks):
            output = direction == "OUTPUT"
            yield f"{profile}/{direction}", "profile", dict(profile=profile, direction=direction), dict(
                dualStructuralProbe=True,
                signalScan=scan,
                loudness=loudness,
                perceptualQuality=perceptual,
                deliveryConstraints=output,
                compareTimelineToIntake=output,
                compareKnownIntakeFindings=output and profile in ("STRICT_DUAL_FULL", "FULL_SIGNAL_REVIEW"),
                requirePrivateOutput=output,
                publicationGate="BLOCK_PUBLISH" if output else None,
            )


def reference_cases():
    def interval(start, end):
        return dict(startMs=start, endMs=end)

    for rule, stream in [("VIDEO_BLACK_FRAME", "video"), ("AUDIO_SILENCE", "main-audio")]:
        known = dict(ruleId=rule, streamId=stream, interval=interval(100, 300), confirmedIntentional=True)
        output = dict(ruleId=rule, severity="ERROR", interval=interval(100, 300), referenceStreamId=stream)
        target = identity(key="input.mov")
        intake = completed("input-report", target, [known]) | dict(direction="INTAKE")
        binding = dict(reportId=intake["reportId"], target=target)
        data = dict(
            profile="STRICT_DUAL_FULL",
            outputReportId="output-report",
            outputOrgId=target["orgId"],
            timelineAligned=True,
            expectedIntake=binding,
            intake=intake,
            output=output,
        )
        boundaries = [
            ("entire interval", {}, True),
            ("unconfirmed intent", dict(intake=intake | dict(findings=[known | dict(confirmedIntentional=False)])), False),
            ("split adjacent coverage", dict(intake=intake | dict(findings=[
                known | dict(interval=interval(200, 300)), known | dict(interval=interval(100, 200))
            ])), True),
            ("split coverage with 1 ms gap", dict(intake=intake | dict(findings=[
                known | dict(interval=interval(201, 300)), known | dict(interval=interval(100, 200))
            ])), False),
            ("extra millisecond at start", dict(output=output | dict(interval=interval(99, 300))), False),
            ("extra millisecond at end", dict(output=output | dict(interval=interval(100, 301))), False),
            ("adjacent", dict(output=output | dict(interval=interval(300, 400))), False),
            ("empty", dict(output=output | dict(interval=interval(150, 150))), False),
            ("unknown time alignment", dict(timelineAligned=False), False),
            ("no reference binding", dict(expectedIntake=None), False),
            ("no completed intake", dict(intake=None), False),
            ("report ID mismatch", dict(expectedIntake=binding | dict(reportId="old-report")), False),
            ("foreign organization", dict(outputOrgId="other-org"), False),
            ("stale object version", dict(intake=intake | dict(target=target | dict(objectVersion="old"))), False),
            ("wrong reference direction", dict(intake=intake | dict(direction="OUTPUT")), False),
            ("self reference", dict(outputReportId=intake["reportId"]), False),
            ("no stream mapping", dict(output=output | dict(referenceStreamId=None)), False),
            ("another input stream", dict(output=output | dict(referenceStreamId="other")), False),
            ("another rule", dict(intake=intake | dict(findings=[known | dict(ruleId="different")])), False),
            ("fatal", dict(output=output | dict(severity="FATAL")), False),
            ("warn", dict(output=output | dict(severity="WARN")), True),
            ("output-focused policy", dict(profile="OUTPUT_FOCUSED"), False),
        ]
        for name, changes, matches in boundaries:
            severity = changes.get("output", output)["severity"]
            yield f"{rule}/{name}", "referenceDiff", data | changes, dict(
                originalSeverity=severity,
                effectiveSeverity="INFO" if matches else severity,
                matchedIntakeReportId=intake["reportId"] if matches else None,
            )

        for other_rule in ["OUTPUT_DURATION_FRAME_DELTA", "VIDEO_FREEZE_FRAME", "DELIVERY_CONSTRAINT_FAILED"]:
            yield f"preserve {other_rule}", "referenceDiff", data | dict(
                output=output | dict(ruleId=other_rule),
                intake=intake | dict(findings=[known | dict(ruleId=other_rule)]),
            ), dict(originalSeverity="ERROR", effectiveSeverity="ERROR", matchedIntakeReportId=None)


class OracleTest(unittest.TestCase):
    def assert_cases(self, cases):
        cases = list(cases)
        self.assertTrue(cases)
        result = invoke(json.dumps([request(op, data) for _, op, data, _ in cases]))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, "")
        observed = json.loads(result.stdout)
        self.assertIsInstance(observed, list)
        self.assertEqual(len(observed), len(cases))
        for (name, operation, _, expected), actual in zip(cases, observed):
            with self.subTest(operation=operation, name=name):
                self.assertEqual(json.dumps(actual, sort_keys=True), json.dumps(expected, sort_keys=True))
        print(f"Checked {len(cases)} requests starting with {cases[0][1]}")

    def test_checked_in_json(self):
        cases = json.loads((ROOT / "fixtures.json").read_text(encoding="utf-8"))
        self.assert_cases((c["name"], c["operation"], c["input"], c["expected"]) for c in cases)

    def test_ignore_regions(self):
        self.assert_cases(region_cases())

    def test_artifact_constraints_and_delivery(self):
        self.assert_cases(artifact_cases())

    def test_verdict(self):
        self.assert_cases(verdict_cases())

    def test_publish(self):
        self.assert_cases(publish_cases())

    def test_staging_wake(self):
        fixture = json.loads((ROOT / "fixtures_stage_wake.json").read_text(encoding="utf-8"))
        self.assert_cases(
            (case["name"], "stagingWake", fixture["defaults"] | case["input"], case["expected"])
            for case in fixture["cases"]
        )

    def test_signals(self):
        self.assert_cases(signal_cases())

    def test_remediation(self):
        self.assert_cases(remediation_cases())

    def test_remediation_capacity(self):
        self.assert_cases(remediation_capacity_cases())

    def test_profiles(self):
        self.assert_cases(profile_cases())

    def test_reference_diff(self):
        self.assert_cases(reference_cases())

    def test_single_and_empty_batch(self):
        single = request("deliverySpec", dict(formatVersion=1, planCompliant=True, artifactChecks=[]))
        for data, expected in [(single, True), ([], [])]:
            result = invoke(json.dumps(data))
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(json.loads(result.stdout), expected)

    def test_unicode_scalar_identity(self):
        def publication(expected_key, observed_key):
            expected = identity(key=expected_key)
            report = completed("report", identity(key=observed_key), [])
            return request("publish", dict(mode="BLOCK_PUBLISH", expected=expected, report=report, override=None))

        def artifact(actual, expected):
            return request("artifactConstraint", dict(
                actual={"str": {"value": actual}},
                constraint=dict(requireMeasured=True, expect=dict(
                    eq={"str": {"value": expected}}, notEq=None, oneOf=None, gte=None, lte=None, regex=None
                )),
                regexEvidence=None,
            ))

        for name, payload, expected in [
            ("supplementary unicode key", publication("asset-\U0001f3a5", "asset-\U0001f3a5"), True),
            ("escaped literal backslash", publication(r"\ud800", r"\ud800"), True),
            ("legitimate replacement character", artifact("\ufffd", "\ufffd"), "pass"),
            ("distinct escaped scalar strings", artifact("\U0001f3a5", "\ufffd"), {"fail": {"reason": "mismatch"}}),
        ]:
            with self.subTest(name=name):
                result = invoke(json.dumps(payload))
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(json.loads(result.stdout), expected)

        invalid = [
            ("lone high surrogate in object key", publication("\ud800", "\ufffd")),
            ("lone low surrogate in object key", publication("\udc00", "\ufffd")),
            ("two high surrogates in artifact", artifact("\ud800\ud800", "\ufffd\ufffd")),
            ("surrogates separated by a character", artifact("\ud800a\udc00", "\ufffda\ufffd")),
        ]
        for name, payload in invalid:
            with self.subTest(name=name):
                raw = json.dumps(payload).replace(r"\ud8", r"\uD8").replace(r"\udc", r"\uDC")
                result = invoke(raw)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")
                self.assertIn("file QC oracle:", result.stderr)
        print(f"Rejected {len(invalid)} requests with unpaired Unicode surrogates")

    def test_rejects_invalid_requests_before_returning_a_batch(self):
        valid = request("verdict", dict(findings=[], remediableRules=[], remediationEnabled=False))
        bad_track = dict(stream=1, isDolbyE=False)
        invalid = [
            ("invalid JSON", "{", None),
            ("empty input", "", None),
            ("unsupported schema", json.dumps(valid | dict(schemaVersion=2)), "unsupported schemaVersion"),
            ("unknown operation", json.dumps(valid | dict(operation="unexpected")), "unknown operation"),
            ("fractional integer", json.dumps(valid | dict(schemaVersion=1.25)), "safe integer"),
            ("unsafe integer", json.dumps(valid | dict(schemaVersion=2**53)), "safe integer"),
            ("unknown field", json.dumps(valid | dict(extra=False)), "canonical"),
            ("missing field", json.dumps(request("verdict", dict(findings=[]))), None),
            ("nested unknown field", json.dumps(request("verdict", valid["input"] | dict(
                findings=[finding("ERROR") | dict(ignoredByRgn=True)]
            ))), "canonical"),
            ("unsupported delivery spec", json.dumps(request("deliverySpec", dict(
                formatVersion=3, planCompliant=True, artifactChecks=[]
            ))), "unsupported formatVersion"),
            ("duplicate streams", json.dumps(request("aggregateSignals", dict(
                durationMs=1000, audioTracks=[bad_track, bad_track | dict(isDolbyE=True)],
                videoTracks=[], events=[]
            ))), "duplicate stream"),
            ("invalid second batch element", json.dumps([valid, valid | dict(schemaVersion=2)]), "request[1]"),
        ]
        for name, content, message in invalid:
            with self.subTest(name=name):
                result = invoke(content)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")
                self.assertIn("file QC oracle:", result.stderr)
                if message:
                    self.assertIn(message, result.stderr)
        print(f"Rejected {len(invalid)} malformed or unsupported requests")


if __name__ == "__main__":
    unittest.main(verbosity=2)
